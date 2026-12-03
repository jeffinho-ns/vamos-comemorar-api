const test = require('node:test');
const assert = require('node:assert/strict');
const { detectFaqTopicsFromUserText } = require('../../services/agent/faqTopicCanonical');

test('datas vencidas da Pracinha não acham mais ficha própria', () => {
  const eventDay = detectFaqTopicsFromUserText('como fica a entrada no dia 27/11?', { establishmentId: 8 });
  assert.equal(eventDay.includes('programacao_27_11'), false);
  const old = detectFaqTopicsFromUserText('como fica no dia 19/11?', { establishmentId: 8 });
  assert.equal(old.includes('programacao_19_11'), false);
});

test('promoção, contato e documento acham a ficha da Pracinha', () => {
  const topics = (text) => detectFaqTopicsFromUserText(text, { establishmentId: 8 });
  assert.ok(topics('tem promoção na quarta?').includes('promocoes'));
  assert.ok(topics('ainda tem open chopp na quinta?').includes('promocoes'));
  assert.ok(topics('qual o instagram de vocês?').includes('contatos'));
  assert.ok(topics('precisa levar documento?').includes('documento_entrada'));
});

test('Apê, rolha, parceria e reserva de mesa acham o tópico da Pracinha', () => {
  assert.ok(detectFaqTopicsFromUserText('quero reservar o apê', { establishmentId: 8 }).includes('reserva_ape'));
  assert.ok(detectFaqTopicsFromUserText('qual a taxa de rolha?', { establishmentId: 8 }).includes('taxa_rolha'));
  assert.ok(detectFaqTopicsFromUserText('quero propor parceria', { establishmentId: 8 }).includes('parcerias'));
  assert.ok(
    detectFaqTopicsFromUserText('como funciona a reserva?', { establishmentId: 8 }).includes('como_funciona_reserva')
  );
});
