const test = require('node:test');
const assert = require('node:assert/strict');
const {
  analyzeFaqAnswer,
  customerFacingFaqText,
  fallbackInstructionReply,
} = require('../../services/agent/faqAnswerRole');

const CANCELAMENTO =
  'Se pedirem cancelamento, primeiro pergunte o motivo com calma e confirme se quer mesmo cancelar. Quando couber, ofereça remarcar e lembre um benefício da casa. O link de cancelamento só sai depois que o cliente confirmar que quer cancelar de vez.';

test('cancelamento é orientação e não vira fala copiada', () => {
  const analyzed = analyzeFaqAnswer(CANCELAMENTO);
  assert.equal(analyzed.execute, true);
  assert.equal(customerFacingFaqText(CANCELAMENTO), '');

  const reply = fallbackInstructionReply(
    CANCELAMENTO,
    'Oi, pode me explicar sobre Cancelamento de reserva?'
  );
  assert.match(reply, /motivo/i);
  assert.doesNotMatch(reply, /se pedirem cancelamento/i);
  assert.doesNotMatch(reply, /link de cancelamento só sai/i);
});

test('depois do motivo, a orientação pede confirmação antes do link', () => {
  const reply = fallbackInstructionReply(
    CANCELAMENTO,
    'Vou viajar e não consigo ir',
    [{ role: 'user', content: 'Oi, pode me explicar sobre Cancelamento de reserva?' }]
  );
  assert.match(reply, /remarcar|mesmo cancelar/i);
  assert.doesNotMatch(reply, /se pedirem/i);
  assert.doesNotMatch(reply, /chamar uma pessoa/i);
});

test('depois de confirmar o cancelamento, avisa que vai chamar alguém para o procedimento', () => {
  const history = [
    { role: 'user', content: 'Oi, pode me explicar sobre Cancelamento de reserva?' },
    {
      role: 'assistant',
      content: 'Claro. Me conta o motivo, com calma? Quero entender o que aconteceu antes de seguir.',
    },
    { role: 'user', content: 'Não vou conseguir estar na cidade no dia' },
    {
      role: 'assistant',
      content: 'Entendi. Você quer mesmo cancelar, ou prefere que eu veja outro dia pra remarcar?',
    },
  ];

  for (const message of ['quero cancelar', 'Cancelar', 'sim']) {
    const reply = fallbackInstructionReply(CANCELAMENTO, message, history);
    assert.match(reply, /chamar uma pessoa/i);
    assert.match(reply, /procedimento/i);
    assert.doesNotMatch(reply, /quer mesmo cancelar/i);
  }
});

test('endereço continua resposta pronta', () => {
  const answer =
    'O endereço é Rua Harmonia, 77, Vila Madalena. Os metrôs mais próximos são Fradique Coutinho, na Linha 4-Amarela, e Vila Madalena, na Linha 2-Verde.';
  const analyzed = analyzeFaqAnswer(answer);
  assert.equal(analyzed.mode, 'reply');
  assert.equal(analyzed.execute, false);
  assert.equal(customerFacingFaqText(answer), answer);
});

test('fato com "cite só" perde a orientação e fica com o conteúdo', () => {
  const answer =
    'Às terças a casa funciona das 18h à 1h, sem entrada. Cite só o que o cliente perguntou. Valores podem mudar.';
  const spoken = customerFacingFaqText(answer);
  assert.match(spoken, /18h/);
  assert.match(spoken, /Valores podem mudar/);
  assert.doesNotMatch(spoken, /cite só/i);
});

test('apresentação com prefixo REGRA vira pergunta, não o texto da regra', () => {
  const answer =
    'REGRA: após se apresentar sempre perguntar se o cliente já conhece o Reserva Rooftop, e quais informações ele gostaria de saber.';
  assert.equal(analyzeFaqAnswer(answer).execute, true);
  const reply = fallbackInstructionReply(answer, 'Oi, pode me explicar sobre apresentacao?');
  assert.match(reply, /já conhece/i);
  assert.doesNotMatch(reply, /sempre perguntar/i);
});

test('regra "já conhece" não interrompe reserva em andamento', () => {
  const answer =
    'REGRA: após se apresentar sempre perguntar se o cliente já conhece o Seu Justino.';
  const history = [
    { role: 'user', content: 'Quero reservar para sexta' },
    { role: 'assistant', content: 'Perfeito. Que horas e para quantas pessoas?' },
  ];
  const reply = fallbackInstructionReply(answer, 'Como funciona a casa?', history);
  assert.doesNotMatch(reply, /já conhece/i);
  assert.match(reply, /quer saber|oriento/i);
});

test('ficha multi-dia com nota interna ("se perguntarem") é classificada como reference, nunca resposta pronta', () => {
  const { SEU_JUSTINO_FAQS } = require('../../services/agent/seuJustinoFaqCatalog');
  const { fallbackReferenceReply, detectConversationWeekday } = require('../../services/agent/faqAnswerRole');
  const valores = SEU_JUSTINO_FAQS.find((f) => f.topic === 'valores_entrada').answer;

  const analyzed = analyzeFaqAnswer(valores);
  assert.equal(analyzed.role, 'reference');
  assert.equal(analyzed.canSendDirectly, false);
  assert.equal(analyzed.needsAi, true);
  assert.equal(analyzed.isMultiDay, true);

  // Nota interna no meio da frase, como numa ficha escrita pela equipe no painel.
  const withInternalNote = analyzeFaqAnswer(
    'A entrada depende do dia. Quinta não cobra entrada e tem couvert artístico de R$ 25. Domingo não cobra entrada; o couvert artístico, se perguntarem, é R$ 30.'
  );
  assert.equal(withInternalNote.role, 'reference');
  assert.equal(withInternalNote.hasInlineCoaching, true);
  assert.doesNotMatch(withInternalNote.speech, /se perguntarem/i);

  const day = detectConversationWeekday({
    userText: 'Qual o valor de entrada?',
    history: [
      { role: 'user', content: 'Qual banda tem de sábado?' },
      { role: 'assistant', content: 'Aos sábados tem pagode.' },
      { role: 'user', content: 'Tem comandas individuais?' },
      { role: 'assistant', content: 'Sim, aos sábados trabalhamos com comandas individuais.' },
    ],
    workingState: { establishment_id: 1, reservation_date: '2026-12-05', reservation_time: '20:00', quantidade_convidados: 6 },
  });
  assert.equal(day, 'sabado');

  const filtered = fallbackReferenceReply(valores, { focusWeekday: day });
  assert.match(filtered, /Sábado tem couvert artístico de R\$ 25 até as 15h/i);
  assert.doesNotMatch(filtered, /Terça e quarta|Quinta|Sexta|Domingo|se perguntarem/i);
});

test('print real Seu Justino: "Qual o valor de entrada?" em reserva de sábado responde só sábado e retoma a área', async () => {
  const { SEU_JUSTINO_FAQS } = require('../../services/agent/seuJustinoFaqCatalog');
  const { invalidateFaqCache } = require('../../services/agent/faqPrefetchService');
  const { tryFaqFirstReply } = require('../../services/agent/agentService');
  invalidateFaqCache();

  const rows = SEU_JUSTINO_FAQS.map((faq) => ({
    topic: faq.topic,
    answer: faq.answer,
    category: faq.category,
    updated_at: new Date('2026-11-20T12:00:00Z'),
  }));
  const pool = {
    async query(sql, params = []) {
      const text = String(sql);
      if (/AND topic = \$2/.test(text)) {
        return { rows: rows.filter((row) => row.topic === params[1]) };
      }
      if (text.includes('ORDER BY updated_at DESC NULLS LAST, topic ASC')) return { rows };
      return { rows: [] };
    },
  };

  const result = await tryFaqFirstReply({
    pool,
    messageHistory: [
      { role: 'user', content: 'Qual banda tem de sábado?' },
      { role: 'assistant', content: 'Aos sábados temos pagode.' },
      { role: 'user', content: 'Tem comandas individuais?' },
      { role: 'assistant', content: 'Sim, aos sábados trabalhamos com comandas individuais. Você prefere a área coberta ou descoberta?' },
      { role: 'user', content: 'Qual o valor de entrada?' },
    ],
    context: { lockedEstablishmentId: 1, lockedEstablishmentName: 'Seu Justino' },
    memory: {
      workingState: {
        establishment_id: 1,
        reservation_date: '2026-12-05',
        reservation_time: '20:00',
        quantidade_convidados: 8,
      },
    },
  });

  assert.equal(result.faqDirect, false);
  assert.equal(result.faqReference, true);
  assert.match(result.replyText, /Sábado/i);
  assert.match(result.replyText, /R\$ 30|R\$ 160/);
  assert.doesNotMatch(result.replyText, /Terça e quarta|Quinta|Sexta|Domingo|se perguntarem/i);
  assert.match(result.replyText, /área coberta ou a área descoberta/i);
});

test('applyOutputLimit usa max_completion_tokens para gpt-6.1-sol e gpt-5.5', () => {
  const { applyOutputLimit } = require('../../services/agent/openAiConfig');
  const sol = applyOutputLimit({ model: 'gpt-6.1-sol', messages: [] }, 'conversational');
  const g5 = applyOutputLimit({ model: 'gpt-5.5', messages: [] }, 'conversational');
  const g4 = applyOutputLimit({ model: 'gpt-4o-mini', messages: [] }, 'conversational');

  assert.equal(typeof sol.max_completion_tokens, 'number');
  assert.equal(sol.max_tokens, undefined);
  assert.equal(typeof g5.max_completion_tokens, 'number');
  assert.equal(g5.max_tokens, undefined);
  assert.equal(typeof g4.max_tokens, 'number');
  assert.equal(g4.max_completion_tokens, undefined);
});
