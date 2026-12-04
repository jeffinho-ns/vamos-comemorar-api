'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateWorkingStateSlot } = require('../../services/agent/reservationSlotGuard');
const { buildNextFieldQuestion } = require('../../services/agent/reservationFunnel');
const { PRACINHA_FAQS } = require('../../services/agent/pracinhaFaqCatalog');
const { detectFaqTopicsFromUserText } = require('../../services/agent/faqTopicCanonical');
const { analyzeFaqAnswer } = require('../../services/agent/faqAnswerRole');

const card = PRACINHA_FAQS.find((item) => item.topic === 'eventos_exclusivos_dezembro');

test('11/12 às 20h não abre reserva comum na Pracinha', () => {
  const evaluation = evaluateWorkingStateSlot({
    establishment_id: 8,
    reservation_date: '2026-12-11',
    reservation_time: '20:00',
  });
  assert.equal(evaluation.ok, false);
  assert.equal(evaluation.reason, 'exclusive_event');
  assert.match(evaluation.replyText, /17h30 às 23h/);
  assert.match(evaluation.replyText, /a partir das 23h10/);
  assert.doesNotMatch(evaluation.replyText, /Lammart|Full Commerce|OS ENVIADA|121|70 pessoas/i);
});

test('17/12 às 19h também fica para depois do evento', () => {
  const evaluation = evaluateWorkingStateSlot({
    establishment_id: 8,
    reservation_date: '2026-12-17',
    reservation_time: '19:00',
  });
  assert.equal(evaluation.reason, 'exclusive_event');
  assert.match(evaluation.replyText, /19h às 23h/);
});

test('23h10 e outra sexta seguem liberados', () => {
  for (const state of [
    { establishment_id: 8, reservation_date: '2026-12-11', reservation_time: '23:10' },
    { establishment_id: 8, reservation_date: '2026-12-17', reservation_time: '23:30' },
    { establishment_id: 8, reservation_date: '2026-12-18', reservation_time: '20:00' },
    { establishment_id: 1, reservation_date: '2026-12-11', reservation_time: '20:00' },
  ]) {
    assert.equal(evaluateWorkingStateSlot(state).reason, undefined, JSON.stringify(state));
  }
});

test('sem horário, a próxima pergunta já explica o evento exclusivo', () => {
  const question = buildNextFieldQuestion({
    establishment_id: 8,
    reservation_date: '2026-12-11',
    reservation_date_confirmed: true,
    quantidade_convidados: 8,
  });
  assert.match(question, /exclusiva para um evento das 17h30/);
  assert.match(question, /horário/i);
  assert.equal((question.match(/\?/g) || []).length, 1);
});

test('a ficha da Pracinha cobre os dois dias e a pergunta acha o assunto', () => {
  assert.ok(card);
  assert.match(card.answer, /11\/12/);
  assert.match(card.answer, /17\/12/);
  assert.equal(analyzeFaqAnswer(card.answer).role, 'reference');
  assert.ok(
    detectFaqTopicsFromUserText('consigo reservar dia 11/12?', { establishmentId: 8 })
      .includes('eventos_exclusivos_dezembro')
  );
  assert.ok(
    detectFaqTopicsFromUserText('vai ter evento exclusivo?', { establishmentId: 8 })
      .includes('eventos_exclusivos_dezembro')
  );
});
