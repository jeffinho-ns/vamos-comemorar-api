'use strict';

/**
 * Fichas do Seu Justino e da Pracinha conforme os documentos das casas de
 * dezembro/2026: sem promoções no mês, entradas, horários e atrações atuais.
 */
delete process.env.OPENAI_API_KEY;

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { SEU_JUSTINO_FAQS } = require('../../services/agent/seuJustinoFaqCatalog');
const { PRACINHA_FAQS, LEGACY_TOPICS_TO_RETIRE } = require('../../services/agent/pracinhaFaqCatalog');
const { detectFaqTopicsFromUserText } = require('../../services/agent/faqTopicCanonical');
const { analyzeFaqAnswer } = require('../../services/agent/faqAnswerRole');
const { invalidateFaqCache } = require('../../services/agent/faqPrefetchService');
const { user, agentTurn } = require('../helpers/justinoTurnHarness');

const HOUSES = [
  ['Seu Justino', 1, SEU_JUSTINO_FAQS],
  ['Pracinha', 8, PRACINHA_FAQS],
];
const answerOf = (faqs, topic) => {
  const faq = faqs.find((item) => item.topic === topic);
  assert.ok(faq, `ficha ausente: ${topic}`);
  return faq.answer;
};
// Preços e nomes das promoções pausadas em dezembro (chopp, open chopp, open de bolinhos).
const PAUSED_PROMOTION_RE = /7,45|8,45|62,90|109,90|open chopp|open de bolinhos|50% do preço|em dobro|balde de Heineken Ultimate em promo/i;

beforeEach(() => {
  invalidateFaqCache();
});

describe('dezembro sem promoções', () => {
  for (const [house, establishmentId, faqs] of HOUSES) {
    it(`${house}: nenhuma ficha cita promoção pausada`, () => {
      for (const faq of faqs) {
        assert.doesNotMatch(faq.answer, PAUSED_PROMOTION_RE, `${house}: promoção em ${faq.topic}`);
      }
    });

    it(`${house}: a ficha de promoções responde direto que em dezembro não há`, () => {
      const answer = answerOf(faqs, 'promocoes');
      assert.match(answer, /^Em dezembro a casa não tem promoções\./);
      assert.equal(analyzeFaqAnswer(answer).canSendDirectly, true);
    });

    it(`${house}: pergunta sobre promoção acha a ficha`, () => {
      for (const text of ['Tem promoção?', 'ainda tem open chopp na quarta?', 'tem desconto no chopp?']) {
        assert.ok(
          detectFaqTopicsFromUserText(text, { establishmentId }).includes('promocoes'),
          `${house}: sem tópico para "${text}"`
        );
      }
    });
  }

  it('Seu Justino: a feijoada de domingo continua', () => {
    assert.match(answerOf(SEU_JUSTINO_FAQS, 'promocoes'), /feijoada dos domingos continua/);
    assert.match(answerOf(SEU_JUSTINO_FAQS, 'informacoes_domingo'), /buffet de feijoada custa R\$ 89,90 e vai até as 17h/);
  });

  it('Seu Justino: "Tem promoção?" recebe a resposta de dezembro', async () => {
    const result = await agentTurn([user('Tem promoção?')], { establishment_id: 1 });
    assert.match(result.replyText, /^Em dezembro a casa não tem promoções\./);
  });

  it('Pracinha: fichas vencidas saem do catálogo e são desativadas no banco', () => {
    for (const topic of ['programacao_27_11', 'promocoes_chopp']) {
      assert.equal(PRACINHA_FAQS.some((faq) => faq.topic === topic), false, `${topic} ainda no catálogo`);
      assert.ok(LEGACY_TOPICS_TO_RETIRE.includes(topic), `${topic} não será desativado`);
    }
  });
});

describe('informações dos documentos das casas', () => {
  const FACTS = [
    ['Seu Justino', SEU_JUSTINO_FAQS, 'dias_horarios_funcionamento', /não abre às segundas/],
    ['Seu Justino', SEU_JUSTINO_FAQS, 'dias_horarios_funcionamento', /Domingo funciona das 12h às 21h/],
    ['Seu Justino', SEU_JUSTINO_FAQS, 'informacoes_terca', /Em dezembro a atração é voz e violão com brasilidades/],
    ['Seu Justino', SEU_JUSTINO_FAQS, 'informacoes_quarta', /em dezembro a atração é pagode/],
    ['Seu Justino', SEU_JUSTINO_FAQS, 'informacoes_quinta', /couvert artístico é de R\$ 15 e é opcional/],
    ['Seu Justino', SEU_JUSTINO_FAQS, 'informacoes_sexta', /Até as 21h a entrada é o couvert artístico de R\$ 25/],
    ['Seu Justino', SEU_JUSTINO_FAQS, 'informacoes_sexta', /R\$ 30 de entrada ou R\$ 160 em consumação, valor sujeito a alteração sem aviso prévio/],
    ['Seu Justino', SEU_JUSTINO_FAQS, 'informacoes_sexta', /pagode ao vivo das 22h às 2h/],
    ['Seu Justino', SEU_JUSTINO_FAQS, 'informacoes_sabado', /Até as 15h a entrada é o couvert artístico de R\$ 25/],
    ['Seu Justino', SEU_JUSTINO_FAQS, 'informacoes_sabado', /mesa com 8 assentos e dois bistrôs de suporte/],
    ['Seu Justino', SEU_JUSTINO_FAQS, 'informacoes_domingo', /couvert artístico é de R\$ 20/],
    ['Seu Justino', SEU_JUSTINO_FAQS, 'como_funciona_reserva', /De terça a sexta as reservas são para chegada até as 21h/],
    ['Seu Justino', SEU_JUSTINO_FAQS, 'menores_criancas', /não paga entrada e não abre comanda/],
    ['Seu Justino', SEU_JUSTINO_FAQS, 'contatos', /@seujustino.*reservas@seujustino\.com\.br/],
    ['Seu Justino', SEU_JUSTINO_FAQS, 'beneficios_programas', /Duo Gourmet/],
    ['Pracinha', PRACINHA_FAQS, 'dias_horarios_funcionamento', /não abre às segundas e terças/],
    ['Pracinha', PRACINHA_FAQS, 'dias_horarios_funcionamento', /Apê abre a partir das 23h/],
    ['Pracinha', PRACINHA_FAQS, 'informacoes_quarta', /Em dezembro a atração é DJ\./],
    ['Pracinha', PRACINHA_FAQS, 'informacoes_quinta', /Em dezembro a atração é DJ Brasilidades/],
    ['Pracinha', PRACINHA_FAQS, 'informacoes_sexta', /VIP até as 20h; das 20h às 21h, R\$ 20 ou R\$ 120 de consumação/],
    ['Pracinha', PRACINHA_FAQS, 'informacoes_sexta', /da 0h ao fim da noite, R\$ 35 ou R\$ 180/],
    ['Pracinha', PRACINHA_FAQS, 'informacoes_sabado', /sertanejo das 19h às 23h e DJ Funk das 23h às 3h30/],
    ['Pracinha', PRACINHA_FAQS, 'informacoes_sabado', /das 16h às 18h, R\$ 15 ou R\$ 100 de consumação/],
    ['Pracinha', PRACINHA_FAQS, 'informacoes_sabado', /mesa com 10 assentos e dois bistrôs de suporte/],
    ['Pracinha', PRACINHA_FAQS, 'informacoes_domingo', /couvert artístico é de R\$ 15/],
    ['Pracinha', PRACINHA_FAQS, 'documento_entrada', /Foto ou print do documento não são aceitos/],
    ['Pracinha', PRACINHA_FAQS, 'formas_pagamento', /Sodexo e Alelo/],
    ['Pracinha', PRACINHA_FAQS, 'contatos', /2305-0938.*@pracinhadoseujustino/],
  ];

  for (const [house, faqs, topic, expected] of FACTS) {
    it(`${house} · ${topic}: ${expected.source.slice(0, 60)}`, () => {
      assert.match(answerOf(faqs, topic), expected);
    });
  }

  it('fichas dos dias não trazem mais os valores antigos', () => {
    assert.doesNotMatch(answerOf(SEU_JUSTINO_FAQS, 'informacoes_sexta'), /VIP das 18h às 21h/);
    assert.doesNotMatch(answerOf(SEU_JUSTINO_FAQS, 'valores_entrada'), /grátis das 14h às 15h|se perguntarem/);
    assert.doesNotMatch(answerOf(PRACINHA_FAQS, 'informacoes_sabado'), /Gustavo Balta|R\$ 15 seco/);
  });
});
