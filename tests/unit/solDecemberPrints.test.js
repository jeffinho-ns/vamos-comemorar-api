'use strict';

/**
 * WhatsApp do Seu Justino, 02/12/2026:
 * - Tatyane: "Tem disponibilidade para o dia 11/12" recebeu o evento semanal cru
 *   ("Na observação está…", "A entrada é 0.00") em vez da ficha da sexta.
 * - Jeniffer: três dúvidas seguidas terminaram em "já chamei alguém da equipe".
 */
delete process.env.OPENAI_API_KEY;

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  looksLikeAvailabilityAsk,
  looksLikeEventProgramQuestion,
  detectFaqTopicsFromUserText,
} = require('../../services/agent/faqTopicCanonical');
const { buildAvailabilityAskReply } = require('../../services/agent/availabilityAskReply');
const {
  formatEventProgramReply,
  formatEventProgramPromptBlock,
  isWeeklyOnlyProgram,
} = require('../../services/agent/establishmentEventProgram');
const {
  breakRepeatedFunnelQuestion,
  countRecentSameQuestion,
  sameFunnelQuestion,
} = require('../../services/agent/funnelAntiLoop');
const { invalidateFaqCache } = require('../../services/agent/faqPrefetchService');
const { tryFaqFirstReply } = require('../../services/agent/agentService');
const {
  JUSTINO,
  PULL,
  HANDOFF_RE,
  FRIDAY_WEEKLY_ROW,
  user,
  sol,
  justinoPool,
  silently,
  agentTurn,
} = require('../helpers/justinoTurnHarness');

beforeEach(() => {
  invalidateFaqCache();
});

describe('print Tatyane: disponibilidade não é pergunta de programação', () => {
  it('pedido de vaga com data não cai em programação do dia', () => {
    assert.equal(looksLikeAvailabilityAsk('Tem disponibilidade para o dia 11/12'), true);
    assert.equal(looksLikeEventProgramQuestion('Tem disponibilidade para o dia 11/12'), false);
    assert.equal(looksLikeEventProgramQuestion('tem vaga pro dia 20/12?'), false);
    assert.equal(looksLikeEventProgramQuestion('o que vai ter no dia 11/12?'), true);
    assert.equal(looksLikeAvailabilityAsk('vocês têm vaga de emprego?'), false);
  });

  it('a Sol guarda a data e pede horário e pessoas, sem falar do evento', async () => {
    const result = await agentTurn(
      [
        user('Olá, gostaria de realizar uma reserva no Seu Justino'),
        sol('Oi, Tatyane! Tudo bem? Pra quando seria sua reserva?'),
        user('Tem disponibilidade para o dia 11/12'),
      ],
      { establishment_id: 1, client_name: 'Tatyane Frauches' }
    );
    assert.match(result.workingState.reservation_date, /-12-11$/);
    assert.match(result.replyText, /dia 11\/12/);
    assert.match(result.replyText, /horário que pretende chegar e quantas pessoas/);
    assert.doesNotMatch(result.replyText, /Toda Sexta|observação|entrada free|0[.,]00/i);
    assert.equal((result.replyText.match(/\?/g) || []).length, 1);
  });

  it('sem data conhecida o atalho não responde', () => {
    assert.equal(
      buildAvailabilityAskReply({
        userText: 'Tem disponibilidade?',
        workingState: { establishment_id: 1 },
      }),
      null
    );
  });
});

describe('programação: a ficha do dia vence o evento fixo da semana', () => {
  const weeklyProgram = {
    iso: '2026-12-11',
    label: 'sexta-feira, dia 11/12/2026',
    events: [
      {
        id: 23,
        name: 'Toda Sexta - Justino',
        weekly: true,
        timeLabel: '20h',
        observation: FRIDAY_WEEKLY_ROW.observacao,
        entryPrice: '',
        attractions: [],
      },
    ],
  };

  it('a resposta do evento não diz "Na observação está" nem preço zerado', async () => {
    const pool = justinoPool({ withCards: false });
    const result = await silently(() =>
      tryFaqFirstReply({
        pool,
        messageHistory: [user('O que vai ter na sexta?')],
        context: JUSTINO,
        memory: { workingState: { establishment_id: 1 } },
      })
    );
    assert.match(result.replyText, /Toda Sexta - Justino/);
    assert.doesNotMatch(result.replyText, /Na observação está/);
    assert.doesNotMatch(result.replyText, /A entrada é/);
    assert.doesNotMatch(result.replyText, /0[.,]00/);
    assert.doesNotMatch(formatEventProgramReply(weeklyProgram), /\.\./);
  });

  it('com a ficha da sexta cadastrada, responde pela ficha e não pelo evento semanal', async () => {
    const result = await silently(() =>
      tryFaqFirstReply({
        pool: justinoPool(),
        messageHistory: [user('O que vai ter na sexta?')],
        context: JUSTINO,
        memory: { workingState: { establishment_id: 1 } },
      })
    );
    assert.match(result.replyText, /Às sextas a casa funciona das 18h/);
    assert.doesNotMatch(result.replyText, /Toda Sexta - Justino/);
    assert.doesNotMatch(result.replyText, /entrada free/i);
    assert.equal(result.toolTrace[0].name, 'consultar_faq_estabelecimento');
  });

  it('o bloco do prompt manda a ficha vencer só quando o evento é o fixo da semana', () => {
    assert.equal(isWeeklyOnlyProgram(weeklyProgram), true);
    const weeklyBlock = formatEventProgramPromptBlock(weeklyProgram);
    assert.match(weeklyBlock, /EVENTO FIXO DA SEMANA/);
    assert.match(weeklyBlock, /ficha desse dia da semana no TREINAMENTO DA IA vence/);

    const datedProgram = {
      ...weeklyProgram,
      events: [{ ...weeklyProgram.events[0], name: 'Festa de Fim de Ano', weekly: false }],
    };
    assert.equal(isWeeklyOnlyProgram(datedProgram), false);
    assert.match(formatEventProgramPromptBlock(datedProgram), /PROGRAMAÇÃO REAL DO DIA/);
    assert.equal(isWeeklyOnlyProgram({ events: [] }), false);
  });
});

describe('print Jeniffer: dúvidas seguidas não viram handoff', () => {
  const history = [
    user('Onde fica o Seu Justino?'),
    sol(`Oi, Jeniffer! O endereço é Rua Harmonia, 77, Vila Madalena. ${PULL}`),
    user('Pode me enviar o cardápio?'),
    sol(`Claro, Jeniffer! Você pode ver nosso cardápio aqui: https://www.agilizaiapp.com.br/cardapio/justino 😊 ${PULL}`),
    user('Como funciona eu gostaria de fazer meu aniversário'),
  ];

  it('a resposta à terceira dúvida é mantida, sem reformulação nem handoff', () => {
    const answer = `No aniversário, o aniversariante tem entrada VIP para si e um acompanhante. ${PULL}`;
    assert.equal(sameFunnelQuestion(answer, history[3].content), true);
    const result = breakRepeatedFunnelQuestion({
      nextQuestion: answer,
      messageHistory: history,
      workingState: { establishment_id: 1 },
      buildNextQuestion: () => PULL,
    });
    assert.equal(result.replyText, answer);
    assert.equal(Boolean(result.handoff), false);
    assert.equal(result.workingState.needs_human_handoff, undefined);
  });

  it('o turno inteiro responde com a ficha de aniversário', async () => {
    const result = await agentTurn(history, { establishment_id: 1 });
    assert.match(result.replyText, /aniversariante tem entrada VIP/);
    assert.doesNotMatch(result.replyText, HANDOFF_RE);
    assert.equal(Boolean(result.handoffToEvents), false);
    assert.equal(result.workingState.needs_human_handoff, undefined);
    assert.ok(
      detectFaqTopicsFromUserText(history[4].content, { establishmentId: 1 }).includes(
        'beneficios_aniversario'
      )
    );
  });

  it('pedido de dados no fim de resposta a dúvida não conta como insistência', () => {
    const afterTwoAnswers = [...history.slice(0, 4), user('hmm')];
    assert.equal(countRecentSameQuestion(afterTwoAnswers, PULL), 0);
    const result = breakRepeatedFunnelQuestion({
      nextQuestion: PULL,
      messageHistory: afterTwoAnswers,
      workingState: { establishment_id: 1 },
      buildNextQuestion: () => PULL,
    });
    assert.equal(Boolean(result.handoff), false);
    assert.match(result.replyText, /pra quando seria/);
  });

  it('insistência de verdade continua passando para a equipe', () => {
    const stuck = [
      sol('Qual seu e-mail e data de nascimento?'),
      user('hmmm'),
      sol('Pra fechar sua reserva agora, só me manda seu e-mail e sua data de nascimento completa (ex.: 15/08/1995).'),
      user('ainda não entendi'),
    ];
    const result = breakRepeatedFunnelQuestion({
      nextQuestion: 'Qual seu e-mail e data de nascimento?',
      messageHistory: stuck,
      workingState: { establishment_id: 1 },
      buildNextQuestion: () => 'Qual seu e-mail e data de nascimento?',
    });
    assert.equal(result.handoff, true);
    assert.match(result.replyText, HANDOFF_RE);
  });
});

describe('confraternização: ficha de eventos corporativos entra no contexto', () => {
  it('a palavra inteira aciona o tópico da ficha', () => {
    for (const text of [
      'Vocês fazem confraternização de empresa?',
      'como funciona para confraternizações?',
    ]) {
      assert.ok(
        detectFaqTopicsFromUserText(text, { establishmentId: 1 }).includes('eventos_corporativos'),
        `tópico não detectado em: ${text}`
      );
    }
  });
});
