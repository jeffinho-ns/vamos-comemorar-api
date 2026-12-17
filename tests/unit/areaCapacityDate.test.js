const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeReservationDateToYmd,
  checkAreaCapacity,
} = require('../../services/areaCapacityCheck');

test('normalizeReservationDateToYmd converte Date do pg sem gerar "Fri Dec 18" ou "Sat Dec 19"', () => {
  const friDec18 = new Date(2026, 11, 18); // 2026-12-18 (sexta)
  const satDec19 = new Date(2026, 11, 19); // 2026-12-19 (sábado)
  assert.equal(normalizeReservationDateToYmd(friDec18), '2026-12-18');
  assert.equal(normalizeReservationDateToYmd(satDec19), '2026-12-19');
});

test('normalizeReservationDateToYmd aceita YYYY-MM-DD e ISO completo válidos', () => {
  assert.equal(normalizeReservationDateToYmd('2026-12-18'), '2026-12-18');
  assert.equal(normalizeReservationDateToYmd('2026-12-19T19:30:00.000Z'), '2026-12-19');
  assert.equal(normalizeReservationDateToYmd('2024-02-29'), '2024-02-29'); // ano bissexto
});

test('normalizeReservationDateToYmd rejeita formatos inválidos, nulos e datas fora do calendário', () => {
  assert.equal(normalizeReservationDateToYmd('Fri Dec 18'), null);
  assert.equal(normalizeReservationDateToYmd('Sat Dec 19'), null);
  assert.equal(normalizeReservationDateToYmd('2026-02-29'), null); // não bissexto
  assert.equal(normalizeReservationDateToYmd('2026-02-30'), null);
  assert.equal(normalizeReservationDateToYmd('2026-04-31'), null);
  assert.equal(normalizeReservationDateToYmd('2026-13-01'), null);
  assert.equal(normalizeReservationDateToYmd('2026-00-10'), null);
  assert.equal(normalizeReservationDateToYmd(''), null);
  assert.equal(normalizeReservationDateToYmd(null), null);
  assert.equal(normalizeReservationDateToYmd(undefined), null);
  assert.equal(normalizeReservationDateToYmd(new Date('invalid')), null);
});

test('checkAreaCapacity envia YYYY-MM-DD ao SQL mesmo quando pg retorna Date object', async () => {
  const capturedParams = [];
  const mockPool = {
    async query(sql, params) {
      capturedParams.push({ sql, params });
      if (sql.includes('FROM restaurant_reservations rr')) {
        return {
          rows: [
            {
              id: 501,
              area_id: 10,
              reservation_date: new Date(2026, 11, 18),
              establishment_id: 7,
              number_of_people: 6,
              area_display_name: 'Rooftop',
              table_number: '12',
              area_name: 'Rooftop',
              restaurant_area_name: 'Rooftop',
              capacity_dinner: 40,
              capacity_lunch: 30,
            },
          ],
        };
      }
      if (sql.includes('SUM(number_of_people)')) {
        return { rows: [{ total_people: 14 }] };
      }
      return { rows: [] };
    },
  };

  const result = await checkAreaCapacity(mockPool, { reservationId: 501 });
  assert.equal(result.applies, true);
  assert.equal(result.capacity, 40);
  assert.equal(result.reserved_people, 14);
  assert.equal(result.requested_people, 6);
  assert.equal(result.fits, true);
  assert.equal(result.remaining, 20);

  const sumCall = capturedParams.find((c) => c.sql.includes('SUM(number_of_people)'));
  assert.ok(sumCall, 'deve executar consulta de soma de capacidade');
  assert.equal(sumCall.params[0], '2026-12-18');
});
