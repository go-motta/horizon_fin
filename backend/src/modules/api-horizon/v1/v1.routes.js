const { Router, urlencoded } = require('express');
const cors = require('cors');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const pool = require('../../../config/db');
const env = require('../../../config/env');
const { responderErro } = require('./erros');
const { emitirToken, exigirToken, exigirGrupo, exigirEscopo } = require('./autenticacao');
const controller = require('./v1.controller');
const parceiros = require('../../parceiros/parceiros.publico');
const oidc = require('../../parceiros/oidc');

// API pública Horizon, versão 1 — montada em /api/v1 (em produção: https://api.horizonhub.com.br/v1).
// Documentação: api-docs/. Fora do CORS e dos limites do sistema (ver server.js): tem os próprios.

const router = Router();

// O "Testar" da documentação chama pelo navegador. Integrações servidor-a-servidor não usam CORS.
router.use(
  cors({
    origin: env.apiHorizon.origensDocs,
    methods: ['GET', 'POST', 'PATCH'],
    allowedHeaders: ['Authorization', 'X-Api-Key', 'Content-Type'],
    exposedHeaders: ['RateLimit', 'RateLimit-Policy', 'Retry-After', 'Content-Disposition'],
    maxAge: 600,
  })
);

router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  next();
});

// Registro de toda chamada (Integrações > API Horizon > Chamadas). Chave e token vão em
// cabeçalho, então a query string pode ser gravada.
router.use((req, res, next) => {
  if (req.method === 'OPTIONS') return next();
  const inicio = Date.now();
  res.on('finish', () => {
    const consulta = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?') + 1) : null;
    pool
      .query(
        `INSERT INTO api_horizon_requisicoes (chave_id, usuario_id, metodo, rota, consulta, status, ip, user_agent, duracao_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          req.apiHorizon?.chaveId || null,
          req.apiHorizon?.usuarioId || null,
          req.method,
          `${req.baseUrl}${req.path}`.slice(0, 300),
          consulta ? consulta.slice(0, 1000) : null,
          res.statusCode,
          req.ip,
          (req.get('user-agent') || '').slice(0, 300) || null,
          Date.now() - inicio,
        ]
      )
      .catch((err) => console.error('[api-horizon] registro:', err.message));
  });
  next();
});

function limite({ limit, chave, mensagem, windowMs = 60 * 1000 }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: chave,
    handler: (req, res) => {
      const segundos = Math.max(1, Math.ceil((req.rateLimit.resetTime - Date.now()) / 1000));
      res.set('Retry-After', String(segundos));
      responderErro(res, 429, 'LIMITE_EXCEDIDO', mensagem);
    },
  });
}

// Por IP: barra quem martela sem chave/token válidos.
const limitePorIp = limite({
  limit: 120,
  chave: (req) => `ip:${ipKeyGenerator(req.ip)}`,
  mensagem: 'Muitas requisições deste endereço. Aguarde um minuto.',
});
const limiteToken = limite({
  limit: 30,
  chave: (req) => `token:${ipKeyGenerator(req.ip)}`,
  mensagem: 'Muitos tokens gerados em pouco tempo. Reaproveite o token até ele expirar (15 minutos).',
});
// Por chave de API: 60 consultas por minuto.
const limitePorChave = limite({
  limit: 60,
  chave: (req) => `chave:${req.apiHorizon.chaveId}`,
  mensagem: 'Limite de 60 requisições por minuto desta chave excedido. Aguarde e tente de novo.',
});

router.use(limitePorIp);

router.post('/auth/token', limiteToken, emitirToken);

// Parceiros (loja de aplicativos): formulário "Quero ser um Parceiro" da documentação e a troca do
// client_secret temporário pelo oficial (grupo Autenticação). Sem chave nem token — ver
// modules/parceiros/parceiros.publico.js.
const limiteSolicitacao = limite({
  limit: 5,
  windowMs: 60 * 60 * 1000,
  chave: (req) => `parceiro-solicitacao:${ipKeyGenerator(req.ip)}`,
  mensagem: 'Muitas solicitações de parceria deste endereço. Aguarde uma hora e tente de novo.',
});
const limiteCodigo = limite({
  limit: 20,
  windowMs: 10 * 60 * 1000,
  chave: (req) => `parceiro-codigo:${ipKeyGenerator(req.ip)}`,
  mensagem: 'Muitas tentativas em pouco tempo. Aguarde alguns minutos.',
});
const limiteClientSecret = limite({
  limit: 10,
  chave: (req) => `parceiro-secret:${ipKeyGenerator(req.ip)}`,
  mensagem: 'Muitas tentativas em pouco tempo. Aguarde um minuto.',
});
router.post('/parceiros/solicitacoes', limiteSolicitacao, parceiros.solicitar);
router.post('/parceiros/solicitacoes/reenviar-codigo', limiteCodigo, parceiros.reenviarCodigo);
router.post('/parceiros/solicitacoes/confirmar', limiteCodigo, parceiros.confirmar);
router.post('/parceiros/client-secret', limiteClientSecret, parceiros.trocarSecret);

// Login com Horizon (OIDC) dos parceiros — ver modules/parceiros/oidc.js. Issuer = esta base (/v1);
// o authorization_endpoint é a página /oauth/authorize do frontend. Token e userinfo seguem o
// padrão OAuth (corpo application/x-www-form-urlencoded, erros { error, error_description }).
const limiteOidcToken = limite({
  limit: 60,
  chave: (req) => `oidc-token:${ipKeyGenerator(req.ip)}`,
  mensagem: 'Muitas trocas de código em pouco tempo. Aguarde um minuto.',
});
const formulario = urlencoded({ extended: false, limit: '10kb' });
router.get('/.well-known/openid-configuration', oidc.descoberta);
router.get('/oauth/jwks', oidc.jwks);
router.post('/oauth/token', limiteOidcToken, formulario, oidc.token);
router.get('/oauth/userinfo', oidc.userinfo);
router.post('/oauth/userinfo', formulario, oidc.userinfo);
// Usuários de uma empresa, servidor a servidor (client_id + secret oficial; só com a permissão "usuarios").
const limiteUsuariosParceiro = limite({
  limit: 60,
  chave: (req) => `parceiro-usuarios:${ipKeyGenerator(req.ip)}`,
  mensagem: 'Muitas consultas de usuários em pouco tempo. Aguarde um minuto.',
});
router.get('/parceiros/usuarios', limiteUsuariosParceiro, oidc.usuariosDaEmpresa);

// Grupo Notas fiscais (Espião NF-e / NFS-e). Grupo novo: mesmo padrão — token, limite e
// exigirGrupo('<id>') (cadastrado em ../grupos.js e documentado em api-docs/src/endpoints.js).
const notas = [exigirToken, limitePorChave, exigirGrupo('notas-fiscais')];
router.get('/certificados', ...notas, controller.certificados);
router.get('/notas-fiscais', ...notas, controller.notas);
router.get('/notas-fiscais/:id', ...notas, controller.nota);
router.get('/notas-fiscais/:id/xml', ...notas, controller.xml);
router.patch('/notas-fiscais/:id/inativar', ...notas, exigirEscopo('notas:inativar', 'Inativar notas'), controller.inativar);

router.use((req, res) => responderErro(res, 404, 'ROTA_NAO_ENCONTRADA', `Rota não encontrada: ${req.method} ${req.baseUrl}${req.path}`));

module.exports = router;
