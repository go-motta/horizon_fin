const test = require('node:test');
const assert = require('node:assert');
const zlib = require('node:zlib');

// Troca o cliente HTTP antes de carregar o serviço: nenhuma chamada sai da máquina.
const http = require('../src/utils/httpsRequest');
const chamadas = [];
let respostas = [];
http.httpsRequest = async ({ url }) => {
  chamadas.push(url);
  const { status, corpo, erro } = respostas.shift();
  if (erro) throw Object.assign(new Error(`read ${erro}`), { code: erro });
  return { statusCode: status, headers: {}, body: Buffer.from(JSON.stringify(corpo)) };
};
const { consultarNFSe, extrairMotivoErroAdn, extrairInfoNfse } = require('../src/modules/espiao-nfe-nfse/espiao.service');

test.beforeEach(() => {
  chamadas.length = 0;
});

test('NFS-e: manda o CNPJ em toda página e avança o NSU', async () => {
  const xml = zlib.gzipSync('<NFSe/>').toString('base64');
  respostas = [
    { status: 200, corpo: { LoteDFe: [{ NSU: 312, ArquivoXml: xml }, { NSU: 313, ArquivoXml: xml }] } },
    { status: 404, corpo: { Erros: [{ Codigo: 'E2230', Descricao: 'Nenhum documento' }] } },
  ];
  const r = await consultarNFSe(null, '11222333000181', 311);
  assert.deepStrictEqual(
    chamadas.map((u) => u.split('/DFe/')[1]),
    ['311?cnpjConsulta=11222333000181', '313?cnpjConsulta=11222333000181']
  );
  assert.strictEqual(r.notas.length, 2);
  assert.strictEqual(r.ultNsu, 313);
  assert.strictEqual(r.mensagem, '');
});

test('NFS-e: recusa da ADN vira mensagem e não mexe no NSU', async () => {
  respostas = [{ status: 400, corpo: { StatusProcessamento: 'REJEICAO', LoteDFe: [], Erros: [] } }];
  const r = await consultarNFSe(null, '11222333000181', 311);
  assert.strictEqual(r.ultNsu, 311);
  assert.strictEqual(r.mensagem, 'ADN retornou HTTP 400 (REJEICAO).');
});

test('NFS-e: motivo da recusa usa os erros listados; corpo inválido não quebra', () => {
  assert.strictEqual(
    extrairMotivoErroAdn('{"Erros":[{"Codigo":"E2244","Descricao":"Parâmetros inválidos"}]}'),
    'E2244 - Parâmetros inválidos'
  );
  assert.strictEqual(extrairMotivoErroAdn('<html>'), '');
});

test('NFS-e: conexão derrubada pela ADN é tentada de novo', async () => {
  respostas = [{ erro: 'ECONNRESET' }, { status: 404, corpo: {} }];
  const r = await consultarNFSe(null, '11222333000181', 0);
  assert.strictEqual(chamadas.length, 2);
  assert.strictEqual(r.mensagem, '');
});

test('NFS-e: outro erro de rede não é repetido e vira mensagem', async () => {
  respostas = [{ erro: 'EPROTO' }];
  const r = await consultarNFSe(null, '11222333000181', 0);
  assert.strictEqual(chamadas.length, 1);
  assert.match(r.mensagem, /Erro de rede na NFS-e/);
});

test('NFS-e: chave com letras (leiaute 1.02) e só com números', () => {
  const chave = (c) => extrairInfoNfse(Buffer.from(`<NFSe><infNFSe Id="NFS${c}"><nNFSe>13</nNFSe></infNFSe></NFSe>`)).chave;
  const base = '330455721122233300018100000000000132612700';
  assert.strictEqual(chave(`${base}00HXE529`), `${base}00HXE529`);
  assert.strictEqual(chave(`${base}00123456`), `${base}00123456`);
});
