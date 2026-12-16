// Pix pelo site com o Asaas (API v3). Mesmas funções do mercadopago.js, para o resto
// do sistema não precisar saber qual dos dois está ligado.
// O aviso (webhook) nunca é confiado sozinho: o pagamento é sempre consultado na API.
import { timingSafeEqual } from 'node:crypto';
import { diaLocal } from './pedidos.js';

const API = {
  producao: 'https://api.asaas.com/v3',
  sandbox: 'https://api-sandbox.asaas.com/v3',
};
// O QR do Asaas vale até o fim do vencimento; a tela do cliente mostra 60 min e,
// passado esse prazo sem pagamento, a cobrança é apagada no Asaas (não paga mais).
const VALIDADE_MINUTOS = 60;
// Código de cobrança do Asaas: pay_ + letras, números e sublinhado (ex.: pay_0_wie03mljgn1xra).
const ID_PAGAMENTO = /^pay_[A-Za-z0-9_]{1,40}$/;

export function situacaoDoPagamento(status, apagado = false) {
  if (['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'].includes(status)) return 'pago';
  if (status === 'REFUNDED' || status === 'REFUND_REQUESTED' || String(status).startsWith('CHARGEBACK')) return 'estornado';
  if (apagado || status === 'OVERDUE') return 'expirado';
  return 'aguardando';
}

export function tokenValido(esperado, recebido) {
  if (!esperado || typeof recebido !== 'string') return false;
  const a = Buffer.from(esperado);
  const b = Buffer.from(recebido);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function criarAsaas({ token, tokenWebhook, ambiente = 'producao', fetchImpl = fetch, agora = () => new Date() }) {
  const base = API[ambiente] ?? API.producao;

  async function chamar(caminho, { metodo = 'GET', corpo } = {}) {
    const resposta = await fetchImpl(base + caminho, {
      method: metodo,
      headers: { access_token: token, 'Content-Type': 'application/json', 'User-Agent': 'th-das-reguas' },
      body: corpo ? JSON.stringify(corpo) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const dados = await resposta.json().catch(() => ({}));
    if (!resposta.ok) {
      const motivo = dados?.errors?.map((e) => e.description).join(' ') || `HTTP ${resposta.status}`;
      throw new Error(`Asaas recusou: ${motivo}`);
    }
    return dados;
  }

  const resumir = (p) => ({
    id: String(p.id),
    status: p.status,
    situacao: situacaoDoPagamento(p.status, p.deleted),
    referencia: p.externalReference ?? null,
    valor: Number(p.value),
  });

  // Reaproveita o cliente com o mesmo CPF; avisos do Asaas por e-mail/SMS desligados
  // (quem avisa o cliente é a própria página do pedido).
  async function cliente({ nome, cpf, telefone }) {
    const achados = await chamar(`/customers?cpfCnpj=${cpf}`);
    if (achados.data?.[0]?.id) return achados.data[0].id;
    const novo = await chamar('/customers', {
      metodo: 'POST',
      corpo: { name: nome, cpfCnpj: cpf, mobilePhone: telefone, notificationDisabled: true },
    });
    return novo.id;
  }

  return {
    nome: 'Asaas',
    habilitado: Boolean(token),
    exige: 'cpf',
    webhookAssinado: Boolean(tokenWebhook),

    async criarPix({ referencia, valor, descricao, nome, cpf, telefone }) {
      const momento = agora();
      const p = await chamar('/payments', {
        metodo: 'POST',
        corpo: {
          customer: await cliente({ nome, cpf, telefone }),
          billingType: 'PIX',
          value: valor,
          dueDate: diaLocal(momento),
          description: descricao,
          externalReference: referencia,
        },
      });
      // Sem QR não há pedido: apaga a cobrança para não sobrar Pix órfão no Asaas
      // (aconteceu com a conta ainda sem chave Pix cadastrada).
      let qr;
      try {
        qr = await chamar(`/payments/${p.id}/pixQrCode`);
        if (!qr.payload) throw new Error('Asaas não devolveu o código do Pix.');
      } catch (erro) {
        await chamar(`/payments/${p.id}`, { metodo: 'DELETE' }).catch(() => {});
        throw erro;
      }
      return {
        ...resumir(p),
        copiaCola: qr.payload,
        qrBase64: qr.encodedImage ?? null,
        expiraEm: new Date(momento.getTime() + VALIDADE_MINUTOS * 60_000).toISOString(),
      };
    },

    async consultar(id) {
      if (!ID_PAGAMENTO.test(String(id))) throw new Error('Pagamento inválido.');
      return resumir(await chamar(`/payments/${id}`));
    },

    // Pix vencido na tela: apaga a cobrança para ninguém pagar depois.
    async cancelar(id) {
      if (!ID_PAGAMENTO.test(String(id))) throw new Error('Pagamento inválido.');
      await chamar(`/payments/${id}`, { metodo: 'DELETE' });
    },

    tokenValido: (recebido) => tokenValido(tokenWebhook, recebido),
  };
}
