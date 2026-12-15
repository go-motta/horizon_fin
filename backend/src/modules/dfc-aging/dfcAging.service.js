const pool = require('../../config/db');
const executor = require('../monitor-integracoes/executor');

// Aging do Sienge pro Orçamento do DFC, a partir das bases sincronizadas pelo Monitor de Integrações:
// - receber: contas a receber (sie_income + sie_income_categorias + sie_income_recebimentos) — rotina
//   "Base do contas a receber (Sienge)", a mesma da Gestão de Cobranças;
// - pagar: contas a pagar (sie_outcome + sie_outcome_categorias + sie_outcome_pagamentos) — rotina "Base
//   do contas a pagar (Sienge)", lançado NEGATIVO (saída, mesma convenção da Projeção CEF).
//
// Regra (pedido do usuário, 15/12/2026): o número de cada título é o MESMO do Aging List do dashboard
// (dashboards/agingPainel.service.js + EconomicoFinanceiro/aging/modelo.js), no mês do vencimento:
// - parcela em aberto (balance_amount > 0): o saldo do Aging — a receber, o saldo CORRIGIDO
//   (correctedBalanceAmount; sem ele, o saldo simples); a pagar, o saldo líquido (saldo − desconto − imposto);
// - rateio do Aging: o % de cada linha dividido pela soma dos % da parcela (fração com 6 casas; soma zero =
//   partes iguais), para as fatias baterem com o saldo mesmo quando o Sienge manda 200%;
// - previsões financeiras ficam de fora nos dois lados (o padrão da tela do Aging);
// - a diferença para o Aging: o que foi baixado DENTRO do mês do vencimento (ou depois) continua no mês,
//   pelo valor baixado — só baixas com dinheiro (`caixa`: Recebimento/Pagamento e Adiantamento, os mesmos
//   tipos do histórico de baixas do MCP do Aging). Baixado ANTES do mês do vencimento (antecipação,
//   reparcelamento, distrato, substituição…) sai. Baixa sem dinheiro no mês também sai (o reparcelamento
//   já tem as parcelas novas no contas a receber).
// - Só contam as baixas de ANTES do dia da base (`max(atualizado_em)` das parcelas lidas): numa versão da
//   DFC as parcelas a receber vêm da cópia do realizado (dfc-versoes/tabelas.js); uma baixa feita depois da
//   cópia ainda está no saldo em aberto dela — somar as duas contaria o valor duas vezes.
const TIPOS = {
  receber: {
    rotina: 'cobranca_base',
    parcelas: 'sie_income',
    categorias: 'sie_income_categorias',
    baixas: 'sie_income_recebimentos',
    caixa: [2, 10], // Recebimento, Adiantamento
    saldo: 'COALESCE(i.corrected_balance_amount, i.balance_amount)',
    previsao: "COALESCE(i.document_forecast, '') = 'S'",
    sinal: 1,
  },
  pagar: {
    rotina: 'dfc_contas_pagar_base',
    parcelas: 'sie_outcome',
    categorias: 'sie_outcome_categorias',
    baixas: 'sie_outcome_pagamentos',
    caixa: [1, 10], // Pagamento, Adiantamento
    saldo: '(i.balance_amount - COALESCE(i.discount_amount, 0) - COALESCE(i.tax_amount, 0))',
    // Previsão financeira (contrato de medição / pedido de compra): o documento real que a substitui já
    // está no contas a pagar — contar as duas duplicava o valor.
    previsao: "(COALESCE(i.forecast_document, '') = 'S' OR COALESCE(i.document_identification_name, '') ILIKE '%PREVISÃO%')",
    sinal: -1,
  },
};

// Fonte de todos os leitores do Aging no DFC (Orçamento, detalhamento, Excel): uma linha por parcela ×
// linha do rateio, com o título (alias `i` por dentro; colunas expostas abaixo), `centro_id`, `conta`
// (financial_category_id, texto), `frac` (fração do rateio do Aging), `rateio` (% do Sienge), `aberto` (saldo
// do Aging), `baixado` (baixas com dinheiro do mês do vencimento em diante, até a base) e `valor_parcela` =
// aberto + baixado (sem sinal, a parcela inteira; o valor no DFC = valor_parcela × frac × sinal). Usa $1 =
// empresa. Só parcelas com vencimento, fora as previsões e as que não têm nada no mês (aberto e baixado zero).
function fonte(tipo) {
  const t = TIPOS[tipo];
  const pessoa = tipo === 'receber' ? 'client_name' : 'creditor_name';
  const tipoParcela = tipo === 'receber' ? 'btrim(i.payment_term_id)' : 'NULL::text';
  return `(
    WITH base AS (SELECT max(atualizado_em)::date AS dia FROM ${t.parcelas} WHERE empresa_id = $1),
    cats AS (
      SELECT c.bill_id, c.installment_id, c.cost_center_id, c.financial_category_id,
             COALESCE(c.financial_category_rate, 0) AS rateio,
             CASE WHEN SUM(COALESCE(c.financial_category_rate, 0)) OVER w > 0
                  THEN ROUND(COALESCE(c.financial_category_rate, 0) / SUM(COALESCE(c.financial_category_rate, 0)) OVER w, 6)
                  ELSE 1.0 / COUNT(*) OVER w END AS frac
        FROM ${t.categorias} c
       WHERE c.empresa_id = $1
      WINDOW w AS (PARTITION BY c.bill_id, c.installment_id)
    ),
    parcelas AS (
      SELECT i.bill_id, i.installment_id, i.due_date, i.issue_date, i.document_identification_id, i.document_number,
             i.${pessoa} AS pessoa, ${tipoParcela} AS tipo_parcela, i.original_amount, i.balance_amount,
             CASE WHEN i.balance_amount > 0 THEN ${t.saldo} ELSE 0 END AS aberto
        FROM ${t.parcelas} i
       WHERE i.empresa_id = $1 AND i.due_date IS NOT NULL AND NOT ${t.previsao}
    ),
    baixas AS (
      SELECT p.bill_id, p.installment_id, SUM(b.net_amount) AS baixado
        FROM parcelas p
        JOIN ${t.baixas} b ON b.empresa_id = $1 AND b.bill_id = p.bill_id AND b.installment_id = p.installment_id
        CROSS JOIN base
       WHERE b.operation_type_id = ANY('{${t.caixa.join(',')}}'::int[])
         AND b.payment_date >= date_trunc('month', p.due_date)::date
         AND b.payment_date < base.dia
       GROUP BY 1, 2
    )
    SELECT p.*, COALESCE(bx.baixado, 0) AS baixado, p.aberto + COALESCE(bx.baixado, 0) AS valor_parcela,
           cats.cost_center_id AS centro_id, cats.financial_category_id AS conta, cats.rateio, cats.frac
      FROM parcelas p
      LEFT JOIN baixas bx ON bx.bill_id = p.bill_id AND bx.installment_id = p.installment_id
      JOIN cats ON cats.bill_id = p.bill_id AND cats.installment_id = p.installment_id
     WHERE p.aberto <> 0 OR COALESCE(bx.baixado, 0) <> 0
  )`;
}

// Valores do Aging: só o par centro / conta em que a conta tem Origem Projeção "SIENGE - AGING" (e
// "Projeta DFC" marcado) no plano que o centro usa — o próprio, se tiver, senão o Global — e só
// centros com "Projeta DFC". Calculado na hora, direto da base sincronizada.
async function aging(empresaId, tipo) {
  const t = TIPOS[tipo];
  const { rows } = await pool.query(
    `WITH centros AS (
       SELECT c.sienge_id AS centro_id,
              EXISTS (SELECT 1 FROM dfc_plano_contas_versoes v
                       WHERE v.empresa_id = c.empresa_id AND v.centro_id = c.sienge_id) AS proprio
         FROM centros_custo_sienge c
        WHERE c.empresa_id = $1 AND c.projeta_dfc
     ),
     contas AS (
       SELECT ce.centro_id, g.sienge_id
         FROM centros ce
         JOIN dfc_plano_contas g ON g.empresa_id = $1
        WHERE NOT ce.proprio AND g.origem_projecao = 'SIENGE_AGING' AND g.projeta_dfc
       UNION ALL
       SELECT ce.centro_id, p.sienge_id
         FROM centros ce
         JOIN dfc_plano_contas_centro p ON p.empresa_id = $1 AND p.centro_id = ce.centro_id
        WHERE ce.proprio AND p.origem_projecao = 'SIENGE_AGING' AND p.projeta_dfc
     )
     SELECT ct.centro_id, ct.sienge_id AS conta, to_char(f.due_date, 'YYYY-MM') AS mes,
            ROUND(SUM(f.valor_parcela * f.frac), 2) AS valor
       FROM contas ct
       JOIN ${fonte(tipo)} f ON f.centro_id = ct.centro_id AND f.conta = ct.sienge_id::text
      GROUP BY 1, 2, 3`,
    [empresaId]
  );
  const valores = rows.map((r) => ({ ...r, valor: Number(r.valor) * t.sinal })).filter((r) => r.valor !== 0);

  const { rows: base } = await pool.query(
    `SELECT count(*)::int AS parcelas, MAX(atualizado_em) AS atualizado_em FROM ${t.parcelas} WHERE empresa_id = $1`,
    [empresaId]
  );
  return { valores, base: base[0] };
}

// Aging a receber das máscaras detalhadas por tipo de parcela (origem SIENGE - AGING na aba Máscaras —
// ver dfc-mascaras/regrasParcela.js): as parcelas da conta assumida (natureza da parcela = a conta), só
// dos tipos de parcela da máscara (payment_term_id), por centro com "Projeta DFC", tipo e mês do
// vencimento. Mesmo valor e rateio do `aging` a receber. `regras`: [{ conta, tipos }].
async function agingPorTipo(empresaId, regras) {
  const pares = regras.flatMap((r) => r.tipos.map((t) => [r.conta, t]));
  if (!pares.length) return [];
  const t = TIPOS.receber;
  const { rows } = await pool.query(
    `WITH pares AS (
       SELECT * FROM UNNEST($2::int[], $3::text[]) AS p(conta, tipo)
     )
     SELECT f.centro_id::int AS centro_id, p.conta, p.tipo AS tipo_parcela, to_char(f.due_date, 'YYYY-MM') AS mes,
            ROUND(SUM(f.valor_parcela * f.frac), 2) AS valor
       FROM pares p
       JOIN ${fonte('receber')} f ON f.conta = p.conta::text AND f.tipo_parcela = p.tipo
       JOIN centros_custo_sienge c ON c.empresa_id = $1 AND c.sienge_id = f.centro_id::int AND c.projeta_dfc
      GROUP BY 1, 2, 3, 4`,
    [empresaId, pares.map((p) => p[0]), pares.map((p) => p[1])]
  );
  return rows.map((r) => ({ ...r, valor: Number(r.valor) * t.sinal })).filter((r) => r.valor !== 0);
}

// "Atualizar" na janela Projeções: dispara a rotina do Monitor de Integrações daquela base (em
// segundo plano, fica no histórico do Monitor). Devolve a execução, pra acompanhar por `execucao`.
async function atualizarBase(empresaId, tipo, usuarioId) {
  return executor.iniciar(empresaId, TIPOS[tipo].rotina, { origem: 'manual', usuarioId });
}

// Execução em andamento (com o progresso ao vivo) ou a última registrada.
async function execucao(empresaId, tipo) {
  return executor.getExecucaoAtualOuUltima(empresaId, TIPOS[tipo].rotina);
}

module.exports = { TIPOS, fonte, aging, agingPorTipo, atualizarBase, execucao };
