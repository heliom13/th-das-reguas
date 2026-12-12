import { randomUUID } from 'node:crypto';

const MIGRACAO = `
CREATE TABLE IF NOT EXISTS pedidos (
  id uuid PRIMARY KEY,
  dia date NOT NULL,
  numero integer NOT NULL,
  criado_em timestamptz NOT NULL DEFAULT now(),
  situacao text NOT NULL DEFAULT 'novo',
  dados jsonb NOT NULL,
  UNIQUE (dia, numero)
);
CREATE INDEX IF NOT EXISTS pedidos_dia ON pedidos (dia);
CREATE INDEX IF NOT EXISTS pedidos_pix_referencia ON pedidos ((dados->'pix'->>'referencia'));
CREATE TABLE IF NOT EXISTS configuracoes (chave text PRIMARY KEY, valor jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS whatsapp_sessao (chave text PRIMARY KEY, valor text NOT NULL);
CREATE TABLE IF NOT EXISTS relatorios (
  dia date PRIMARY KEY,
  enviado_em timestamptz NOT NULL DEFAULT now(),
  texto text NOT NULL
);
CREATE TABLE IF NOT EXISTS travas (nome text PRIMARY KEY, dono text NOT NULL, ate timestamptz NOT NULL);
-- Sem políticas: só o dono das tabelas (o próprio sistema) lê e grava. Fecha o acesso
-- por APIs automáticas do provedor (ex.: a Data API do Supabase).
ALTER TABLE pedidos ENABLE ROW LEVEL SECURITY;
ALTER TABLE configuracoes ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_sessao ENABLE ROW LEVEL SECURITY;
ALTER TABLE relatorios ENABLE ROW LEVEL SECURITY;
ALTER TABLE travas ENABLE ROW LEVEL SECURITY;
`;

// Reserva que garante uma única cópia do sistema com o WhatsApp. Ela é renovada de
// tempos em tempos (e não por uma conexão aberta o tempo todo) para o banco poder
// dormir entre uma consulta e outra, como no plano grátis do Neon.
const TRAVA_WHATSAPP = 'whatsapp';
const TRAVA_DURACAO = 45 * 60_000;
const TRAVA_RENOVAR = 30 * 60_000;
// O que muda pouco fica em memória; relido no máximo a cada 6 h, para o caso de
// outra cópia (num deploy) ter mudado algo.
const MEMORIA_VALIDADE = 6 * 3_600_000;

const montar = (linha) => ({
  ...linha.dados,
  id: linha.id,
  dia: linha.dia,
  numero: linha.numero,
  criadoEm: new Date(linha.criado_em).toISOString(),
  situacao: linha.situacao,
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function criarBancoMemoria() {
  const pedidos = [];
  const config = new Map();
  const sessao = new Map();
  const relatorios = new Map();
  const ordenar = (a, b) => (a.dia === b.dia ? a.numero - b.numero : a.dia < b.dia ? -1 : 1);
  return {
    tipo: 'memoria',
    async iniciar() {},
    async fechar() {},
    criarTrava() {
      return { async tentar() { return true; }, aoPerder() {}, async liberar() {} };
    },
    async criarPedido(dados, dia, agora = new Date()) {
      const numero = Math.max(0, ...pedidos.filter((p) => p.dia === dia).map((p) => p.numero)) + 1;
      const pedido = { ...dados, id: randomUUID(), dia, numero, criadoEm: agora.toISOString(), situacao: 'novo' };
      pedidos.push(pedido);
      return structuredClone(pedido);
    },
    async listarPedidos(dia) {
      return structuredClone(pedidos.filter((p) => p.dia === dia).sort(ordenar));
    },
    async listarPedidosPeriodo(de, ate) {
      return structuredClone(pedidos.filter((p) => p.dia >= de && p.dia <= ate).sort(ordenar));
    },
    async mudarSituacao(id, situacao) {
      const p = pedidos.find((x) => x.id === id);
      if (!p) return null;
      p.situacao = situacao;
      return structuredClone(p);
    },
    async apagarCancelado(id) {
      const i = pedidos.findIndex((x) => x.id === id && x.situacao === 'cancelado');
      if (i < 0) return null;
      return pedidos.splice(i, 1)[0];
    },
    async buscarPorReferencia(referencia) {
      const p = pedidos.find((x) => x.pix?.referencia === referencia);
      return p ? structuredClone(p) : null;
    },
    async atualizarPix(id, mudancas) {
      const p = pedidos.find((x) => x.id === id);
      if (!p?.pix) return null;
      p.pix = { ...p.pix, ...mudancas };
      return structuredClone(p);
    },
    async listarPixAguardando(desde) {
      return structuredClone(pedidos.filter((p) => p.pix?.situacao === 'aguardando' && p.criadoEm >= desde.toISOString()));
    },
    async ler(chave) {
      return config.has(chave) ? structuredClone(config.get(chave)) : null;
    },
    async gravar(chave, valor) {
      config.set(chave, structuredClone(valor));
    },
    async lerSessao(chave) {
      return sessao.get(chave) ?? null;
    },
    async gravarSessao(chave, valor) {
      if (valor === null) sessao.delete(chave);
      else sessao.set(chave, valor);
    },
    async limparSessao() {
      sessao.clear();
    },
    async relatorioEnviado(dia) {
      return relatorios.get(dia) ?? null;
    },
    async registrarRelatorio(dia, texto) {
      if (relatorios.has(dia)) return false;
      relatorios.set(dia, { dia, texto, enviadoEm: new Date().toISOString() });
      return true;
    },
  };
}

export async function criarBancoPostgres(url, { log = console } = {}) {
  const { default: pg } = await import('pg');
  pg.types.setTypeParser(1082, (v) => v); // date como texto, sem fuso
  const local = /localhost|127\.0\.0\.1/.test(url);
  const ssl = local ? false : { rejectUnauthorized: false };
  const pool = new pg.Pool({ connectionString: url, ssl, max: 5, idleTimeoutMillis: 30_000, keepAlive: true });
  // Sem este ouvinte, uma conexão ociosa derrubada pelo banco encerraria o processo.
  pool.on('error', (erro) => log.error?.('Banco (conexão ociosa):', erro.message));

  const memoria = new Map();
  const lembrar = (chave, valor) => memoria.set(chave, { valor, em: Date.now() });
  const lembrado = (chave) => {
    const item = memoria.get(chave);
    return item && Date.now() - item.em < MEMORIA_VALIDADE ? item : null;
  };
  const copia = (v) => (v == null ? v : structuredClone(v));

  return {
    tipo: 'postgres',
    async iniciar() {
      await pool.query(MIGRACAO);
    },

    // Copia os dados de outro banco (troca de provedor). Pode rodar mais de uma vez:
    // o que já existe aqui é mantido e um pedido cujo número do dia já foi usado
    // entra com o próximo número livre.
    async copiarDe(urlAntiga) {
      const antigo = new pg.Client({
        connectionString: urlAntiga,
        ssl: /localhost|127\.0\.0\.1/.test(urlAntiga) ? false : { rejectUnauthorized: false },
        connectionTimeoutMillis: 15_000,
      });
      antigo.on('error', () => {});
      await antigo.connect();
      try {
        const copiados = { pedidos: 0, configuracoes: 0, whatsapp_sessao: 0, relatorios: 0 };
        const pedidos = await antigo.query('SELECT * FROM pedidos ORDER BY dia, numero');
        for (const p of pedidos.rows) {
          const r = await pool.query(
            `INSERT INTO pedidos (id, dia, numero, criado_em, situacao, dados)
             SELECT $1, $2,
                    CASE WHEN EXISTS (SELECT 1 FROM pedidos WHERE dia = $2 AND numero = $3)
                         THEN (SELECT MAX(numero) + 1 FROM pedidos WHERE dia = $2) ELSE $3 END,
                    $4, $5, $6
             WHERE NOT EXISTS (SELECT 1 FROM pedidos WHERE id = $1)`,
            [p.id, p.dia, p.numero, p.criado_em, p.situacao, p.dados],
          );
          copiados.pedidos += r.rowCount;
        }
        const tabelas = [
          ['configuracoes', 'SELECT chave, valor FROM configuracoes', 'INSERT INTO configuracoes (chave, valor) VALUES ($1, $2)', (l) => [l.chave, JSON.stringify(l.valor)]],
          ['whatsapp_sessao', 'SELECT chave, valor FROM whatsapp_sessao', 'INSERT INTO whatsapp_sessao (chave, valor) VALUES ($1, $2)', (l) => [l.chave, l.valor]],
          ['relatorios', 'SELECT dia, enviado_em, texto FROM relatorios', 'INSERT INTO relatorios (dia, enviado_em, texto) VALUES ($1, $2, $3)', (l) => [l.dia, l.enviado_em, l.texto]],
        ];
        for (const [tabela, consulta, insercao, valores] of tabelas) {
          const { rows } = await antigo.query(consulta);
          for (const linha of rows) {
            const r = await pool.query(`${insercao} ON CONFLICT DO NOTHING`, valores(linha));
            copiados[tabela] += r.rowCount;
          }
        }
        return { ...copiados, pedidosNoBancoAntigo: pedidos.rowCount };
      } finally {
        await antigo.end().catch(() => {});
      }
    },
    async fechar() {
      await pool.end().catch(() => {});
    },

    // A reserva vence sozinha se o processo morrer sem devolvê-la.
    criarTrava({ duracao = TRAVA_DURACAO, renovar = TRAVA_RENOVAR } = {}) {
      const dono = randomUUID();
      let ativa = false;
      let validaAte = 0;
      let timer = null;
      let aoPerder = () => {};
      const reservar = async () => {
        const { rowCount } = await pool.query(
          `INSERT INTO travas (nome, dono, ate) VALUES ($1, $2, now() + make_interval(secs => $3))
           ON CONFLICT (nome) DO UPDATE SET dono = EXCLUDED.dono, ate = EXCLUDED.ate
           WHERE travas.dono = EXCLUDED.dono OR travas.ate < now()`,
          [TRAVA_WHATSAPP, dono, duracao / 1000],
        );
        return rowCount === 1;
      };
      const perder = () => {
        if (!ativa) return;
        ativa = false;
        clearTimeout(timer);
        aoPerder();
      };
      const agendar = (espera) => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
          const inicio = Date.now();
          try {
            if (!(await reservar())) return perder(); // outra cópia ficou com ela
            validaAte = inicio + duracao;
            agendar(renovar);
          } catch (erro) {
            log.error?.('Renovação da trava do WhatsApp:', erro.message);
            // Falha de rede: tenta de novo em 1 min enquanto a reserva ainda vale.
            if (Date.now() > validaAte - 2 * 60_000) return perder();
            agendar(60_000);
          }
        }, espera);
        timer.unref?.();
      };
      return {
        async tentar() {
          if (ativa) return true;
          const inicio = Date.now();
          if (!(await reservar())) return false;
          ativa = true;
          validaAte = inicio + duracao;
          agendar(renovar);
          return true;
        },
        aoPerder(fn) {
          aoPerder = fn;
        },
        async liberar() {
          if (!ativa) return;
          ativa = false;
          clearTimeout(timer);
          await pool.query('DELETE FROM travas WHERE nome = $1 AND dono = $2', [TRAVA_WHATSAPP, dono]).catch(() => {});
        },
      };
    },

    async criarPedido(dados, dia, agora = new Date()) {
      for (let tentativa = 0; tentativa < 5; tentativa++) {
        try {
          const { rows } = await pool.query(
            `INSERT INTO pedidos (id, dia, numero, criado_em, dados)
             SELECT $1, $2, COALESCE(MAX(numero), 0) + 1, $3, $4 FROM pedidos WHERE dia = $2
             RETURNING *`,
            [randomUUID(), dia, agora, dados],
          );
          if (dados.pix) memoria.delete('pix-aguardando-vazio');
          return montar(rows[0]);
        } catch (erro) {
          if (erro.code !== '23505') throw erro; // número repetido por pedidos simultâneos
        }
      }
      throw new Error('Não foi possível numerar o pedido.');
    },
    async listarPedidos(dia) {
      const { rows } = await pool.query('SELECT * FROM pedidos WHERE dia = $1 ORDER BY numero', [dia]);
      return rows.map(montar);
    },
    async listarPedidosPeriodo(de, ate) {
      const { rows } = await pool.query('SELECT * FROM pedidos WHERE dia BETWEEN $1 AND $2 ORDER BY dia, numero', [de, ate]);
      return rows.map(montar);
    },
    async mudarSituacao(id, situacao) {
      if (!UUID.test(id)) return null;
      const { rows } = await pool.query('UPDATE pedidos SET situacao = $2 WHERE id = $1 RETURNING *', [id, situacao]);
      return rows[0] ? montar(rows[0]) : null;
    },
    async apagarCancelado(id) {
      if (!UUID.test(id)) return null;
      const { rows } = await pool.query("DELETE FROM pedidos WHERE id = $1 AND situacao = 'cancelado' RETURNING *", [id]);
      return rows[0] ? montar(rows[0]) : null;
    },
    async buscarPorReferencia(referencia) {
      if (!UUID.test(referencia ?? '')) return null;
      const { rows } = await pool.query("SELECT * FROM pedidos WHERE dados->'pix'->>'referencia' = $1", [referencia]);
      return rows[0] ? montar(rows[0]) : null;
    },
    async atualizarPix(id, mudancas) {
      if (!UUID.test(id)) return null;
      const { rows } = await pool.query(
        `UPDATE pedidos SET dados = jsonb_set(dados, '{pix}', (dados->'pix') || $2::jsonb)
         WHERE id = $1 AND dados ? 'pix' RETURNING *`,
        [id, JSON.stringify(mudancas)],
      );
      return rows[0] ? montar(rows[0]) : null;
    },
    async listarPixAguardando(desde) {
      if (lembrado('pix-aguardando-vazio')) return [];
      const { rows } = await pool.query(
        "SELECT * FROM pedidos WHERE dados->'pix'->>'situacao' = 'aguardando' AND criado_em >= $1 ORDER BY criado_em",
        [desde],
      );
      if (!rows.length) lembrar('pix-aguardando-vazio', true);
      return rows.map(montar);
    },
    async ler(chave) {
      const item = lembrado(`config:${chave}`);
      if (item) return copia(item.valor);
      const { rows } = await pool.query('SELECT valor FROM configuracoes WHERE chave = $1', [chave]);
      const valor = rows[0]?.valor ?? null;
      lembrar(`config:${chave}`, valor);
      return copia(valor);
    },
    async gravar(chave, valor) {
      await pool.query(
        'INSERT INTO configuracoes (chave, valor) VALUES ($1, $2) ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor',
        [chave, JSON.stringify(valor)],
      );
      lembrar(`config:${chave}`, copia(valor));
    },
    async lerSessao(chave) {
      const { rows } = await pool.query('SELECT valor FROM whatsapp_sessao WHERE chave = $1', [chave]);
      return rows[0]?.valor ?? null;
    },
    async gravarSessao(chave, valor) {
      if (valor === null) await pool.query('DELETE FROM whatsapp_sessao WHERE chave = $1', [chave]);
      else {
        await pool.query(
          'INSERT INTO whatsapp_sessao (chave, valor) VALUES ($1, $2) ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor',
          [chave, valor],
        );
      }
    },
    async limparSessao() {
      await pool.query('DELETE FROM whatsapp_sessao');
    },
    async relatorioEnviado(dia) {
      const item = lembrado(`relatorio:${dia}`);
      if (item) return copia(item.valor);
      const { rows } = await pool.query('SELECT dia, texto, enviado_em FROM relatorios WHERE dia = $1', [dia]);
      const valor = rows[0] ? { dia: rows[0].dia, texto: rows[0].texto, enviadoEm: rows[0].enviado_em.toISOString() } : null;
      lembrar(`relatorio:${dia}`, valor);
      return copia(valor);
    },
    async registrarRelatorio(dia, texto) {
      const { rowCount } = await pool.query(
        'INSERT INTO relatorios (dia, texto) VALUES ($1, $2) ON CONFLICT (dia) DO NOTHING',
        [dia, texto],
      );
      memoria.delete(`relatorio:${dia}`);
      return rowCount === 1;
    },
  };
}
