'use strict';

const { guestZonePromptForClient } = require('./seuJustinoReservationAreas');
const { guestAreaPromptForClient } = require('./reservaRooftopReservationAreas');

const questions = new Map([
  [1, guestZonePromptForClient()],
  [7, 'Qual área combina melhor pra você: Deck - Mesas, Deck - Mesas Redondas ou Bar Central?'],
  [8, 'No Pracinha, prefere o Balcão ou a Praça?'],
  [9, guestAreaPromptForClient()],
]);

function reservationAreaQuestion(establishmentId) {
  return questions.get(Number(establishmentId)) || '';
}

module.exports = { reservationAreaQuestion };
