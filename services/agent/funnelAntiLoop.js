'use strict';

/**
 * Evita a Sol repetir a mesma pergunta do funil quando o cliente já respondeu.
 * Se a próxima pergunta for igual à última da assistente, tenta avançar ou
 * aceitar a resposta curta (1/2/3, coberta, externa, etc.).
 */

const { looksLikeCustomerQuestion, normalizeInboundText } = require('./faqTopicCanonical');
const { resolveJustinoGuestZone, applyJustinoZonePatch } = require('./seuJustinoReservationAreas');
const { resolvePracinhaGuestArea } = require('./pracinhaReservationAreas');

function fold(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function lastAssistantText(messageHistory = []) {
  const last = [...(messageHistory || [])].reverse().find((msg) => msg?.role === 'assistant');
  return String(last?.content || '').trim();
}

function classifyFunnelQuestionSlot(text) {
  const t = fold(text);
  if (!t) return '';
  if (looksLikeAreaQuestion(text)) return 'area';
  // "…se prefere retorno por WhatsApp, e-mail ou ligação?" é a coleta do pacote de
  // evento, não pedido de e-mail: só conta como repetição se a frase for a mesma.
  if (/\bmontar a proposta\b|\bretorno por\b/.test(t)) return '';
  const asksEmail = /\be ?mail\b/.test(t);
  const asksBirth = /\bnascimento\b|\bnasceu\b|\bmaior de 18\b|\b18\b.*\bnasc/.test(t);
  const asksName = /\bnome completo\b|\bseu nome\b|\bqual o seu nome\b/.test(t);
  if (asksEmail && asksBirth) return 'identity_email_birth';
  if (asksName && asksEmail) return 'identity_bundle';
  if (asksEmail) return 'client_email';
  if (asksBirth) return 'data_nascimento';
  if (asksName) return 'client_name';

  const asksTime = /\bhorario\b|\bque horas\b|\bqual hora\b/.test(t);
  const asksParty = /\bquantas pessoas\b|\bnumero de pessoas\b/.test(t);
  const asksDate =
    /\bpra quando\b|\bqual data\b|\bqual a data\b|\bme diz a data\b|\bque dia\b|\bso confirmando e para\b/.test(t);
  // Pedir data + horário + pessoas não é a mesma pergunta que pedir só horário + pessoas.
  if (asksDate && asksTime && asksParty) return 'date_time_party';
  if (asksTime && asksParty) return 'time_party';
  if (asksDate && asksTime) return 'date_time';
  if (asksTime) return 'reservation_time';
  if (asksParty) return 'quantidade_convidados';
  if (asksDate) return 'reservation_date';

  if (/\bdata especial\b|\btipo aniversario\b|\be aniversario\b|\bocasiao\b/.test(t)) {
    return 'occasion';
  }
  return '';
}

function sameFunnelQuestion(nextQuestion, lastAssistant) {
  const next = fold(nextQuestion);
  const prev = fold(lastAssistant);
  if (!next || !prev) return false;
  if (next === prev) return true;
  const probe = next.slice(0, Math.min(42, next.length));
  if (probe.length >= 18 && prev.includes(probe)) return true;

  const nextSlot = classifyFunnelQuestionSlot(nextQuestion);
  const prevSlot = classifyFunnelQuestionSlot(lastAssistant);
  if (nextSlot && prevSlot && nextSlot === prevSlot) {
    return true;
  }
  return false;
}

const ASK_PHRASE_RE =
  /\b(como funciona|me conta|me fala|me explica|gostaria de saber|quero saber|queria saber|tenho (uma )?duvida|mais informacoes|informacoes sobre)\b/;

/**
 * O cliente perguntou algo — não é uma tentativa de responder a pergunta do funil.
 * Só a forma da frase conta: "20 pessoas", "sexta" ou "no deck" são dados, não dúvida.
 * "???" sozinho é cliente perdido, não pergunta nova.
 */
function isCustomerQuestionTurn(text) {
  const raw = String(text || '').trim();
  const normalized = normalizeInboundText(raw);
  if (!/[a-z]{2,}/.test(normalized)) return false;
  return looksLikeCustomerQuestion(raw) || ASK_PHRASE_RE.test(normalized);
}

function userTextBefore(messageHistory = [], index) {
  for (let i = index - 1; i >= 0; i -= 1) {
    const msg = messageHistory[i];
    if (msg?.role === 'assistant') return '';
    if (msg?.role === 'user') return String(msg.content || '').trim();
  }
  return '';
}

/**
 * Quantas vezes seguidas a Sol insistiu na mesma pergunta sem resposta.
 * Pergunta do funil colada no fim de uma resposta a dúvida do cliente
 * ("O endereço é… Me diz a data…?") não conta: ali ela respondeu, não insistiu.
 */
function countRecentSameQuestion(messageHistory = [], question) {
  const target = fold(question);
  if (!target) return 0;
  const history = messageHistory || [];
  let count = 0;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const msg = history[i];
    if (msg?.role !== 'assistant') continue;
    if (!sameFunnelQuestion(question, msg.content)) break;
    if (!isCustomerQuestionTurn(userTextBefore(history, i))) count += 1;
  }
  return count;
}

function pickAreaOptionByIndex(establishmentId, index) {
  const id = Number(establishmentId);
  const n = Number(index);
  if (!Number.isFinite(n) || n < 1) return null;
  if (id === 1) {
    if (n === 1) return { justino_zone: 'coberta', area_label: 'área coberta', area_preferida: 'área coberta', area_id: 1 };
    if (n === 2) return { justino_zone: 'descoberta', area_label: 'área descoberta', area_preferida: 'área descoberta', area_id: 2 };
  }
  if (id === 8) {
    if (n === 1) return { area_label: 'Balcão', area_preferida: 'Balcão' };
    if (n === 2) return { area_label: 'Praça', area_preferida: 'Praça' };
  }
  if (id === 9) {
    if (n === 1) return { area_label: 'Área Interna', area_preferida: 'Área Interna' };
    if (n === 2) return { area_label: 'Área Externa', area_preferida: 'Área Externa' };
    if (n === 3) return { area_label: 'Salão', area_preferida: 'Salão' };
  }
  if (id === 7) {
    if (n === 1) return { area_label: 'Deck - Mesas', area_preferida: 'Deck - Mesas', area_id: 2 };
    if (n === 2) return { area_label: 'Deck - Mesas Redondas', area_preferida: 'Deck - Mesas Redondas', area_id: 2 };
    if (n === 3) return { area_label: 'Bar Central - Bistrôs de Espera', area_preferida: 'Bar Central - Bistrôs de Espera', area_id: 2 };
  }
  return null;
}

function looksLikeAreaQuestion(text) {
  // O resumo anterior à pergunta pode mencionar as duas zonas (por exemplo,
  // quando não há mesas), sem que a próxima pergunta seja uma escolha de área.
  const sentences = String(text || '').split(/[.!?\n]+/).filter((part) => part.trim());
  const t = fold(sentences.at(-1));
  return (
    (/\bcoberta\b/.test(t) && /\bdescoberta\b/.test(t)) ||
    (t.includes('balcao') && t.includes('praca')) ||
    (t.includes('interna') && t.includes('externa')) ||
    (t.includes('deck') && t.includes('bar central')) ||
    t.includes('qual area') ||
    t.includes('qual espaco') ||
    t.includes('prefere a area') ||
    t.includes('prefere area')
  );
}

function lastUserText(messageHistory = []) {
  const last = [...(messageHistory || [])].reverse().find((msg) => msg?.role === 'user');
  return String(last?.content || '').trim();
}

function parseShortAreaAnswer(userText, establishmentId) {
  const raw = String(userText || '').trim();
  if (!raw) return null;
  if (/^\s*[123]\s*[).:-]?\s*$/.test(raw)) {
    return pickAreaOptionByIndex(establishmentId, Number(raw[0]));
  }
  const t = fold(raw);
  const id = Number(establishmentId);
  if (id === 1) {
    const zone = resolveJustinoGuestZone(t);
    return zone ? applyJustinoZonePatch(zone) : null;
  }
  if (id === 8) {
    const area = resolvePracinhaGuestArea(raw);
    if (area) return { area_label: area.label, area_preferida: area.label };
    if (/\bbalcao|bar\b/.test(t)) return { area_label: 'Balcão', area_preferida: 'Balcão' };
    if (/\bpraca|pracinha\b/.test(t)) return { area_label: 'Praça', area_preferida: 'Praça' };
  }
  if (id === 9) {
    if (/\bsalao|privativ/.test(t)) return { area_label: 'Salão', area_preferida: 'Salão' };
    if (/\bexterna|descoberta|ar livre\b/.test(t) || t === 'externa') {
      return { area_label: 'Área Externa', area_preferida: 'Área Externa' };
    }
    if (/\binterna|coberta\b/.test(t) || t === 'interna' || t === 'coberta') {
      return { area_label: 'Área Interna', area_preferida: 'Área Interna' };
    }
  }
  if (id === 7) {
    if (/\bmesas? redondas?\b/.test(t)) {
      return { area_label: 'Deck - Mesas Redondas', area_preferida: 'Deck - Mesas Redondas', area_id: 2 };
    }
    if (/\bbar central|bistro|bistros?\b/.test(t)) {
      return {
        area_label: 'Bar Central - Bistrôs de Espera',
        area_preferida: 'Bar Central - Bistrôs de Espera',
        area_id: 2,
      };
    }
    if (/\bdeck|mesas?\b/.test(t)) {
      return { area_label: 'Deck - Mesas', area_preferida: 'Deck - Mesas', area_id: 2 };
    }
  }
  return null;
}

function parseOrdinalAreaChoice(userText, workingState = {}, messageHistory = []) {
  const raw = String(userText || '').trim();
  if (!/^\s*[123]\s*[).:-]?\s*$/.test(raw)) return {};
  if (!looksLikeAreaQuestion(lastAssistantText(messageHistory))) return {};
  const patch = pickAreaOptionByIndex(workingState.establishment_id, Number(raw[0]));
  if (!patch) return {};
  return { ...patch, pending_justino_zone: false };
}

function areaAnswerAfterQuestion(userText, establishmentId, messageHistory) {
  if (!looksLikeAreaQuestion(lastAssistantText(messageHistory)) || isCustomerQuestionTurn(userText)) return null;
  return parseShortAreaAnswer(userText, establishmentId);
}

function buildHelpfulReformulation(slot, establishmentId) {
  switch (slot) {
    case 'area': {
      const options = [1, 2, 3].map((n) => pickAreaOptionByIndex(establishmentId, n)?.area_label).filter(Boolean);
      if (!options.length) return 'Qual espaço da casa você prefere para a sua reserva?';
      const labels = `${options.slice(0, -1).join(', ')} ou ${options.at(-1)}`;
      return `Pode me dizer só o nome. Qual espaço você prefere: ${labels}?`;
    }
    case 'reservation_time':
      return 'Me manda só o horário de chegada (tipo 19h ou 20h) pra eu conferir a mesa pra você.';
    case 'quantidade_convidados':
      return 'Me fala só o total aproximado de pessoas que vão com você pra eu ajustar as mesas.';
    case 'date_time_party':
      return 'Me conta pra quando seria, o horário de chegada e quantas pessoas vão (ex.: sexta, 19h, 8 pessoas) que eu já confiro pra você.';
    case 'time_party':
      return 'Me passa só o horário e quantas pessoas vão (ex.: 19h, 8 pessoas) que eu já avanço aqui.';
    case 'client_email':
      return 'Falta só o seu e-mail (ex.: nome@gmail.com) pra eu finalizar a reserva no sistema.';
    case 'data_nascimento':
      return 'Pra liberar a reserva (+18), me manda sua data de nascimento completa com dia, mês e ano (ex.: 15/08/1995).';
    case 'identity_email_birth':
      return 'Pra fechar sua reserva agora, só me manda seu e-mail e sua data de nascimento completa (ex.: 15/08/1995).';
    case 'identity_bundle':
      return 'Pra registrar sua reserva, me passa seu nome completo, e-mail e data de nascimento (ex.: 15/08/1995).';
    case 'client_name':
      return 'Falta só o seu nome e sobrenome pra eu registrar a reserva no seu nome.';
    default:
      return 'Só confirmando o que você mandou agora pra eu seguir — me responde em uma frase curta que eu fecho por aqui.';
  }
}

/**
 * Se a próxima pergunta seria a mesma da última, devolve um avanço seguro.
 */
function breakRepeatedFunnelQuestion({
  nextQuestion,
  messageHistory = [],
  workingState = {},
  buildNextQuestion,
} = {}) {
  const last = lastAssistantText(messageHistory);
  if (!nextQuestion || !sameFunnelQuestion(nextQuestion, last)) {
    return { replyText: nextQuestion, workingState, brokeLoop: false };
  }

  // Cliente fez uma pergunta: a resposta vale mesmo terminando no mesmo pedido de
  // dados. Trocar por reformulação ou handoff jogava a resposta fora (caso Jeniffer:
  // três dúvidas seguidas viraram "já chamei alguém da equipe").
  if (isCustomerQuestionTurn(lastUserText(messageHistory))) {
    return { replyText: nextQuestion, workingState, brokeLoop: false };
  }

  const repeats = countRecentSameQuestion(messageHistory, nextQuestion);
  let nextState = { ...workingState };

  // Se a pergunta travada é de área, tenta aproveitar a última resposta curta do cliente.
  if (looksLikeAreaQuestion(nextQuestion) && !nextState.area_label && !nextState.justino_zone) {
    const recovered = parseShortAreaAnswer(lastUserText(messageHistory), nextState.establishment_id);
    if (recovered) {
      nextState = { ...nextState, ...recovered, pending_justino_zone: false };
    }
  }

  // Já repetiu demais: não insiste na mesma frase.
  if (repeats >= 2 && !(nextState.area_label || nextState.justino_zone)) {
    return {
      replyText:
        'Pra eu não te enrolar, já chamei alguém da equipe pra seguir com a sua reserva por aqui.',
      workingState: { ...nextState, needs_human_handoff: true },
      brokeLoop: true,
      handoff: true,
    };
  }

  // Uma repetição (ou área recuperada): tenta a próxima pergunta do funil.
  if (typeof buildNextQuestion === 'function') {
    const alt = buildNextQuestion(nextState);
    if (alt && !sameFunnelQuestion(alt, nextQuestion)) {
      return { replyText: alt, workingState: nextState, brokeLoop: true };
    }
  }

  if (repeats >= 2) {
    return {
      replyText:
        'Pra eu não te enrolar, já chamei alguém da equipe pra seguir com a sua reserva por aqui.',
      workingState: { ...nextState, needs_human_handoff: true },
      brokeLoop: true,
      handoff: true,
    };
  }

  return {
    replyText: buildHelpfulReformulation(classifyFunnelQuestionSlot(nextQuestion), nextState.establishment_id),
    workingState: nextState,
    brokeLoop: true,
  };
}

module.exports = {
  fold,
  classifyFunnelQuestionSlot,
  sameFunnelQuestion,
  countRecentSameQuestion,
  isCustomerQuestionTurn,
  parseOrdinalAreaChoice,
  parseShortAreaAnswer,
  areaAnswerAfterQuestion,
  breakRepeatedFunnelQuestion,
  looksLikeAreaQuestion,
  lastAssistantText,
  lastUserText,
};
