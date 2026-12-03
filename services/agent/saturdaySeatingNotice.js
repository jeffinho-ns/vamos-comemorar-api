'use strict';

/**
 * Aviso oficial de acomodação/assentos aos sábados para:
 * - Seu Justino (id = 1): 14h–17h -> mesa com 8 assentos + 2 bistrôs; pós-17h -> mesa com 6 assentos + bistrô de espera.
 * - Pracinha do Seu Justino (id = 8): 14h–17h -> mesa com 10 assentos + 2 bistrôs; pós-17h -> mesa com 6 assentos + bistrô de espera.
 *
 * O cliente recebe a orientação duas vezes, com o texto das atendentes:
 * - antes de fechar, junto do próximo pedido de dados, para saber como funciona
 *   antes de se comprometer (applySaturdaySeatingHeadsUp);
 * - na confirmação da pré-reserva, como registro do que foi combinado
 *   (buildSaturdaySeatingConfirmationNotice).
 */

const SEU_JUSTINO_ID = 1;
const PRACINHA_ID = 8;
const DAY_BAND = 'ate_17h';
const NIGHT_BAND = 'apos_17h';
const DAY_BAND_LAST_MINUTE = 17 * 60;
const HEADS_UP_LEAD = 'No sábado nesse horário, você terá';

function isSaturdayIsoDate(isoDate) {
  const match = String(isoDate || '')
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!year || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const utc = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  return utc.getUTCDay() === 6;
}

function parseMinutesFromTime(timeStr) {
  const match = String(timeStr || '')
    .trim()
    .match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null;
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

/** Faixa de horário do sábado para as casas com regra de assentos, ou '' quando não se aplica. */
function saturdaySeatingBand({ establishmentId, reservationDate, reservationTime } = {}) {
  const id = Number(establishmentId);
  if (id !== SEU_JUSTINO_ID && id !== PRACINHA_ID) return '';
  if (!isSaturdayIsoDate(reservationDate)) return '';
  const minutes = parseMinutesFromTime(reservationTime);
  if (minutes === null) return '';
  return minutes <= DAY_BAND_LAST_MINUTE ? DAY_BAND : NIGHT_BAND;
}

/**
 * Retorna a mensagem oficial de assentos de sábado para anexar na confirmação
 * da reserva, ou null quando não se aplica (outra casa ou outro dia da semana).
 */
function buildSaturdaySeatingConfirmationNotice({
  establishmentId,
  reservationDate,
  reservationTime,
} = {}) {
  const band = saturdaySeatingBand({ establishmentId, reservationDate, reservationTime });
  if (!band) return null;

  // Faixa 1: reservas até 17h00 (14h às 17h)
  if (band === DAY_BAND) {
    const seats = Number(establishmentId) === PRACINHA_ID ? 10 : 8;
    return `Você terá uma mesa com ${seats} assentos e dois bistrôs de suporte. Conforme os convidados forem chegando, vamos acomodando todos na sua reserva, de acordo com a disponibilidade da casa.`;
  }

  // Faixa 2: reservas após as 17h00 até o fechamento
  return 'Nesse horário, você terá uma reserva de mesa com 6 assentos. Se, ao chegar à casa, sua mesa não estiver disponível, iremos disponibilizar uma mesa bistrô até que sua mesa fique pronta.';
}

/** O mesmo texto da confirmação, situado para quem ainda está combinando a reserva. */
function buildSaturdaySeatingHeadsUp(reservation = {}) {
  const notice = buildSaturdaySeatingConfirmationNotice(reservation);
  if (!notice) return null;
  return notice.replace(/^(?:Nesse horário, você terá|Você terá)/, HEADS_UP_LEAD);
}

/** Coloca o aviso antes da última pergunta da resposta; null se a resposta não pergunta nada. */
function insertBeforeFinalQuestion(replyText, notice) {
  const text = String(replyText || '').trim();
  const questionMark = text.lastIndexOf('?');
  if (questionMark === -1) return null;
  const head = text.slice(0, questionMark);
  const sentenceEnd = Math.max(
    head.lastIndexOf('. '),
    head.lastIndexOf('! '),
    head.lastIndexOf('? '),
    head.lastIndexOf('\n')
  );
  const before = sentenceEnd === -1 ? '' : text.slice(0, sentenceEnd + 1).trimEnd();
  const question = sentenceEnd === -1 ? text : text.slice(sentenceEnd + 1).trimStart();
  return [before, notice, question].filter(Boolean).join(' ');
}

function reservationStillOpen(turn, state) {
  if (turn.preReservationResult || turn.handoffToEvents) return false;
  if (state.reservation_created === true || state.reservation_id) return false;
  if (state.needs_human_handoff === true) return false;
  return state.event_mode !== 'pacote_fechado';
}

/**
 * Explica a regra de assentos de sábado antes de fechar: assim que a conversa tem
 * sábado, horário e quantidade de pessoas, o aviso entra uma vez, antes da próxima
 * pergunta da Sol. Mudou de casa ou de faixa de horário, explica de novo.
 */
function applySaturdaySeatingHeadsUp(turn, { establishmentId } = {}) {
  const replyText = typeof turn?.replyText === 'string' ? turn.replyText : '';
  const state = turn?.workingState && typeof turn.workingState === 'object' ? turn.workingState : null;
  if (!replyText.trim() || !state || !reservationStillOpen(turn, state)) return turn;

  const partySize = Number(state.quantidade_convidados);
  if (!Number.isFinite(partySize) || partySize <= 0) return turn;

  const reservation = {
    establishmentId: establishmentId || state.establishment_id,
    reservationDate: state.reservation_date,
    reservationTime: state.reservation_time,
  };
  const band = saturdaySeatingBand(reservation);
  if (!band) return turn;
  // A marca guarda casa e faixa: trocar de casa ou de faixa de horário pede nova explicação.
  const explained = `${Number(reservation.establishmentId)}:${band}`;
  if (state.saturday_seating_explained === explained) return turn;

  const explainedState = { ...state, saturday_seating_explained: explained };
  if (/\bassentos\b/i.test(replyText)) return { ...turn, workingState: explainedState };

  const withNotice = insertBeforeFinalQuestion(replyText, buildSaturdaySeatingHeadsUp(reservation));
  if (!withNotice) return turn;
  return { ...turn, replyText: withNotice, workingState: explainedState };
}

module.exports = {
  isSaturdayIsoDate,
  parseMinutesFromTime,
  saturdaySeatingBand,
  buildSaturdaySeatingConfirmationNotice,
  buildSaturdaySeatingHeadsUp,
  applySaturdaySeatingHeadsUp,
};
