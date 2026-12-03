'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildAgentReservationOperatingBlock } = require('../../services/agent/reservationOperatingContext');

const SEU_JUSTINO_HOURS = [
  { weekday: 0, is_open: true, start_time: '12:00:00', end_time: '21:00:00', second_start_time: null, second_end_time: null },
  { weekday: 1, is_open: false, start_time: null, end_time: null, second_start_time: null, second_end_time: null },
  { weekday: 5, is_open: true, start_time: '18:00:00', end_time: '03:30:00', second_start_time: null, second_end_time: null },
  { weekday: 6, is_open: true, start_time: '14:00:00', end_time: '05:00:00', second_start_time: null, second_end_time: null },
];

function fakePool(hours) {
  return {
    async query(sql) {
      if (/restaurant_reservation_operating_hours/.test(sql)) return { rows: hours };
      return { rows: [] };
    },
  };
}

test('horário semanal do painel chega ao modelo com o dia da semana em cada linha', async () => {
  const block = await buildAgentReservationOperatingBlock(fakePool(SEU_JUSTINO_HOURS), 1, 'Seu Justino');

  assert.match(block, /^dom: 12:00-21:00$/m);
  assert.match(block, /^seg: fechado$/m);
  assert.match(block, /^sex: 18:00-03:30$/m);
  // O horário salvo no painel vale; o padrão do código (12:00–03:30) não aparece como rótulo.
  assert.match(block, /^sáb: 14:00-05:00$/m);
  assert.doesNotMatch(block, /12:00–03:30/);
});

test('dia sem horário salvo no painel usa a janela padrão da casa, com o dia da semana', async () => {
  const block = await buildAgentReservationOperatingBlock(fakePool(SEU_JUSTINO_HOURS), 1, 'Seu Justino');
  assert.match(block, /^ter: 18:00-01:00$/m);
});
