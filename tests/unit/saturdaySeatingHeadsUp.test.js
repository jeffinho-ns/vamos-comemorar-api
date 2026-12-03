'use strict';

/**
 * A regra de assentos de sábado é explicada ANTES de fechar a reserva (junto do
 * próximo pedido de dados) e repetida na confirmação. O texto é o das atendentes.
 */
delete process.env.OPENAI_API_KEY;

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  applySaturdaySeatingHeadsUp,
  buildSaturdaySeatingHeadsUp,
} = require('../../services/agent/saturdaySeatingNotice');
const { invalidateFaqCache } = require('../../services/agent/faqPrefetchService');
const { user, sol, agentTurn, futureSaturdayIso, futureFridayIso } = require('../helpers/justinoTurnHarness');

const SATURDAY = '2026-12-12';
const AREA_QUESTION = 'Prefere a área coberta ou descoberta?';
const turn = (replyText, state, extra = {}) => ({
  replyText,
  workingState: { establishment_id: 1, ...state },
  toolTrace: [],
  preReservationResult: null,
  ...extra,
});
const saturdayState = (time = '15:00', party = 12) => ({
  reservation_date: SATURDAY,
  reservation_time: time,
  quantidade_convidados: party,
});

beforeEach(() => {
  invalidateFaqCache();
});

describe('texto do aviso antes de fechar', () => {
  it('Justino, sábado até as 17h: mesa com 8 assentos e dois bistrôs', () => {
    const text = buildSaturdaySeatingHeadsUp({ establishmentId: 1, reservationDate: SATURDAY, reservationTime: '15:00' });
    assert.equal(
      text,
      'No sábado nesse horário, você terá uma mesa com 8 assentos e dois bistrôs de suporte. Conforme os convidados forem chegando, vamos acomodando todos na sua reserva, de acordo com a disponibilidade da casa.'
    );
  });

  it('Pracinha, sábado até as 17h: mesa com 10 assentos', () => {
    const text = buildSaturdaySeatingHeadsUp({ establishmentId: 8, reservationDate: SATURDAY, reservationTime: '14:00' });
    assert.match(text, /mesa com 10 assentos e dois bistrôs de suporte/);
  });

  it('sábado depois das 17h: mesa com 6 assentos e bistrô de espera', () => {
    for (const establishmentId of [1, 8]) {
      const text = buildSaturdaySeatingHeadsUp({ establishmentId, reservationDate: SATURDAY, reservationTime: '20:00' });
      assert.equal(
        text,
        'No sábado nesse horário, você terá uma reserva de mesa com 6 assentos. Se, ao chegar à casa, sua mesa não estiver disponível, iremos disponibilizar uma mesa bistrô até que sua mesa fique pronta.'
      );
    }
  });

  it('outro dia ou outra casa não tem aviso', () => {
    assert.equal(buildSaturdaySeatingHeadsUp({ establishmentId: 1, reservationDate: '2026-12-11', reservationTime: '15:00' }), null);
    assert.equal(buildSaturdaySeatingHeadsUp({ establishmentId: 7, reservationDate: SATURDAY, reservationTime: '15:00' }), null);
  });
});

describe('quando o aviso entra na resposta', () => {
  it('entra antes da pergunta e fica marcado como explicado', () => {
    const result = applySaturdaySeatingHeadsUp(turn(AREA_QUESTION, saturdayState()));
    assert.match(result.replyText, /^No sábado nesse horário, você terá uma mesa com 8 assentos/);
    assert.ok(result.replyText.endsWith(AREA_QUESTION));
    assert.equal((result.replyText.match(/\?/g) || []).length, 1);
    assert.equal(result.workingState.saturday_seating_explained, '1:ate_17h');
  });

  it('fica entre a resposta a uma dúvida e a pergunta do funil', () => {
    const reply = `A casa não tem estacionamento próprio. ${AREA_QUESTION}`;
    const result = applySaturdaySeatingHeadsUp(turn(reply, saturdayState()));
    assert.match(result.replyText, /^A casa não tem estacionamento próprio\. No sábado nesse horário/);
    assert.ok(result.replyText.endsWith(AREA_QUESTION));
  });

  it('não repete na mesma faixa de horário e volta a explicar se a faixa mudar', () => {
    const explained = { ...saturdayState(), saturday_seating_explained: '1:ate_17h' };
    assert.equal(applySaturdaySeatingHeadsUp(turn(AREA_QUESTION, explained)).replyText, AREA_QUESTION);

    const movedToNight = { ...saturdayState('20:00'), saturday_seating_explained: '1:ate_17h' };
    const result = applySaturdaySeatingHeadsUp(turn(AREA_QUESTION, movedToNight));
    assert.match(result.replyText, /mesa com 6 assentos/);
    assert.equal(result.workingState.saturday_seating_explained, '1:apos_17h');
  });

  it('trocou do Justino para a Pracinha: explica de novo, com os assentos da Pracinha', () => {
    const fromJustino = { ...saturdayState(), establishment_id: 8, saturday_seating_explained: '1:ate_17h' };
    const result = applySaturdaySeatingHeadsUp(turn(AREA_QUESTION, fromJustino), { establishmentId: 8 });
    assert.match(result.replyText, /mesa com 10 assentos e dois bistrôs de suporte/);
    assert.equal(result.workingState.saturday_seating_explained, '8:ate_17h');
  });

  it('se a Sol já falou dos assentos, só marca como explicado', () => {
    const reply = `Nesse horário você terá uma mesa com 8 assentos e dois bistrôs. ${AREA_QUESTION}`;
    const result = applySaturdaySeatingHeadsUp(turn(reply, saturdayState()));
    assert.equal(result.replyText, reply);
    assert.equal(result.workingState.saturday_seating_explained, '1:ate_17h');
  });

  it('não entra sem data de sábado, horário e pessoas, nem em resposta sem pergunta', () => {
    const cases = [
      turn(AREA_QUESTION, { reservation_date: '2026-12-11', reservation_time: '15:00', quantidade_convidados: 12 }),
      turn(AREA_QUESTION, { reservation_date: SATURDAY, quantidade_convidados: 12 }),
      turn(AREA_QUESTION, { reservation_date: SATURDAY, reservation_time: '15:00' }),
      turn(AREA_QUESTION, { pending_reservation_date_iso: SATURDAY, reservation_time: '15:00', quantidade_convidados: 12 }),
      turn('Anotado, já sigo com a sua reserva.', saturdayState()),
    ];
    for (const item of cases) {
      const result = applySaturdaySeatingHeadsUp(item);
      assert.equal(result.replyText, item.replyText);
      assert.equal(result.workingState.saturday_seating_explained, undefined);
    }
  });

  it('não entra quando a reserva fechou, foi para a equipe ou é pacote de evento', () => {
    const cases = [
      turn('Fechado! Posso ajudar em algo mais?', saturdayState(), { preReservationResult: { ok: true } }),
      turn(AREA_QUESTION, { ...saturdayState(), reservation_id: 99 }),
      turn(AREA_QUESTION, saturdayState(), { handoffToEvents: true }),
      turn(AREA_QUESTION, { ...saturdayState(), needs_human_handoff: true }),
      turn('Me manda o nome da empresa?', { ...saturdayState(), event_mode: 'pacote_fechado' }),
    ];
    for (const item of cases) {
      assert.equal(applySaturdaySeatingHeadsUp(item).replyText, item.replyText);
    }
  });

  it('outra casa não é afetada', () => {
    const item = turn(AREA_QUESTION, { ...saturdayState(), establishment_id: 7 });
    assert.equal(applySaturdaySeatingHeadsUp(item).replyText, AREA_QUESTION);
  });
});

describe('conversa no Seu Justino', () => {
  const ASKED_TIME_AND_PARTY = 'Me diz o horário que pretende chegar e quantas pessoas vai levar?';
  const confirmedDate = (iso) => ({ establishment_id: 1, reservation_date: iso, reservation_date_confirmed: true });

  it('sábado à tarde: explica os assentos junto do próximo pedido e não repete depois', async () => {
    const history = [sol(ASKED_TIME_AND_PARTY), user('15h, 12 pessoas')];
    const first = await agentTurn(history, confirmedDate(futureSaturdayIso()));

    assert.match(first.replyText, /No sábado nesse horário, você terá uma mesa com 8 assentos e dois bistrôs de suporte/);
    assert.match(first.replyText, /área coberta ou a área descoberta\?$/);
    assert.equal((first.replyText.match(/\?/g) || []).length, 1);
    assert.equal(first.workingState.saturday_seating_explained, '1:ate_17h');

    history.push(sol(first.replyText), user('descoberta'));
    const second = await agentTurn(history, first.workingState);
    assert.equal(second.workingState.area_label, 'área descoberta');
    assert.doesNotMatch(second.replyText, /assentos/);
  });

  it('sábado à noite: explica a mesa de 6 assentos', async () => {
    const history = [sol(ASKED_TIME_AND_PARTY), user('20h, 12 pessoas')];
    const first = await agentTurn(history, confirmedDate(futureSaturdayIso()));
    assert.match(first.replyText, /No sábado nesse horário, você terá uma reserva de mesa com 6 assentos/);
    assert.equal(first.workingState.saturday_seating_explained, '1:apos_17h');
  });

  it('sexta não recebe o aviso', async () => {
    const history = [sol(ASKED_TIME_AND_PARTY), user('19h, 12 pessoas')];
    const first = await agentTurn(history, confirmedDate(futureFridayIso()));
    assert.equal(first.workingState.reservation_time, '19:00');
    assert.doesNotMatch(first.replyText, /assentos/);
    assert.equal(first.workingState.saturday_seating_explained, undefined);
  });
});
