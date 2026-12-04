const {
  resolveDateFromText,
  resolveDateFromConversation,
  formatReservationDateLabels,
  buildTodayCalendarLabels,
} = require('../../nlp/dateResolver');
const { isInformationalFaqTurn } = require('./faqTopicCanonical');
const { areaAnswerAfterQuestion } = require('./funnelAntiLoop');

function looksLikeReservationIntent(text) {
  const normalized = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!normalized) return false;
  return /\b(reserva|reservar|mesa|horario|horário|convidados|pessoas|lista|aniversario|niver)\b/.test(
    normalized
  );
}

function looksLikeRelativeDateQuestion(text) {
  const normalized = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!normalized) return false;
  return /\b(qual dia|que dia|dia do mes|data seria|data e|data é|quando e|quando é|que data|em que dia)\b/.test(
    normalized
  );
}

function weekdayForcesOtherWeek(text) {
  const normalized = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  return /\b(que vem|proxima|proximo|prox\.?)\b/.test(normalized);
}

function isUniqueWeekdayRelative(parsed, text) {
  if (!parsed || parsed.source !== 'weekday_relative') return false;
  if (parsed.ambiguous === true) return false;
  if (weekdayForcesOtherWeek(text)) return false;
  return true;
}

function bookingAlreadyNamesTheDay(text, parsed) {
  if (isUniqueWeekdayRelative(parsed, text)) return true;
  const normalized = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  const hasDay = /\b(domingo|segunda|terca|quarta|quinta|sexta|sabado|hoje|amanha)\b/.test(normalized);
  const hasSlot = /\b\d{1,2}\s*h\b/.test(normalized) || /\b\d{1,3}\s*pessoas?\b/.test(normalized);
  return looksLikeReservationIntent(text) && hasDay && hasSlot;
}

const DATE_CHANGE_CUE_RE =
  /\b(mudar|muda|mudei|trocar|troca|alterar|altera|remarcar|remarca|na verdade|prefiro|pode ser|da pra ser|quis dizer|errei|corrigindo|em vez|ao inves)\b/;

/**
 * Uma data já confirmada só é trocada por data escrita na mensagem atual.
 * Data achada em mensagem antiga (ex.: nascimento "02/08") ou dia da semana
 * citado de passagem numa pergunta ("no sábado tem música?") não remarcam.
 */
function mayReplaceConfirmedDate(text, parsed, state = {}) {
  const confirmedIso = state.reservation_date_confirmed
    ? String(state.reservation_date || '').slice(0, 10)
    : '';
  if (!confirmedIso || parsed.iso === confirmedIso) return true;

  const direct = resolveDateFromText(text);
  if (!direct.ok || direct.iso !== parsed.iso) return false;
  if (direct.source !== 'weekday_relative') return true;

  const normalized = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (DATE_CHANGE_CUE_RE.test(normalized)) return true;
  return !normalized.includes('?');
}

function isAffirmativeConfirmation(text) {
  const normalized = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
  if (!normalized) return false;
  if (normalized.length > 80) return false;
  return /^(sim|isso|isso mesmo|pode ser|confirmo|confirmado|ok|okay|blz|beleza|perfeito|exato|certo|essa mesma|esse mesmo|ta bom|tá bom|ta certo|tá certo|fechado|combinado|pode|bora)(\s|$|[!.?,])/i.test(
    normalized
  );
}

function buildCalendarFactsBlock(referenceDateIso, parsedIso = null) {
  const today = buildTodayCalendarLabels(referenceDateIso);
  const lines = [
    'CALENDÁRIO DO SISTEMA (America/Sao_Paulo — use SOMENTE estes fatos para falar de datas; nunca invente ano ou dia):',
    `- Hoje: ${today.confirmationPhrase || today.fullDate} (ISO ${today.iso}).`,
    `- Ano atual da operação: ${String(referenceDateIso || today.iso).slice(0, 4)}.`,
    '- Proibido citar datas em 2023, 2024 ou 2025 salvo se o cliente escrever essa data explicitamente.',
  ];
  if (parsedIso) {
    const target = formatReservationDateLabels(parsedIso);
    lines.push(
      `- Data relativa interpretada pelo sistema: ${target.confirmationPhrase || target.fullDate} (ISO ${parsedIso}).`
    );
    lines.push(
      `- Se o cliente perguntar "qual dia do mês" ou "que data é", responda com: ${target.confirmationPhrase || target.fullDate}.`
    );
  }
  return lines.join('\n');
}

/**
 * Interpreta data relativa na mensagem (e no histórico recente) e orienta o agente.
 */
function buildReservationDateHint({
  userText,
  referenceDateIso,
  workingState = {},
  messageHistory = [],
} = {}) {
  const text = String(userText || '').trim();
  const state = workingState && typeof workingState === 'object' ? workingState : {};
  const calendarBase = buildCalendarFactsBlock(referenceDateIso);

  const namesBookingDay = /\b(domingo|segunda|terca|quarta|quinta|sexta|sabado|hoje|amanha)\b/.test(
    String(text || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
  ) || /\b\d{1,2}[\/\-]\d{1,2}\b/.test(text);

  if (isInformationalFaqTurn(text) && !looksLikeReservationIntent(text) && !namesBookingDay) {
    if (state.reservation_date_confirmed && state.reservation_date) {
      const labels = formatReservationDateLabels(state.reservation_date);
      return {
        patch: {},
        promptBlock: `${calendarBase}\n\nData já confirmada nesta conversa: ${labels.confirmationPhrase || state.reservation_date} (${state.reservation_date}). Não troque a data por causa desta pergunta informativa.`,
        confirmed: true,
      };
    }
    return { patch: {}, promptBlock: calendarBase, confirmed: false };
  }

  // "Descoberta" ou "pode ser a descoberta" responde à área, não confirma
  // uma sexta pendente nem autoriza reinterpretar uma data antiga do histórico.
  if (state.pending_reservation_date_iso && !state.reservation_date_confirmed &&
      areaAnswerAfterQuestion(text, state.establishment_id, messageHistory) && !resolveDateFromText(text).ok) {
    return { patch: {}, promptBlock: calendarBase, confirmed: false };
  }
  if (
    isAffirmativeConfirmation(text) &&
    state.pending_reservation_date_iso &&
    !state.reservation_date_confirmed
  ) {
    const label =
      state.pending_reservation_date_label ||
      formatReservationDateLabels(state.pending_reservation_date_iso).confirmationPhrase;
    return {
      patch: {
        reservation_date: state.pending_reservation_date_iso,
        reservation_date_confirmed: true,
        pending_reservation_date_iso: null,
        pending_reservation_date_label: null,
      },
      promptBlock: `${calendarBase}\n\nDATA CONFIRMADA pelo cliente: ${label} (${state.pending_reservation_date_iso}). Pode usar esta data em verificar_disponibilidade e criar_pre_reserva.`,
      confirmed: true,
    };
  }

  const namesAWeekday = /\b(domingo|segunda|terca|quarta|quinta|sexta|sabado|hoje|amanha)\b/.test(
    String(text || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
  );
  const inReservationFlow =
    looksLikeReservationIntent(text) ||
    Boolean(state.pending_reservation_date_iso) ||
    Boolean(state.reservation_date) ||
    (Boolean(state.establishment_id) && namesAWeekday) ||
    looksLikeRelativeDateQuestion(text);

  let parsed = resolveDateFromConversation(text, messageHistory);
  const parsedYear = Number(String(parsed.iso || '').slice(0, 4));
  const referenceYear = Number(String(referenceDateIso || '').slice(0, 4));
  const lastAssistant = [...(messageHistory || [])]
    .reverse()
    .find((msg) => msg?.role === 'assistant');
  const lastAssistantNorm = String(lastAssistant?.content || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  const askedBirth = /\bnascimento\b|\bdata de nasc|\bmaior de 18\b|\b\+18\b|\bqual ano\b.*\bnasceu\b/.test(
    lastAssistantNorm
  );
  const identityTurn = /@/.test(text) || /\bnasc/i.test(text) || askedBirth;
  const pastYear =
    parsed.ok &&
    Number.isFinite(parsedYear) &&
    Number.isFinite(referenceYear) &&
    parsedYear < referenceYear;
  if (pastYear || (identityTurn && parsed.source === 'numeric_date')) {
    parsed = { ok: false, confidence: 'none', reason: pastYear ? 'past_year' : 'identity_date' };
  }
  if (parsed.ok && !mayReplaceConfirmedDate(text, parsed, state)) {
    console.warn(
      `[reservationDateHint] data confirmada mantida establishment_id=${state.establishment_id || 'n/a'} reservation_date=${state.reservation_date} ignorada=${parsed.iso} source=${parsed.source}`
    );
    parsed = { ok: false, confidence: 'none', reason: 'confirmed_date_kept' };
  }
  const activeIso =
    (parsed.ok && parsed.iso) ||
    state.pending_reservation_date_iso ||
    (state.reservation_date_confirmed ? state.reservation_date : null);

  if (looksLikeRelativeDateQuestion(text) && activeIso) {
    const labels = formatReservationDateLabels(activeIso);
    return {
      patch: parsed.ok
        ? {
            pending_reservation_date_iso: activeIso,
            pending_reservation_date_label: labels.confirmationPhrase,
            reservation_date_confirmed: false,
          }
        : {},
      promptBlock: `${buildCalendarFactsBlock(referenceDateIso, activeIso)}\n\nO cliente quer saber o dia no calendário. Responda de forma direta usando a data acima (ex.: "${labels.confirmationPhrase}"). Não invente outra data.`,
      confirmed: false,
    };
  }

  if (!parsed.ok || !inReservationFlow) {
    if (state.reservation_date_confirmed && state.reservation_date) {
      const labels = formatReservationDateLabels(state.reservation_date);
      return {
        patch: {},
        promptBlock: `${calendarBase}\n\nData já confirmada nesta conversa: ${labels.confirmationPhrase || state.reservation_date} (${state.reservation_date}).`,
        confirmed: true,
      };
    }
    if (inReservationFlow) {
      return {
        patch: {},
        promptBlock: `${calendarBase}\n\nSe o cliente mencionar dia da semana (sexta, próximo sábado, etc.), use o calendário do sistema — nunca chute datas de memória do modelo.`,
        confirmed: false,
      };
    }
    return { patch: {}, promptBlock: '', confirmed: false };
  }

  const labels = formatReservationDateLabels(parsed.iso);
  const mustConfirm =
    !bookingAlreadyNamesTheDay(text, parsed) &&
    !isUniqueWeekdayRelative(parsed, text) &&
    (parsed.needsConfirmation === true ||
      parsed.source === 'weekday_relative' ||
      parsed.confidence === 'medium' ||
      parsed.ambiguous === true);

  if (mustConfirm && !state.reservation_date_confirmed) {
    const phrase = labels.weekdayWithDate || labels.confirmationPhrase || parsed.iso;
    return {
      patch: {
        pending_reservation_date_iso: parsed.iso,
        pending_reservation_date_label: labels.confirmationPhrase || phrase,
        reservation_date_confirmed: false,
      },
      promptBlock: `${buildCalendarFactsBlock(referenceDateIso, parsed.iso)}\n\nINTERPRETAÇÃO DE DATA (confirme com o cliente ANTES de verificar_disponibilidade ou criar_pre_reserva):
Pergunte de forma natural, por exemplo: "Você quer dizer ${phrase}?"
NÃO chame ferramentas de reserva até o cliente confirmar (sim, isso, pode ser, confirmo).
Se ele perguntar qual dia do mês é, responda: ${labels.confirmationPhrase}.`,
      confirmed: false,
    };
  }

  return {
    patch: {
      reservation_date: parsed.iso,
      reservation_date_confirmed: true,
      pending_reservation_date_iso: null,
      pending_reservation_date_label: null,
    },
    promptBlock: `${buildCalendarFactsBlock(referenceDateIso, parsed.iso)}\n\nData interpretada: ${labels.confirmationPhrase || parsed.iso} (${parsed.iso}).`,
    confirmed: true,
  };
}

module.exports = {
  buildReservationDateHint,
  looksLikeReservationIntent,
  looksLikeRelativeDateQuestion,
  isAffirmativeConfirmation,
  bookingAlreadyNamesTheDay,
  buildCalendarFactsBlock,
};
