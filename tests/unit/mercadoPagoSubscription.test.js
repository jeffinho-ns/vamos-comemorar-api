'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('crypto');
const {
  buildPreapprovalBody,
  verifyWebhookSignature,
  assertSandboxReady,
  MercadoPagoSubscriptionProvider,
  sandboxPayerEmail,
} = require('../../commercial/mercadoPagoSubscriptionProvider');
const { assertTransition } = require('../../commercial/journeyState');
const ManualPaymentProvider = require('../../billing/ManualPaymentProvider');

test('preapproval usa a cotação e não cria plano por combinação', () => {
  const body = buildPreapprovalBody({
    amountCents: 60000,
    currency: 'BRL',
    externalReference: 'saas:abc',
    payerEmail: 'ana@example.test',
    backUrl: 'http://127.0.0.1:3020/comercial/portal',
  });
  assert.equal(body.auto_recurring.transaction_amount, 600);
  assert.equal(body.auto_recurring.currency_id, 'BRL');
  assert.equal(body.external_reference, 'saas:abc');
  assert.equal(body.preapproval_plan_id, undefined);
  assert.equal(body.card_token_id, undefined);
  assert.equal(body.end_date, undefined);
  assert.equal(body.notification_url, undefined);
  assert.equal(body.status, 'pending');
});

test('webhook saas recusa assinatura inválida e separa sandbox de produção', () => {
  const secret = 'segredo-de-teste-saas';
  const ts = String(Math.floor(Date.now() / 1000));
  const canonical = `id:evt-1;request-id:req-1;ts:${ts};`;
  const v1 = createHmac('sha256', secret).update(canonical).digest('hex');
  assert.equal(verifyWebhookSignature({
    xSignature: `ts=${ts},v1=${v1}`,
    xRequestId: 'req-1',
    dataId: 'evt-1',
    secret,
  }).ok, true);
  assert.equal(verifyWebhookSignature({
    xSignature: `ts=${ts},v1=00`,
    xRequestId: 'req-1',
    dataId: 'evt-1',
    secret,
  }).ok, false);
  const names = [
    'MERCADO_PAGO_SAAS_LIVE',
    'MERCADO_PAGO_SAAS_ENABLED',
    'MERCADO_PAGO_SAAS_SANDBOX_ENABLED',
    'MERCADO_PAGO_SAAS_PRODUCTION_ENABLED',
    'MERCADO_PAGO_SAAS_ENVIRONMENT',
    'MERCADO_PAGO_SAAS_ACCESS_TOKEN',
    'MERCADO_PAGO_SAAS_WEBHOOK_SECRET',
  ];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    process.env.MERCADO_PAGO_SAAS_LIVE = 'on';
    delete process.env.MERCADO_PAGO_SAAS_ENABLED;
    delete process.env.MERCADO_PAGO_SAAS_SANDBOX_ENABLED;
    assert.throws(() => assertSandboxReady(), /sandbox_nao_autorizado/);
    process.env.MERCADO_PAGO_SAAS_ENABLED = 'on';
    process.env.MERCADO_PAGO_SAAS_SANDBOX_ENABLED = 'on';
    process.env.MERCADO_PAGO_SAAS_PRODUCTION_ENABLED = 'on';
    process.env.MERCADO_PAGO_SAAS_ENVIRONMENT = 'sandbox';
    assert.throws(() => assertSandboxReady(), /producao_proibida/);
    process.env.MERCADO_PAGO_SAAS_PRODUCTION_ENABLED = 'off';
    process.env.MERCADO_PAGO_SAAS_ENVIRONMENT = 'production';
    assert.throws(() => assertSandboxReady(), /producao_proibida/);
    process.env.MERCADO_PAGO_SAAS_ENVIRONMENT = 'sandbox';
    process.env.MERCADO_PAGO_SAAS_ACCESS_TOKEN = 'fixture-saas-token-not-real';
    process.env.MERCADO_PAGO_SAAS_WEBHOOK_SECRET = 'fixture-saas-secret-not-real';
    assert.equal(assertSandboxReady().environment, 'sandbox');
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

function withSandboxFixture(run) {
  const names = [
    'MERCADO_PAGO_SAAS_ENABLED',
    'MERCADO_PAGO_SAAS_SANDBOX_ENABLED',
    'MERCADO_PAGO_SAAS_PRODUCTION_ENABLED',
    'MERCADO_PAGO_SAAS_ENVIRONMENT',
    'MERCADO_PAGO_SAAS_ACCESS_TOKEN',
    'MERCADO_PAGO_SAAS_WEBHOOK_SECRET',
    'MP_ACCESS_TOKEN',
  ];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.MERCADO_PAGO_SAAS_ENABLED = 'on';
  process.env.MERCADO_PAGO_SAAS_SANDBOX_ENABLED = 'on';
  process.env.MERCADO_PAGO_SAAS_PRODUCTION_ENABLED = 'off';
  process.env.MERCADO_PAGO_SAAS_ENVIRONMENT = 'sandbox';
  process.env.MERCADO_PAGO_SAAS_ACCESS_TOKEN = 'fixture-saas-token-not-real';
  process.env.MERCADO_PAGO_SAAS_WEBHOOK_SECRET = 'fixture-saas-secret-not-real';
  delete process.env.MP_ACCESS_TOKEN;
  return Promise.resolve()
    .then(run)
    .finally(() => {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
}

test('preapproval pendente usa transporte injetado e não envia cartão', async () => {
  await withSandboxFixture(async () => {
    let body = null;
    const transport = async (_url, options) => {
      body = JSON.parse(options.body);
      return { ok: true, json: async () => ({ id: 'pre-fixture', init_point: 'https://sandbox.example.test/checkout' }) };
    };
    const created = await new MercadoPagoSubscriptionProvider(transport).createSubscription({
      externalReference: 'saas:abc',
      amountCents: 60000,
      currency: 'BRL',
      payerEmail: 'ana@example.test',
      backUrl: 'http://127.0.0.1:3020/comercial/portal',
    });
    assert.equal(body.status, 'pending');
    assert.equal(body.card_token_id, undefined);
    assert.equal(body.preapproval_plan_id, undefined);
    assert.equal(body.auto_recurring.transaction_amount, 600);
    assert.equal(body.auto_recurring.currency_id, 'BRL');
    assert.equal(created.providerSubscriptionId, 'pre-fixture');
    assert.equal(created.status, 'incomplete');
  });
});

test('consulta de assinatura autorizada não confirma o pagamento', async () => {
  await withSandboxFixture(async () => {
    const transport = async (url) => {
      if (String(url).includes('/preapproval/')) {
        return { ok: true, json: async () => ({ id: 'pre-1', status: 'authorized', external_reference: 'saas:abc' }) };
      }
      if (String(url).includes('/v1/payments/')) {
        return {
          ok: true,
          json: async () => ({ id: 'pay-1', status: 'approved', transaction_amount: 600, currency_id: 'BRL', external_reference: 'saas:abc' }),
        };
      }
      throw new Error('transporte inesperado');
    };
    const provider = new MercadoPagoSubscriptionProvider(transport);
    const subscription = await provider.consultNotification({ topic: 'subscription_preapproval', dataId: 'pre-1' });
    assert.equal(subscription.paymentConfirmed, false);
    assert.equal(subscription.subscriptionStatus, 'authorized');
    const payment = await provider.consultNotification({ topic: 'payment', dataId: 'pay-1' });
    assert.equal(payment.kind, 'payment');
    assert.equal(payment.amountCents, 60000);
    assert.equal(payment.paymentStatus, 'approved');
  });
});

test('cobrança manual continua aguardando registro do operador', async () => {
  const charge = await new ManualPaymentProvider().createCharge({ invoiceId: 7 });
  assert.equal(charge.status, 'awaiting_manual');
  assert.equal(charge.externalId, null);
  assert.equal(charge.invoiceId, 7);
});

test('busca por referência não escolhe o primeiro resultado', async () => {
  await withSandboxFixture(async () => {
    const transport = async (url, options) => {
      assert.ok(options.signal);
      if (String(url).includes('/preapproval/search')) {
        return {
          ok: true,
          json: async () => ({
            results: [
              { id: 'outro', external_reference: 'saas:outro' },
              { id: 'certo', external_reference: 'saas:abc' },
            ],
          }),
        };
      }
      throw new Error('transporte inesperado');
    };
    const provider = new MercadoPagoSubscriptionProvider(transport);
    assert.equal(await provider.searchByExternalReference('saas:abc'), 'certo');
    const ambiguous = async () => ({
      ok: true,
      json: async () => ({
        results: [
          { id: 'a', external_reference: 'saas:abc' },
          { id: 'b', external_reference: 'saas:abc' },
        ],
      }),
    });
    await assert.rejects(
      () => new MercadoPagoSubscriptionProvider(ambiguous).searchByExternalReference('saas:abc'),
      /referencia_ambigua/,
    );
  });
});

test('a volta do checkout só aceita o pagamento aprovado com a mesma referência', async () => {
  await withSandboxFixture(async () => {
    const transport = async (url) => {
      if (String(url).includes('/v1/payments/search')) {
        return {
          ok: true,
          json: async () => ({
            results: [
              { id: 'outro', status: 'approved', external_reference: 'saas:outro' },
              { id: 'pendente', status: 'pending', external_reference: 'saas:abc' },
              { id: 'pago', status: 'approved', external_reference: 'saas:abc' },
            ],
          }),
        };
      }
      throw new Error('transporte inesperado');
    };
    const provider = new MercadoPagoSubscriptionProvider(transport);
    assert.equal((await provider.findApprovedPayment('saas:abc')).id, 'pago');
    assert.equal(await provider.findApprovedPayment('saas:ausente'), null);
  });
});

test('pagamento sem moeda ou sem referência não é associado por valor', async () => {
  await withSandboxFixture(async () => {
    const transport = async (url) => {
      if (String(url).includes('/v1/payments/sem-moeda')) {
        return { ok: true, json: async () => ({ id: 'sem-moeda', status: 'approved', transaction_amount: 600, external_reference: 'saas:abc' }) };
      }
      if (String(url).includes('/v1/payments/sem-ref')) {
        return {
          ok: true,
          json: async () => ({
            id: 'sem-ref',
            status: 'approved',
            transaction_amount: 600,
            currency_id: 'BRL',
            metadata: { preapproval_id: 'pre-abc' },
          }),
        };
      }
      if (String(url).includes('/preapproval/pre-abc')) {
        return { ok: true, json: async () => ({ id: 'pre-abc', external_reference: 'saas:abc' }) };
      }
      throw new Error('transporte inesperado');
    };
    const provider = new MercadoPagoSubscriptionProvider(transport);
    const missingCurrency = await provider.consultNotification({ topic: 'payment', dataId: 'sem-moeda' });
    assert.equal(missingCurrency.currency, null);
    const linked = await provider.consultNotification({ topic: 'payment', dataId: 'sem-ref' });
    assert.equal(linked.externalReference, 'saas:abc');
    assert.equal(linked.providerSubscriptionId, 'pre-abc');
  });
});

test('sandbox usa o comprador de teste sem gravar o e-mail no código', () => {
  const previous = process.env.MERCADO_PAGO_SAAS_BUYER_TEST_USER;
  process.env.MERCADO_PAGO_SAAS_BUYER_TEST_USER = 'TESTUSER123';
  try {
    assert.equal(sandboxPayerEmail('cliente@example.test'), 'test_user_123@testuser.com');
    assert.equal(sandboxPayerEmail('alguem@testuser.com'), 'alguem@testuser.com');
  } finally {
    if (previous === undefined) delete process.env.MERCADO_PAGO_SAAS_BUYER_TEST_USER;
    else process.env.MERCADO_PAGO_SAAS_BUYER_TEST_USER = previous;
  }
});

test('somente pagamento confirmado alcança aguardando provisionamento', () => {
  assert.equal(assertTransition('awaiting_checkout', 'awaiting_provisioning'), 'awaiting_provisioning');
  assert.throws(() => assertTransition('quote_ready', 'awaiting_provisioning'), /transicao_invalida/);
});
