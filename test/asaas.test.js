import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { criarApp } from '../src/app.js';
import { criarBancoMemoria } from '../src/banco.js';
import { criarSessoes } from '../src/sessao.js';
import { criarAsaas, situacaoDoPagamento } from '../src/asaas.js';
import { documentoValido, validarPedido } from '../src/pedidos.js';

// Asaas simulado: clientes, cobranças e QR Code como a API v3.
function asaasFalso() {
  const clientes = new Map();
  const pagamentos = new Map();
  const chamadas = [];
  let n = 1;
  const estado = { semChavePix: false };
  async function fetchImpl(url, { method, headers, body }) {
    const u = new URL(url);
    const caminho = u.pathname.replace(/^\/v3/, '');
    chamadas.push({ url, method, headers, body: body ? JSON.parse(body) : null });
    const responder = (status, dados) => ({ ok: status < 400, status, json: async () => dados });
    if (headers.access_token !== '$aact_teste') return responder(401, { errors: [{ description: 'Chave inválida' }] });
    if (method === 'GET' && caminho === '/customers') {
      const achado = [...clientes.values()].filter((c) => c.cpfCnpj === u.searchParams.get('cpfCnpj'));
      return responder(200, { data: achado });
    }
    if (method === 'POST' && caminho === '/customers') {
      const c = { id: `cus_${n++}`, ...JSON.parse(body) };
      clientes.set(c.id, c);
      return responder(200, c);
    }
    if (method === 'POST' && caminho === '/payments') {
      const b = JSON.parse(body);
      if (!clientes.has(b.customer)) return responder(400, { errors: [{ description: 'Cliente inexistente' }] });
      // Mesmo formato dos códigos reais do Asaas (ex.: pay_0_wie03mljgn1xra), com sublinhado.
      const p = { id: `pay_0_wie03mljgn${n++}`, status: 'PENDING', deleted: false, ...b };
      pagamentos.set(p.id, p);
      return responder(200, p);
    }
    let m = caminho.match(/^\/payments\/(pay_\w+)\/pixQrCode$/);
    if (method === 'GET' && m && estado.semChavePix) {
      return responder(400, { errors: [{ description: 'Você não possui uma chave Pix cadastrada para recebimentos de cobranças via Pix.' }] });
    }
    if (method === 'GET' && m) return responder(200, { encodedImage: 'iVBORw0KGgo=', payload: `00020126PIX${m[1]}`, expirationDate: '2027-12-31 23:59:59' });
    m = caminho.match(/^\/payments\/(pay_\w+)$/);
    if (m && method === 'GET') return pagamentos.has(m[1]) ? responder(200, pagamentos.get(m[1])) : responder(404, { errors: [{ description: 'não encontrado' }] });
    if (m && method === 'DELETE') {
      const p = pagamentos.get(m[1]);
      if (p.status !== 'PENDING') return responder(400, { errors: [{ description: 'Cobrança já recebida' }] });
      p.deleted = true;
      return responder(200, { deleted: true, id: p.id });
    }
    return responder(404, { errors: [{ description: 'rota desconhecida' }] });
  }
  return { fetchImpl, chamadas, clientes, pagamentos, estado, mudar: (id, m) => Object.assign(pagamentos.get(id), m) };
}

const TOKEN = 'token-do-aviso-asaas';
const CPF = '529.982.247-25';
const as = asaasFalso();
let relogio = new Date('2026-12-12T15:00:00Z');
const enviados = [];
const whatsapp = { status: () => ({ estado: 'conectado' }), async enviar(jid, texto) { enviados.push({ jid, texto }); } };
const banco = criarBancoMemoria();
const pagamentos = criarAsaas({ token: '$aact_teste', tokenWebhook: TOKEN, ambiente: 'sandbox', fetchImpl: as.fetchImpl, agora: () => relogio });
const { servidor, conferirPixPendentes } = criarApp({
  banco, whatsapp, agenda: null, sessoes: criarSessoes({ senha: 'x' }), pagamentos, agora: () => relogio, log: {},
});
let base;

before(async () => {
  await new Promise((ok) => servidor.listen(0, ok));
  base = `http://127.0.0.1:${servidor.address().port}`;
  await banco.gravar('relatorio', { avisarPedido: true });
  await banco.gravar('whatsapp', { grupoJid: 'grupo@g.us' });
});
after(() => servidor.close());
beforeEach(() => { enviados.length = 0; });

const post = (caminho, corpo, cabecalhos = {}) =>
  fetch(base + caminho, { method: 'POST', headers: { 'Content-Type': 'application/json', ...cabecalhos }, body: JSON.stringify(corpo) });
const pedidoPix = (extra = {}) => ({
  nome: 'Ana Lima', telefone: '98991112222', produto: 'touca-leon', quantidade: 1,
  pagamento: 'pix', retirada: 'loja', cpf: CPF, ...extra,
});
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

test('CPF e CNPJ: dígitos verificadores', () => {
  assert.equal(documentoValido('529.982.247-25'), true);
  assert.equal(documentoValido('529.982.247-24'), false);
  assert.equal(documentoValido('111.111.111-11'), false);
  assert.equal(documentoValido('49.067.557/0001-39'), true);
  assert.equal(documentoValido('49.067.557/0001-38'), false);
  assert.equal(documentoValido(''), false);
});

test('e-mail com a letra "s" é aceito no Pix do Mercado Pago', () => {
  const { erros } = validarPedido({ ...pedidoPix(), cpf: undefined, email: 'suporte@gmail.com' }, undefined, { pixOnline: true });
  assert.equal(erros, undefined);
});

test('situações do Asaas', () => {
  assert.equal(situacaoDoPagamento('RECEIVED'), 'pago');
  assert.equal(situacaoDoPagamento('CONFIRMED'), 'pago');
  assert.equal(situacaoDoPagamento('PENDING'), 'aguardando');
  assert.equal(situacaoDoPagamento('PENDING', true), 'expirado');
  assert.equal(situacaoDoPagamento('REFUNDED'), 'estornado');
});

test('catálogo avisa a página que o Pix pede CPF', async () => {
  const c = await (await fetch(`${base}/api/catalogo`)).json();
  assert.equal(c.pixOnline, true);
  assert.equal(c.pixCampo, 'cpf');
});

test('pedido Pix sem CPF válido é recusado', async () => {
  const r = await post('/api/pedidos', pedidoPix({ cpf: '123.456.789-00' }));
  assert.equal(r.status, 400);
  assert.match((await r.json()).erro, /CPF/);
});

test('pedido Pix: cria cliente e cobrança, devolve o QR e não grava o CPF', async () => {
  const r = await post('/api/pedidos', pedidoPix());
  assert.equal(r.status, 201);
  const d = await r.json();
  assert.match(d.pix.copiaCola, /^00020126PIXpay_/);
  assert.equal(d.pix.qrBase64, 'iVBORw0KGgo=');
  const cobranca = [...as.pagamentos.values()].at(-1);
  assert.equal(cobranca.billingType, 'PIX');
  assert.equal(cobranca.value, 135);
  assert.equal(cobranca.dueDate, '2026-12-12');
  assert.equal(cobranca.externalReference, d.pix.referencia);
  const cliente = as.clientes.get(cobranca.customer);
  assert.equal(cliente.cpfCnpj, '52998224725');
  assert.equal(cliente.notificationDisabled, true);
  const [salvo] = await banco.listarPedidos('2026-12-12');
  assert.equal(JSON.stringify(salvo).includes('52998224725'), false, 'CPF não pode ficar no pedido');

  // Segundo pedido do mesmo CPF reaproveita o cliente.
  await post('/api/pedidos', pedidoPix());
  assert.equal(as.clientes.size, 1);
});

test('conta sem chave Pix: a cobrança criada é apagada e nenhum pedido fica gravado', async () => {
  const antes = (await banco.listarPedidos('2026-12-12')).length;
  as.estado.semChavePix = true;
  try {
    const r = await post('/api/pedidos', pedidoPix());
    assert.equal(r.status, 502);
  } finally {
    as.estado.semChavePix = false;
  }
  const cobranca = [...as.pagamentos.values()].at(-1);
  assert.equal(cobranca.deleted, true, 'a cobrança sem QR não pode sobrar no Asaas');
  assert.equal((await banco.listarPedidos('2026-12-12')).length, antes);
});

test('aviso do Asaas: token errado é recusado e nada muda', async () => {
  const cobranca = [...as.pagamentos.values()][0];
  as.mudar(cobranca.id, { status: 'RECEIVED' });
  const r = await post('/webhooks/asaas', { event: 'PAYMENT_RECEIVED', payment: { id: cobranca.id } }, { 'asaas-access-token': 'errado' });
  assert.equal(r.status, 401);
  const pedido = await banco.buscarPorReferencia(cobranca.externalReference);
  assert.equal(pedido.pix.situacao, 'aguardando');
  as.mudar(cobranca.id, { status: 'PENDING' });
});

test('aviso do Asaas com token certo marca pago (relendo na API) e avisa no grupo', async () => {
  const cobranca = [...as.pagamentos.values()][0];
  // Aviso diz "pago" mas a API ainda diz pendente: não marca.
  let r = await post('/webhooks/asaas', { event: 'PAYMENT_RECEIVED', payment: { id: cobranca.id, status: 'RECEIVED' } }, { 'asaas-access-token': TOKEN });
  assert.equal(r.status, 200);
  assert.equal((await banco.buscarPorReferencia(cobranca.externalReference)).pix.situacao, 'aguardando');

  as.mudar(cobranca.id, { status: 'RECEIVED' });
  r = await post('/webhooks/asaas', { event: 'PAYMENT_RECEIVED', payment: { id: cobranca.id } }, { 'asaas-access-token': TOKEN });
  assert.equal(r.status, 200);
  const pedido = await banco.buscarPorReferencia(cobranca.externalReference);
  assert.equal(pedido.pix.situacao, 'pago');
  await esperar(20);
  assert.equal(enviados.length, 1);
});

test('aviso de cobrança desconhecida responde 200 (o Asaas não pausa a fila)', async () => {
  const r = await post('/webhooks/asaas', { event: 'PAYMENT_RECEIVED', payment: { id: 'pay_naoexiste' } }, { 'asaas-access-token': TOKEN });
  assert.equal(r.status, 200);
});

test('Pix vencido na tela é apagado no Asaas e o pedido cancelado', async () => {
  const cobranca = [...as.pagamentos.values()][1];
  assert.equal(cobranca.status, 'PENDING');
  relogio = new Date(relogio.getTime() + 30 * 60_000);
  await conferirPixPendentes();
  assert.equal(cobranca.deleted, false, 'antes de 60 min não apaga');
  relogio = new Date(relogio.getTime() + 40 * 60_000);
  await conferirPixPendentes();
  assert.equal(cobranca.deleted, true);
  const pedido = await banco.buscarPorReferencia(cobranca.externalReference);
  assert.equal(pedido.pix.situacao, 'expirado');
  assert.equal(pedido.situacao, 'cancelado');
});
