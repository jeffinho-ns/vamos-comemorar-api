'use strict';

/**
 * Apoio para simular um turno da Sol no Seu Justino sem banco nem OpenAI:
 * fichas do catálogo da casa e o evento fixo "Toda Sexta" como está no cadastro.
 */
const { SEU_JUSTINO_FAQS } = require('../../services/agent/seuJustinoFaqCatalog');
const { runAgentTurn } = require('../../services/agent/agentService');

const JUSTINO = { lockedEstablishmentId: 1, lockedEstablishmentName: 'Seu Justino' };
const PULL = 'Me diz a data, o horário que pretende chegar e quantas pessoas vai levar?';
const HANDOFF_RE = /chamei algu[eé]m da equipe/i;
const user = (content) => ({ role: 'user', content });
const sol = (content) => ({ role: 'assistant', content });

/** Evento fixo "Toda Sexta" como está no cadastro: diz entrada free e valor 0.00. */
const FRIDAY_WEEKLY_ROW = {
  id: 23,
  nome_do_evento: 'Toda Sexta - Justino',
  tipo_evento: 'semanal',
  data_do_evento: null,
  hora_do_evento: '20:00:00',
  descricao: 'Toda sexta temos o melhor do sertanejo e pagodinho',
  observacao: 'Toda sexta temos sertanejo e pagodinho com entrada free e musica ao vivo até as 3',
  valor_da_entrada: '0.00',
  brinde: '',
};

function justinoPool({ withCards = true } = {}) {
  const cards = SEU_JUSTINO_FAQS.map((faq) => ({
    topic: faq.topic,
    answer: faq.answer,
    category: faq.category,
    updated_at: new Date('2026-11-27T12:00:00Z'),
  }));
  return {
    async query(sql, params = []) {
      const text = String(sql);
      if (/FROM eventos/i.test(text)) {
        return { rows: Number(params[2]) === 5 ? [FRIDAY_WEEKLY_ROW] : [] };
      }
      if (!withCards) return { rows: [] };
      if (/AND topic = \$2/.test(text)) return { rows: cards.filter((row) => row.topic === params[1]) };
      if (text.includes('ORDER BY updated_at DESC NULLS LAST, topic ASC')) return { rows: cards };
      return { rows: [] };
    },
  };
}

/** Uma sexta-feira daqui a pelo menos duas semanas — o teste não vence com o calendário. */
function futureFridayIso() {
  const date = new Date();
  date.setUTCHours(15, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() + 14);
  while (date.getUTCDay() !== 5) date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

/** O sábado seguinte a essa sexta. */
function futureSaturdayIso() {
  const date = new Date(`${futureFridayIso()}T15:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

async function silently(run) {
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => {};
  try {
    return await run();
  } finally {
    Object.assign(console, original);
  }
}

function agentTurn(messageHistory, workingState, pool = justinoPool()) {
  return silently(() =>
    runAgentTurn({
      pool,
      messageHistory,
      context: JUSTINO,
      memory: { workingState },
      runtimeContext: { waId: '5511999990000', conversationId: 1, contactName: 'Cliente' },
    })
  );
}

module.exports = {
  JUSTINO,
  PULL,
  HANDOFF_RE,
  FRIDAY_WEEKLY_ROW,
  user,
  sol,
  justinoPool,
  futureFridayIso,
  futureSaturdayIso,
  silently,
  agentTurn,
};
