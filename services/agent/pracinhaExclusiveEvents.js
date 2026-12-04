'use strict';

/**
 * Pracinha do Seu Justino: dois eventos com a casa exclusiva.
 * A reserva comum desses dias só começa às 23h10.
 * Nome do contratante, quantidade e status interno não vão para o cliente.
 */

const PRACINHA_ID = 8;

const EVENTS = [
  {
    iso: '2026-12-11',
    weekdayLabel: 'sexta',
    shortDate: '11/12',
    start: '17:30',
    end: '23:00',
    opensAt: '23:10',
  },
  {
    iso: '2026-12-17',
    weekdayLabel: 'quinta',
    shortDate: '17/12',
    start: '19:00',
    end: '23:00',
    opensAt: '23:10',
  },
];

function clockLabel(value) {
  const match = String(value || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return String(value || '');
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return minutes === 0 ? `${hours}h` : `${hours}h${String(minutes).padStart(2, '0')}`;
}

function minutesOf(value) {
  const match = String(value || '').match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function eventForDate(establishmentId, isoDate) {
  if (Number(establishmentId) !== PRACINHA_ID) return null;
  const iso = String(isoDate || '').slice(0, 10);
  return EVENTS.find((event) => event.iso === iso) || null;
}

function exclusiveEventStatement(event) {
  return `Na ${event.weekdayLabel} ${event.shortDate} a Pracinha fica exclusiva para um evento das ${clockLabel(event.start)} às ${clockLabel(event.end)}. A reserva comum nesse dia só pode ser feita a partir das ${clockLabel(event.opensAt)}.`;
}

function pracinhaExclusiveEventsAnswer() {
  return EVENTS.map(exclusiveEventStatement).join(' ');
}

function reservationDateIso(state = {}) {
  return String(state.reservation_date || state.pending_reservation_date_iso || '').slice(0, 10);
}

/** Aviso para a próxima pergunta, enquanto o horário ainda não foi escolhido. */
function pracinhaExclusiveNotice(state = {}) {
  if (String(state.reservation_time || '').slice(0, 5)) return '';
  const event = eventForDate(state.establishment_id, reservationDateIso(state));
  return event ? exclusiveEventStatement(event) : '';
}

/** Recusa o horário quando ele cai dentro do evento. Null quando a reserva pode seguir. */
function evaluatePracinhaExclusiveEvent({ establishmentId, dateIso, timeHHmm } = {}) {
  const event = eventForDate(establishmentId, dateIso);
  const minutes = minutesOf(timeHHmm);
  if (!event || minutes == null) return null;
  if (minutes >= minutesOf(event.opensAt)) return null;
  return {
    ok: false,
    reason: 'exclusive_event',
    replyText: `${exclusiveEventStatement(event)} Qual horário a partir das ${clockLabel(event.opensAt)} fica melhor?`,
  };
}

module.exports = {
  evaluatePracinhaExclusiveEvent,
  pracinhaExclusiveNotice,
  pracinhaExclusiveEventsAnswer,
};
