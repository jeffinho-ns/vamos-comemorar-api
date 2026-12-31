'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

function withEnv(overrides, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('checkout versionado só liga no isolado com mock e preview', () => {
  const flags = require('../../commercial/versionedJourneyFlags');
  withEnv({
    COMMERCIAL_PRICING_PREVIEW_ENABLED: undefined,
    SAAS_COMMERCIAL_DATABASE_MODE: 'isolated',
    SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED: 'on',
    SAAS_COMMERCIAL_CHECKOUT_ENABLED: 'on',
    SAAS_COMMERCIAL_BILLING_ENABLED: 'on',
  }, () => {
    assert.equal(flags.isVersionedJourneyEnabled(), false);
    assert.equal(flags.versionedCheckoutEnabled(), false);
  });
  withEnv({
    COMMERCIAL_PRICING_PREVIEW_ENABLED: 'true',
    SAAS_COMMERCIAL_DATABASE_MODE: 'isolated',
    SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED: 'on',
    SAAS_COMMERCIAL_CHECKOUT_ENABLED: 'on',
    SAAS_COMMERCIAL_BILLING_ENABLED: 'on',
    MERCADO_PAGO_SAAS_PRODUCTION_ENABLED: undefined,
    MERCADO_PAGO_SAAS_LIVE: undefined,
  }, () => {
    assert.equal(flags.isVersionedJourneyEnabled(), true);
    assert.equal(flags.versionedCheckoutEnabled(), true);
  });
  withEnv({
    COMMERCIAL_PRICING_PREVIEW_ENABLED: 'true',
    SAAS_COMMERCIAL_DATABASE_MODE: 'production',
    SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED: 'off',
    SAAS_COMMERCIAL_CHECKOUT_ENABLED: 'on',
    SAAS_COMMERCIAL_BILLING_ENABLED: 'on',
  }, () => {
    assert.equal(flags.versionedCheckoutEnabled(), false);
  });
});

test('checkout versionado no isolado aceita sandbox explícito sem mock e sem produção', () => {
  const flags = require('../../commercial/versionedJourneyFlags');
  withEnv({
    COMMERCIAL_PRICING_PREVIEW_ENABLED: 'true',
    SAAS_COMMERCIAL_DATABASE_MODE: 'isolated',
    SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED: 'off',
    SAAS_COMMERCIAL_MP_SANDBOX_ENABLED: 'on',
    MERCADO_PAGO_SAAS_ENABLED: 'on',
    MERCADO_PAGO_SAAS_SANDBOX_ENABLED: 'on',
    MERCADO_PAGO_SAAS_PRODUCTION_ENABLED: 'off',
    MERCADO_PAGO_SAAS_LIVE: 'off',
    SAAS_COMMERCIAL_CHECKOUT_ENABLED: 'on',
    SAAS_COMMERCIAL_BILLING_ENABLED: 'on',
  }, () => {
    assert.equal(flags.versionedCheckoutEnabled(), true);
  });
  withEnv({
    COMMERCIAL_PRICING_PREVIEW_ENABLED: 'true',
    SAAS_COMMERCIAL_DATABASE_MODE: 'isolated',
    SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED: 'off',
    SAAS_COMMERCIAL_MP_SANDBOX_ENABLED: 'on',
    MERCADO_PAGO_SAAS_ENABLED: 'on',
    MERCADO_PAGO_SAAS_SANDBOX_ENABLED: 'on',
    MERCADO_PAGO_SAAS_PRODUCTION_ENABLED: 'on',
    MERCADO_PAGO_SAAS_LIVE: 'on',
    SAAS_COMMERCIAL_CHECKOUT_ENABLED: 'on',
    SAAS_COMMERCIAL_BILLING_ENABLED: 'on',
  }, () => {
    assert.equal(flags.versionedCheckoutEnabled(), false);
  });
  withEnv({
    COMMERCIAL_PRICING_PREVIEW_ENABLED: 'true',
    SAAS_COMMERCIAL_DATABASE_MODE: 'isolated',
    SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED: 'off',
    SAAS_COMMERCIAL_MP_SANDBOX_ENABLED: 'off',
    MERCADO_PAGO_SAAS_SANDBOX_ENABLED: 'off',
    SAAS_COMMERCIAL_CHECKOUT_ENABLED: 'on',
    SAAS_COMMERCIAL_BILLING_ENABLED: 'on',
  }, () => {
    assert.equal(flags.versionedCheckoutEnabled(), false);
  });
});

test('checkout versionado em produção só liga com flags explícitas e permanece desligado por padrão', () => {
  const flags = require('../../commercial/versionedJourneyFlags');
  withEnv({
    COMMERCIAL_PRICING_PREVIEW_ENABLED: 'true',
    SAAS_COMMERCIAL_DATABASE_MODE: 'production',
    SAAS_COMMERCIAL_PRODUCTION_ENABLED: undefined,
    SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED: 'off',
    SAAS_COMMERCIAL_MP_SANDBOX_ENABLED: 'off',
    MERCADO_PAGO_SAAS_ENABLED: 'on',
    MERCADO_PAGO_SAAS_SANDBOX_ENABLED: 'off',
    MERCADO_PAGO_SAAS_PRODUCTION_ENABLED: 'on',
    MERCADO_PAGO_SAAS_LIVE: 'on',
    SAAS_COMMERCIAL_CHECKOUT_ENABLED: 'on',
    SAAS_COMMERCIAL_BILLING_ENABLED: 'on',
  }, () => {
    assert.equal(flags.versionedCheckoutEnabled(), false);
  });
  withEnv({
    COMMERCIAL_PRICING_PREVIEW_ENABLED: 'true',
    SAAS_COMMERCIAL_DATABASE_MODE: 'production',
    SAAS_COMMERCIAL_PRODUCTION_ENABLED: 'on',
    SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED: 'off',
    SAAS_COMMERCIAL_MP_SANDBOX_ENABLED: 'off',
    MERCADO_PAGO_SAAS_ENABLED: 'on',
    MERCADO_PAGO_SAAS_SANDBOX_ENABLED: 'off',
    MERCADO_PAGO_SAAS_PRODUCTION_ENABLED: 'on',
    MERCADO_PAGO_SAAS_LIVE: 'on',
    SAAS_COMMERCIAL_CHECKOUT_ENABLED: 'on',
    SAAS_COMMERCIAL_BILLING_ENABLED: 'on',
  }, () => {
    assert.equal(flags.versionedCheckoutEnabled(), true);
  });
  withEnv({
    COMMERCIAL_PRICING_PREVIEW_ENABLED: 'true',
    SAAS_COMMERCIAL_DATABASE_MODE: 'production',
    SAAS_COMMERCIAL_PRODUCTION_ENABLED: 'on',
    SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED: 'on',
    MERCADO_PAGO_SAAS_ENABLED: 'on',
    MERCADO_PAGO_SAAS_PRODUCTION_ENABLED: 'on',
    MERCADO_PAGO_SAAS_LIVE: 'on',
    SAAS_COMMERCIAL_CHECKOUT_ENABLED: 'on',
    SAAS_COMMERCIAL_BILLING_ENABLED: 'on',
  }, () => {
    assert.equal(flags.versionedCheckoutEnabled(), false);
  });
});
