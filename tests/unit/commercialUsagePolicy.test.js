'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  USAGE_MODULES,
  emptyUsagePolicy,
  assertOverageDisabled,
  evaluateCommercialUsage,
  parseUsagePolicyPatch,
} = require('../../commercial/usagePolicy');

test('franquia nasce sem valor, sem ilimitado e sem cobrança de excedente', () => {
  assert.deepEqual(USAGE_MODULES, ['whatsapp', 'sol', 'campanhas']);
  const policy = emptyUsagePolicy({ organizationId: 1, establishmentId: 2, moduleKey: 'whatsapp' });
  assert.equal(policy.includedQuantity, null);
  assert.equal(policy.overageAmountCents, null);
  assert.equal(policy.unlimited, false);
  assert.equal(policy.overageBillingEnabled, false);
  assert.equal(assertOverageDisabled(policy), true);
});

test('política recusa módulo fora de uso e valores inventados no seed', () => {
  assert.throws(() => emptyUsagePolicy({ organizationId: 1, establishmentId: 2, moduleKey: 'cardapio' }));
});

test('patch de franquia aceita nulos e recusa ilimitado ou cobrança de excedente', () => {
  const allowed = parseUsagePolicyPatch({
    includedQuantity: 10,
    overageAmountCents: null,
    alertThreshold: null,
    hardLimit: 20,
  });
  assert.equal(allowed.includedQuantity, 10);
  assert.equal(allowed.overageAmountCents, null);
  assert.equal(allowed.hardLimit, 20);
  assert.equal(allowed.unlimited, false);
  assert.equal(allowed.overageBillingEnabled, false);

  assert.throws(() => parseUsagePolicyPatch({ unlimited: true }), /ilimitado_proibido/);
  assert.throws(() => parseUsagePolicyPatch({ overageBillingEnabled: true }), /excedente_proibido/);
  assert.throws(() => parseUsagePolicyPatch({ overage_billing_enabled: true }), /excedente_proibido/);
});

test('franquia indefinida não libera consumo ilimitado nem cobra excedente', () => {
  const undefinedPolicy = emptyUsagePolicy({ organizationId: 1, establishmentId: 2, moduleKey: 'sol' });
  const blocked = evaluateCommercialUsage(undefinedPolicy, 0);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.unlimited, false);
  assert.equal(blocked.billedOverage, false);
  assert.equal(blocked.overageBillingEnabled, false);
  assert.equal(blocked.reason, 'franquia_indefinida');

  const inventedUnlimited = evaluateCommercialUsage({ ...undefinedPolicy, unlimited: true }, 999);
  assert.equal(inventedUnlimited.allowed, false);
  assert.equal(inventedUnlimited.billedOverage, false);
  assert.equal(inventedUnlimited.reason, 'ilimitado_proibido');

  const inventedOverage = evaluateCommercialUsage({
    ...undefinedPolicy,
    includedQuantity: 10,
    overageBillingEnabled: true,
  }, 11);
  assert.equal(inventedOverage.allowed, false);
  assert.equal(inventedOverage.billedOverage, false);
  assert.equal(inventedOverage.reason, 'excedente_proibido');
});
