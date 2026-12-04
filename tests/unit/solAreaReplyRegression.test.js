'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runAgentTurn } = require('../../services/agent/agentService');
const { mergeWorkingState } = require('../../services/agent/agentMemoryService');
const { breakRepeatedFunnelQuestion, parseOrdinalAreaChoice, parseShortAreaAnswer, sameFunnelQuestion } = require('../../services/agent/funnelAntiLoop');
const { parseReservationFieldsFromUserText, buildNextFieldQuestion, buildAvailabilityFingerprint } = require('../../services/agent/reservationFunnel');
const { futureFridayIso, sol, user } = require('../helpers/justinoTurnHarness');

delete process.env.OPENAI_API_KEY;
const request = 'Seria para sexta feira a partir das 20h chamando em torno de 50 pessoas';
const legacyQuestion = 'Me diz rapidinho qual espaço você prefere (por exemplo, área coberta ou descoberta) que eu já sigo com a sua reserva.';
const pool = { query: async () => ({ rows: [] }) };

function slot(id) {
  const state = {
    establishment_id: id,
    reservation_date: futureFridayIso(),
    reservation_date_confirmed: true,
    ...parseReservationFieldsFromUserText(request, { establishment_id: id }),
  };
  return { ...state, availability_checked_for: buildAvailabilityFingerprint(state) };
}

for (const [id, input, question, label] of [
  [1, 'Descoberta', legacyQuestion, 'área descoberta'],
  [1, 'Area descoberta', legacyQuestion, 'área descoberta'],
  [1, 'Coberta', legacyQuestion, 'área coberta'],
  [8, 'Area descoberta', legacyQuestion, 'Praça'],
  [9, 'Descoberta', legacyQuestion, 'Área Externa'],
  [7, 'Mesas Redondas', 'Prefere Deck - Mesas, Deck - Mesas Redondas ou Bar Central?', 'Deck - Mesas Redondas'],
]) {
  test(`casa ${id}: "${input}" avança no WhatsApp mesmo com a área já extraída`, async () => {
    const history = [user(request), sol(question), user(input)];
    const state = slot(id);
    // O receptor do WhatsApp já aplicou os campos da mensagem antes de chamar runAgentTurn.
    const prepared = mergeWorkingState(state, parseReservationFieldsFromUserText(input, state, history));
    const turn = await runAgentTurn({
      pool, messageHistory: history, context: { lockedEstablishmentId: id }, memory: { workingState: prepared },
    });
    assert.equal(turn.workingState.area_label, label);
    assert.equal(turn.workingState.reservation_time, '20:00');
    assert.equal(turn.workingState.quantidade_convidados, 50);
    assert.equal(turn.workingState.reservation_date, state.reservation_date);
    assert.ok(turn.replyText.includes(label), 'reconhece a preferência, sem prometer mesa');
    assert.match(turn.replyText, /nome|e-mail|nascimento/i);
    assert.doesNotMatch(turn.replyText, /qual espaço|prefere|reserva confirmada/i);
    assert.ok(!turn.handoffToEvents);
  });
}

test('a recuperação da pergunta repetida guarda a zona descoberta, não a coberta', () => {
  const turn = breakRepeatedFunnelQuestion({
    nextQuestion: 'Você prefere a área coberta ou a área descoberta?',
    messageHistory: [user(request), sol(legacyQuestion), user('Area descoberta')],
    workingState: slot(1),
    buildNextQuestion: buildNextFieldQuestion,
  });
  assert.equal(turn.workingState.area_id, 2);
  assert.equal(turn.workingState.justino_zone, 'descoberta');
  assert.match(turn.replyText, /nome|e-mail|nascimento/i);
});

test('mencionar a escolha não transforma uma pergunta nova em pergunta de área', () => {
  assert.equal(sameFunnelQuestion('Anotei a área descoberta. Qual seu nome?', legacyQuestion), false);
  assert.equal(sameFunnelQuestion(
    'A área coberta e a área descoberta estão sem mesa livre pra esse grupo. Quer tentar outro horário?',
    legacyQuestion
  ), false);
  assert.equal(parseShortAreaAnswer('coberta ou descoberta', 1), null);
});

test('preserva a escolha sem confirmar uma data ainda pendente nem prometer vaga', async () => {
  const date = futureFridayIso();
  const history = [user(request), sol(legacyQuestion), user('Descoberta')];
  const state = {
    establishment_id: 1, pending_reservation_date_iso: date, reservation_date_confirmed: false,
    reservation_time: '20:00', quantidade_convidados: 50,
  };
  const prepared = mergeWorkingState(state, parseReservationFieldsFromUserText('Descoberta', state, history));
  const turn = await runAgentTurn({
    pool, messageHistory: history, context: { lockedEstablishmentId: 1 }, memory: { workingState: prepared },
  });
  assert.equal(turn.workingState.justino_zone, 'descoberta');
  assert.equal(turn.workingState.reservation_date, undefined);
  assert.match(turn.replyText, /confirmando/);
  assert.doesNotMatch(turn.replyText, /disponibilidade|prefere|garantida/i);
});

test('a reformulação oferece opções da própria casa quando ainda não há escolha', () => {
  for (const [id, options] of [[8, /Balcão.+Praça/i], [7, /Deck.+Bar Central/i], [9, /interna.+externa.+salão/i]]) {
    const state = slot(id);
    const nextQuestion = buildNextFieldQuestion(state);
    const turn = breakRepeatedFunnelQuestion({
      nextQuestion, messageHistory: [sol(nextQuestion), user('Não entendi')],
      workingState: state, buildNextQuestion: buildNextFieldQuestion,
    });
    assert.match(turn.replyText, options);
    assert.notEqual(turn.replyText, nextQuestion);
    assert.equal(
      parseOrdinalAreaChoice('2.', state, [sol(turn.replyText)]).area_label,
      parseShortAreaAnswer('2', id).area_label
    );
    assert.doesNotMatch(turn.replyText, /coberta/i);
    assert.equal(turn.workingState.area_label, undefined);
  }
});
