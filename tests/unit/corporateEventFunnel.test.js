const test = require('node:test');
const assert = require('node:assert/strict');
const {
  looksLikeCorporateEvent,
  parseCorporateEventPatch,
  parseCorporatePackageFields,
  shouldAskCorporateMode,
  shouldCreateNormalReservationForEvent,
  buildCorporateEventQuestion,
} = require('../../services/agent/corporateEventFunnel');

test('reconhece evento da empresa e pacote fechado', () => {
  assert.equal(looksLikeCorporateEvent('Evento empresa. Você tem pacotes fechados?'), true);
  assert.equal(looksLikeCorporateEvent('Happy hour empresa'), true);
  assert.equal(looksLikeCorporateEvent('Evento'), true);
  assert.equal(looksLikeCorporateEvent('quero mesa para aniversário'), false);
});

test('pacote fechado não cria reserva comum', () => {
  const patch = parseCorporateEventPatch('Você tem pacotes fechados?', {}, []);
  assert.equal(patch.event_mode, 'pacote_fechado');
  assert.equal(shouldCreateNormalReservationForEvent(patch), false);
  assert.equal(shouldAskCorporateMode({ event_type: 'corporativo' }), true);
  assert.equal(
    shouldAskCorporateMode({ event_type: 'corporativo', event_mode: 'pacote_fechado' }),
    false
  );
});

test('reserva simples de mesa segue o funil normal', () => {
  const patch = parseCorporateEventPatch('comandas individuais', { event_type: 'corporativo' }, []);
  assert.equal(patch.event_mode, 'mesa');
  assert.equal(shouldCreateNormalReservationForEvent({ ...patch, event_type: 'corporativo' }), true);
});

test('pergunta de modo não usa formulário', () => {
  const question = buildCorporateEventQuestion({ event_type: 'corporativo' });
  assert.match(question, /pacote fechado/i);
  assert.doesNotMatch(question, /^\s*[-*]/m);
  assert.doesNotMatch(question, /Nome:\nEmpresa:/);
});

test('confraternização é reconhecida em qualquer forma da palavra', () => {
  assert.equal(looksLikeCorporateEvent('Confraternização do trabalho'), true);
  assert.equal(looksLikeCorporateEvent('vocês fazem confraternizações de fim de ano?'), true);
  assert.equal(looksLikeCorporateEvent('queremos confraternizar com a equipe'), true);
  assert.equal(looksLikeCorporateEvent('confraternizacao da firma dia 18/12'), true);
  assert.equal(looksLikeCorporateEvent('quero mesa para 10 pessoas na sexta'), false);
});

test('confraternização pergunta pacote fechado ou mesa usando a palavra do cliente', () => {
  const patch = parseCorporateEventPatch('Confraternização da família', {}, []);
  assert.equal(patch.event_type, 'corporativo');
  assert.equal(patch.is_birthday, false);
  assert.equal(shouldAskCorporateMode(patch), true);

  const question = buildCorporateEventQuestion(patch);
  assert.match(question, /^Entendi, é uma confraternização\./);
  assert.doesNotMatch(question, /evento da empresa/);
  assert.match(question, /pacote fechado/);
  assert.match(question, /comandas individuais/);
  assert.equal((question.match(/\?/g) || []).length, 1);
});

test('evento da empresa mantém a pergunta de sempre', () => {
  const patch = parseCorporateEventPatch('É um evento corporativo', {}, []);
  assert.match(buildCorporateEventQuestion(patch), /^Entendi, é um evento da empresa\./);
});

const MODE_QUESTION = buildCorporateEventQuestion({ event_type: 'corporativo' });
const afterModeQuestion = (text) =>
  parseCorporateEventPatch(text, { event_type: 'corporativo', is_corporate_event: true }, [
    { role: 'assistant', content: MODE_QUESTION },
    { role: 'user', content: text },
  ]);

test('resposta curta escolhendo a mesa é entendida', () => {
  for (const text of [
    'mesa',
    'mesa mesmo',
    'Reserva de mesa',
    'sim, mesa',
    'só as comandas',
    'comanda individual',
    'a segunda opção',
    'a segunda',
  ]) {
    assert.equal(afterModeQuestion(text).event_mode, 'mesa', `não entendeu: ${text}`);
  }
});

test('resposta curta escolhendo o pacote é entendida', () => {
  for (const text of ['pacote', 'Pacote fechado', 'fechado', 'a primeira opção', 'o primeiro']) {
    assert.equal(afterModeQuestion(text).event_mode, 'pacote_fechado', `não entendeu: ${text}`);
  }
});

test('pergunta sobre as opções não escolhe nenhuma', () => {
  assert.equal(afterModeQuestion('qual a diferença do pacote pra mesa?').event_mode, undefined);
  assert.equal(afterModeQuestion('a mesa tem consumação mínima?').event_mode, undefined);
});

test('escolher "pacote fechado" não vira a expectativa do evento', () => {
  const state = { event_type: 'corporativo', is_corporate_event: true, event_mode: 'pacote_fechado' };
  const history = [{ role: 'assistant', content: MODE_QUESTION }];
  assert.equal(parseCorporatePackageFields('Pacote fechado', state, history).event_expectations, undefined);
  assert.equal(
    parseCorporatePackageFields('Queremos pacote fechado com open bar e petiscos', state, history)
      .event_expectations,
    'Queremos pacote fechado com open bar e petiscos'
  );
});

test('linha só com o nome da empresa não vira a expectativa do evento', () => {
  const state = { event_type: 'corporativo', is_corporate_event: true, event_mode: 'pacote_fechado' };
  const history = [{ role: 'assistant', content: buildCorporateEventQuestion(state) }];
  const patch = parseCorporatePackageFields('Empresa Acme Ltda', state, history);
  assert.equal(patch.company_name, 'Acme Ltda');
  assert.equal(patch.event_expectations, undefined);
});

test('"WhatsApp" escrito por inteiro vale como preferência de retorno', () => {
  const state = { event_type: 'corporativo', is_corporate_event: true, event_mode: 'pacote_fechado' };
  assert.equal(parseCorporatePackageFields('Pode ser por WhatsApp', state, []).contact_preference, 'whatsapp');
  assert.equal(parseCorporatePackageFields('prefiro ligação', state, []).contact_preference, 'ligacao');
  assert.equal(parseCorporatePackageFields('por e-mail', state, []).contact_preference, 'email');
});
