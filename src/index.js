import { criarApp } from './app.js';
import { criarAgenda } from './agenda.js';
import { criarBancoMemoria, criarBancoPostgres } from './banco.js';
import { criarAsaas } from './asaas.js';
import { criarMercadoPago } from './mercadopago.js';
import { criarSessoes } from './sessao.js';
import { criarWhatsApp } from './whatsapp.js';

const producao = process.env.NODE_ENV === 'production';
const porta = Number(process.env.PORT ?? 3000);
const log = console;

if (producao && !process.env.DATABASE_URL) {
  log.error('DATABASE_URL não configurada: os pedidos se perderiam a cada reinício.');
  process.exit(1);
}

const banco = process.env.DATABASE_URL
  ? await criarBancoPostgres(process.env.DATABASE_URL, { log })
  : criarBancoMemoria();
await banco.iniciar();

// Troca de banco: com MIGRAR_DE apontando para o banco antigo, copia os dados a cada
// subida (o que já existe no novo é mantido). Depois de conferir, remova a variável.
const bancoAntigo = process.env.MIGRAR_DE;
if (bancoAntigo && bancoAntigo !== process.env.DATABASE_URL && banco.copiarDe) {
  try {
    log.info('Cópia do banco antigo:', JSON.stringify(await banco.copiarDe(bancoAntigo)));
  } catch (erro) {
    log.error('Cópia do banco antigo falhou:', erro.message);
  }
}

// Ajuste único pedido pelo dono em 16/11: taxa de entrega de R$ 10 para R$ 20 no catálogo
// já salvo. Só troca se ainda estiver no valor antigo; outro valor salvo pelo painel fica.
if (!(await banco.ler('ajuste.taxa-entrega-20'))) {
  const catalogo = await banco.ler('catalogo');
  if (catalogo && catalogo.taxaEntrega === 10) {
    await banco.gravar('catalogo', { ...catalogo, taxaEntrega: 20 });
    log.info('Taxa de entrega do catálogo ajustada de R$ 10 para R$ 20.');
  }
  await banco.gravar('ajuste.taxa-entrega-20', { em: new Date().toISOString() });
}

let app;
const whatsapp = criarWhatsApp({ banco, log, aoMudar: (s) => app?.avisar('whatsapp', s) });
const agenda = criarAgenda({ banco, whatsapp, log, aoMudar: () => app?.avisar('whatsapp', whatsapp.status()) });
const sessoes = criarSessoes({ senha: process.env.PAINEL_SENHA, segredo: process.env.SEGREDO_SESSAO || undefined });

const enderecoPublico = (process.env.SITE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
// Pix pelo site: Asaas quando ASAAS_API_KEY existir; o Mercado Pago fica como reserva.
// ASAAS_AMBIENTE=sandbox usa a conta de testes do Asaas.
const pagamentos = process.env.ASAAS_API_KEY
  ? criarAsaas({
      token: process.env.ASAAS_API_KEY,
      tokenWebhook: process.env.ASAAS_WEBHOOK_TOKEN,
      ambiente: process.env.ASAAS_AMBIENTE === 'sandbox' ? 'sandbox' : 'producao',
    })
  : criarMercadoPago({
      token: process.env.MP_ACCESS_TOKEN,
      segredoWebhook: process.env.MP_WEBHOOK_SECRET,
      urlNotificacao: enderecoPublico.startsWith('https://') ? `${enderecoPublico}/webhooks/mercadopago` : undefined,
    });

app = criarApp({ banco, whatsapp, agenda, sessoes, pagamentos, producao, log });
app.servidor.listen(porta, () => {
  log.info(`TH das Réguas no ar na porta ${porta} (banco: ${banco.tipo}).`);
  if (!sessoes.habilitado) log.warn('PAINEL_SENHA não configurada: o painel fica bloqueado.');
  log.info(pagamentos.habilitado ? `Pix pelo site: ${pagamentos.nome} ligado.` : 'Pix pelo site desligado (sem ASAAS_API_KEY).');
  if (pagamentos.habilitado && pagamentos.tokenValido && !pagamentos.webhookAssinado) {
    log.warn('ASAAS_WEBHOOK_TOKEN não configurado: os avisos do Asaas serão recusados.');
  }
});

// Confere a cada 5 min os Pix ainda em aberto, caso algum aviso se perca (e apaga os vencidos).
if (pagamentos.habilitado) {
  setInterval(() => app.conferirPixPendentes().catch((e) => log.error('Conferência de Pix:', e.message)), 5 * 60_000);
}

// Só uma cópia do sistema conecta o WhatsApp e envia o relatório (num deploy, a
// nova espera a antiga sair). A trava é uma reserva no banco que vence sozinha se o
// processo morrer sem devolvê-la.
const trava = banco.criarTrava();
let lider = false;
let encerrando = false;
whatsapp.liberar(false);

async function disputarTrava() {
  if (encerrando || lider) return;
  try {
    if (await trava.tentar()) {
      lider = true;
      whatsapp.liberar(true);
      agenda.iniciar();
      await whatsapp.iniciar();
      log.info('Esta cópia cuida do WhatsApp e do relatório.');
      return;
    }
  } catch (erro) {
    log.error('Trava do WhatsApp:', erro.message);
  }
  setTimeout(disputarTrava, 10_000);
}

trava.aoPerder(async () => {
  if (!lider) return;
  lider = false;
  agenda.parar();
  whatsapp.liberar(false);
  await whatsapp.parar();
  log.warn('Trava do WhatsApp perdida; tentando de novo.');
  if (!encerrando) setTimeout(disputarTrava, 5_000);
});
disputarTrava();

// No plano gratuito do Render o serviço dorme após 15 min sem acesso; com
// MANTER_ACORDADO=1 ele se chama a cada 10 min pelo endereço público.
const urlPublica = process.env.RENDER_EXTERNAL_URL;
if (process.env.MANTER_ACORDADO === '1' && urlPublica) {
  setInterval(() => fetch(`${urlPublica}/saude`).catch(() => {}), 10 * 60_000);
  log.info(`Mantendo acordado via ${urlPublica}/saude.`);
}

async function encerrar() {
  if (encerrando) return;
  encerrando = true;
  agenda.parar();
  await whatsapp.parar().catch(() => {});
  await trava.liberar();
  app.servidor.close();
  app.servidor.closeAllConnections?.();
  await banco.fechar();
  process.exit(0);
}
process.on('SIGTERM', encerrar);
process.on('SIGINT', encerrar);
process.on('unhandledRejection', (erro) => log.error('Erro não tratado:', erro));
