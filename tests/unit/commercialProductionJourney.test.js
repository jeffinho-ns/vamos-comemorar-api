'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const DRAFT_HEADERS = ['x-draft-id', 'x-draft-secret', 'idempotency-key'];

function withEnv(overrides, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  let result;
  try {
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (result && typeof result.then === 'function') return result.finally(restore);
  restore();
  return result;
}

test('CORS libera os cabeçalhos do rascunho comercial em todos os ambientes', () => {
  for (const file of ['production', 'environment', 'development']) {
    const config = require(`../../config/${file}`);
    const allowed = config.server.cors.allowedHeaders.map((header) => header.toLowerCase());
    for (const header of DRAFT_HEADERS) {
      assert.ok(allowed.includes(header), `${file}.js deve permitir ${header}`);
    }
    for (const header of ['content-type', 'authorization']) {
      assert.ok(allowed.includes(header), `${file}.js deve manter ${header}`);
    }
  }
});

test('e-mail comercial: mensagem de verificação leva o código e não promete ativação', () => {
  const { buildCommercialMail } = require('../../services/commercialMailDelivery');
  const mail = buildCommercialMail({ to: 'dono@casa.com.br', purpose: 'verify', token: 'tok-ABC_123' });
  assert.deepEqual(mail.to, ['dono@casa.com.br']);
  assert.match(mail.subject, /Agilizaiapp/);
  assert.ok(mail.html.includes('tok-ABC_123'));
  assert.ok(mail.text.includes('tok-ABC_123'));
  const reset = buildCommercialMail({ to: 'dono@casa.com.br', purpose: 'reset', token: 'tok-reset' });
  assert.ok(reset.html.includes('tok-reset'));
  assert.notEqual(reset.subject, mail.subject);
});

test('e-mail comercial: escapa o token no HTML', () => {
  const { buildCommercialMail } = require('../../services/commercialMailDelivery');
  const mail = buildCommercialMail({ to: 'a@b.co', purpose: 'verify', token: '<script>x</script>' });
  assert.equal(mail.html.includes('<script>'), false);
});

test('e-mail comercial: entrega pelo cliente configurado fora da demonstração', async () => {
  const { deliverCommercialMail } = require('../../services/commercialMailDelivery');
  const sent = [];
  const client = { emails: { send: async (payload) => { sent.push(payload); return { data: { id: 'm1' }, error: null }; } } };
  const result = await withEnv({ SAAS_COMMERCIAL_DEMO_ENABLED: undefined }, () => (
    deliverCommercialMail({ to: 'dono@casa.com.br', purpose: 'verify', token: 'tok-1' }, { client })
  ));
  assert.equal(result.delivered, true);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ['dono@casa.com.br']);
  assert.match(sent[0].from, /@/);
});

test('e-mail comercial: demonstração não envia e-mail real', async () => {
  const { deliverCommercialMail } = require('../../services/commercialMailDelivery');
  const sent = [];
  const client = { emails: { send: async (payload) => { sent.push(payload); return { data: {}, error: null }; } } };
  const result = await withEnv({ SAAS_COMMERCIAL_DEMO_ENABLED: 'on' }, () => (
    deliverCommercialMail({ to: 'dono@casa.com.br', purpose: 'verify', token: 'tok-1' }, { client })
  ));
  assert.equal(result.delivered, false);
  assert.equal(result.reason, 'demonstracao');
  assert.equal(sent.length, 0);
});

test('e-mail comercial: sem provedor ou com falha, não lança e informa o motivo', async () => {
  const { deliverCommercialMail } = require('../../services/commercialMailDelivery');
  const missing = await withEnv({ SAAS_COMMERCIAL_DEMO_ENABLED: undefined, RESEND_API_KEY: undefined }, () => (
    deliverCommercialMail({ to: 'dono@casa.com.br', purpose: 'verify', token: 'tok-1' })
  ));
  assert.equal(missing.delivered, false);
  assert.equal(missing.reason, 'provedor_ausente');

  const failing = { emails: { send: async () => ({ data: null, error: { message: 'domain not verified' } }) } };
  const refused = await withEnv({ SAAS_COMMERCIAL_DEMO_ENABLED: undefined }, () => (
    deliverCommercialMail({ to: 'dono@casa.com.br', purpose: 'verify', token: 'tok-1' }, { client: failing })
  ));
  assert.equal(refused.delivered, false);
  assert.equal(refused.reason, 'provedor_recusou');

  const throwing = { emails: { send: async () => { throw new Error('network'); } } };
  const crashed = await withEnv({ SAAS_COMMERCIAL_DEMO_ENABLED: undefined }, () => (
    deliverCommercialMail({ to: 'dono@casa.com.br', purpose: 'verify', token: 'tok-1' }, { client: throwing })
  ));
  assert.equal(crashed.delivered, false);
  assert.equal(crashed.reason, 'falha_envio');
});

test('checkout Mercado Pago em produção autorizada não é barrado pela trava de sandbox', async () => {
  const { openCheckout } = require('../../commercial/billingCore');
  const pool = { connect: async () => { throw new Error('chegou_ao_banco'); } };
  await withEnv({
    MERCADO_PAGO_SAAS_ENABLED: 'on',
    MERCADO_PAGO_SAAS_PRODUCTION_ENABLED: 'on',
    MERCADO_PAGO_SAAS_LIVE: 'on',
    MERCADO_PAGO_SAAS_SANDBOX_ENABLED: undefined,
    MERCADO_PAGO_SAAS_ENVIRONMENT: 'production',
    MERCADO_PAGO_SAAS_ACCESS_TOKEN: 'APP_USR-unit-test-token',
    MERCADO_PAGO_SAAS_WEBHOOK_SECRET: 'unit-test-secret',
    MP_ACCESS_TOKEN: undefined,
  }, () => assert.rejects(
    openCheckout(pool, { draft: { id: 1, account_id: 7 }, accountId: 7, providerName: 'mercadopago' }),
    /chegou_ao_banco/,
  ));
});

test('checkout Mercado Pago em produção sem autorização explícita continua proibido', async () => {
  const { openCheckout } = require('../../commercial/billingCore');
  const pool = { connect: async () => { throw new Error('chegou_ao_banco'); } };
  await withEnv({
    MERCADO_PAGO_SAAS_ENABLED: 'on',
    MERCADO_PAGO_SAAS_PRODUCTION_ENABLED: 'on',
    MERCADO_PAGO_SAAS_LIVE: undefined,
    MERCADO_PAGO_SAAS_SANDBOX_ENABLED: undefined,
    MERCADO_PAGO_SAAS_ENVIRONMENT: 'production',
    MERCADO_PAGO_SAAS_ACCESS_TOKEN: 'APP_USR-unit-test-token',
    MERCADO_PAGO_SAAS_WEBHOOK_SECRET: 'unit-test-secret',
    MP_ACCESS_TOKEN: undefined,
  }, () => assert.rejects(
    openCheckout(pool, { draft: { id: 1, account_id: 7 }, accountId: 7, providerName: 'mercadopago' }),
    /producao_proibida/,
  ));
});

test('núcleo comercial entrega o e-mail pelo transporte injetado e guarda no simulador', async () => {
  const { setMailTransport, dispatchMail, readOutbox } = require('../../commercial/commercialMail');
  const seen = [];
  try {
    setMailTransport(async (message) => { seen.push(message); return { delivered: true }; });
    const result = await dispatchMail({ to: 'injetado@casa.com.br', purpose: 'verify', token: 'tok-inj' });
    assert.equal(result.delivered, true);
    assert.equal(seen.length, 1);
    assert.equal(readOutbox('injetado@casa.com.br').length, 1);

    setMailTransport(null);
    const none = await dispatchMail({ to: 'injetado@casa.com.br', purpose: 'verify', token: 'tok-inj-2' });
    assert.deepEqual(none, { delivered: false, reason: 'sem_transporte' });
  } finally {
    setMailTransport(null);
  }
});
