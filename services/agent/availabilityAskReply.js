'use strict';

const { looksLikeAvailabilityAsk, isInformationalFaqTurn } = require('./faqTopicCanonical');
const { getReservationMissingFields, buildNextFieldQuestion } = require('./reservationFunnel');
const { isCorporateEventState } = require('./corporateEventFunnel');
const { formatReservationDateLabels } = require('../../nlp/dateResolver');

/**
 * "Tem disponibilidade para o dia 11/12?" sem horário nem pessoas: a Sol guarda a
 * data e pede o que falta para conferir a vaga. Não despeja a programação do dia
 * nem promete vaga que ainda não consultou.
 *
 * Devolve null quando o turno não é esse caso — o fluxo normal do agente segue.
 */
function buildAvailabilityAskReply({ userText, workingState = {} } = {}) {
  if (!looksLikeAvailabilityAsk(userText) || isInformationalFaqTurn(userText)) return null;
  if (isCorporateEventState(workingState)) return null;

  const iso = String(workingState.reservation_date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;

  const missing = getReservationMissingFields(workingState);
  if (!missing.includes('reservation_time') && !missing.includes('quantidade_convidados')) {
    return null;
  }
  const question = buildNextFieldQuestion(workingState);
  if (!question) return null;
  // Nos dias de casa exclusiva a próxima pergunta já explica o horário liberado.
  if (/fica exclusiva para um evento/.test(question)) return question;

  const labels = formatReservationDateLabels(iso);
  const day = labels.weekdayWithDate || labels.fullDate || iso;
  return `Pra ${day}, eu já confiro a disponibilidade pra você. ${question}`;
}

module.exports = { buildAvailabilityAskReply };
