'use strict';

/**
 * WhatsApp do Seu Justino, 02/12/2026 — Michelle pediu 18/12 e a reserva saiu para
 * terça, 08/12: em "se chover vocês irão ter onde realocar?" o verbo "ter" foi lido
 * como dia da semana e trocou uma data já confirmada.
 */
delete process.env.OPENAI_API_KEY;

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { resolveDateFromText } = require('../../nlp/dateResolver');
const { buildReservationDateHint } = require('../../services/agent/reservationDateHint');
const { parseOccasionFromUserText } = require('../../services/agent/reservationFunnel');
const { invalidateFaqCache } = require('../../services/agent/faqPrefetchService');
const { user, sol, futureFridayIso, silently, agentTurn } = require('../helpers/justinoTurnHarness');

beforeEach(() => {
  invalidateFaqCache();
});

describe('data da reserva: palavra comum não vira dia da semana', () => {
  it('o verbo "ter" não é terça-feira', () => {
    for (const text of [
      'Sim, mas se chover vocês irão ter onde realocar?',
      'Vai ter música?',
      'Pra levar bolo precisa ter reserva?',
      'ter',
    ]) {
      assert.equal(resolveDateFromText(text).ok, false, text);
    }
  });

  it('abreviação dentro de frase não é data; sozinha continua valendo', () => {
    assert.equal(resolveDateFromText('Paga qua tô pra reservar? Cobra cover?').ok, false);
    assert.equal(resolveDateFromText('Atendimento seg-sex das 9h às 18h').ok, false);
    assert.equal(resolveDateFromText('Sab').weekdayIndex, 6);
    assert.equal(resolveDateFromText('na sex').weekdayIndex, 5);
    assert.equal(resolveDateFromText('prox qui').weekdayIndex, 4);
  });

  it('"segunda vez" e "segunda opção" são ordinais', () => {
    assert.equal(resolveDateFromText('é a segunda vez que vamos').ok, false);
    assert.equal(resolveDateFromText('A princípio é a segunda opção').ok, false);
  });

  it('nome do dia por extenso continua resolvendo', () => {
    assert.equal(resolveDateFromText('pode ser na terça').weekdayIndex, 2);
    assert.equal(resolveDateFromText('quero reserva para essa sexta').weekdayIndex, 5);
    assert.equal(resolveDateFromText('segunda-feira').weekdayIndex, 1);
    assert.equal(resolveDateFromText('quero pra quinta 20h 8 pessoas').weekdayIndex, 4);
  });

  it('dia seguido de "mesa", "reserva" ou "pessoas" continua sendo o dia', () => {
    assert.equal(resolveDateFromText('sexta mesa pra quatro').weekdayIndex, 5);
    assert.equal(resolveDateFromText('quero pra sexta reserva de aniversário').weekdayIndex, 5);
    assert.equal(resolveDateFromText('sábado pessoas: dez').weekdayIndex, 6);
  });
});

describe('data já confirmada não é trocada sem o cliente pedir', () => {
  const confirmedIso = futureFridayIso();
  const state = {
    establishment_id: 1,
    reservation_date: confirmedIso,
    reservation_date_confirmed: true,
    reservation_time: '19:00',
    quantidade_convidados: 25,
  };
  const hint = (userText, history = []) =>
    silently(async () =>
      buildReservationDateHint({
        userText,
        referenceDateIso: new Date().toISOString().slice(0, 10),
        workingState: state,
        messageHistory: [...history, user(userText)],
      })
    );

  it('pergunta sobre chuva mantém a data', async () => {
    const result = await hint('Sim, mas se chover vocês irão ter onde realocar?', [
      user('mcbillett@gmail.com 02/08/1994'),
      sol('posso fechar vocês lá?'),
    ]);
    assert.equal(result.patch.reservation_date, undefined);
  });

  it('data de mensagem antiga (nascimento sem ano) não remarca', async () => {
    const result = await hint('Coberta', [
      user('meu email é a@b.com, nasci 02/08'),
      sol('Qual ano?'),
      user('1994'),
      sol('Você prefere a área coberta ou a área descoberta?'),
    ]);
    assert.equal(result.patch.reservation_date, undefined);
  });

  it('dia da semana citado numa pergunta não remarca', async () => {
    const result = await hint('E no sábado vocês têm música ao vivo também?');
    assert.equal(result.patch.reservation_date, undefined);
  });

  it('pedido claro de troca continua remarcando', async () => {
    const byWeekday = await hint('na verdade prefiro sábado');
    assert.equal(resolveDateFromText('sábado').iso, byWeekday.patch.reservation_date);
    const byNumber = await hint('pode mudar pra 30/12?');
    assert.match(byNumber.patch.reservation_date, /-12-30$/);
  });
});

describe('print Michelle: reserva fecha na data combinada', () => {
  it('"se chover vocês irão ter onde realocar?" não mexe na data', async () => {
    const confirmedIso = futureFridayIso();
    const result = await agentTurn(
      [
        user('mcbillett@gmail.com 02/08/1994'),
        sol('É alguma data especial, tipo aniversário?'),
        user('Não'),
        sol('A área coberta comporta no máximo 12 pessoas juntando mesas. Pra 25, o caminho é a área descoberta — posso fechar vocês lá?'),
        user('Sim, mas se chover vocês irão ter onde realocar?'),
      ],
      {
        establishment_id: 1,
        client_name: 'Michelle Billett',
        client_email: 'mcbillett@gmail.com',
        data_nascimento: '1994-08-02',
        reservation_date: confirmedIso,
        reservation_date_confirmed: true,
        reservation_time: '19:00',
        quantidade_convidados: 25,
        justino_zone: 'coberta',
        area_label: 'área coberta',
        area_id: 1,
        occasion_declined: true,
        pending_justino_zone: 'descoberta',
      }
    );
    assert.equal(result.workingState.reservation_date, confirmedIso);
  });

  it('"Confraternização do trabalho" responde a pergunta de ocasião e vai para a observação', () => {
    const state = {
      establishment_id: 1,
      client_name: 'Michelle Billett',
      client_email: 'mcbillett@gmail.com',
      data_nascimento: '1994-08-02',
      reservation_date: futureFridayIso(),
      reservation_time: '19:00',
      quantidade_convidados: 25,
      justino_zone: 'coberta',
      area_label: 'área coberta',
      area_id: 1,
    };
    const asked = (text) => [sol('É alguma data especial, tipo aniversário?'), user(text)];
    const occasion = (text) => parseOccasionFromUserText(text, state, asked(text));

    assert.deepEqual(occasion('Confraternização do trabalho'), {
      occasion_declined: true,
      observacoes: 'Ocasião: Confraternização do trabalho',
    });
    assert.deepEqual(occasion('Não'), { occasion_declined: true });
    assert.deepEqual(occasion('espera, quero mudar o horário'), {});
    assert.deepEqual(occasion('tem estacionamento?'), {});
    assert.deepEqual(occasion('kkkk'), {});
  });
});
