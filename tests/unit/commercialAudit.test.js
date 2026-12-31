'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { COMMERCIAL_AUDIT_TYPES, commercialAuditPayload } = require('../../commercial/commercialAudit');

test('auditoria comercial cobre preço, franquia e contrato', () => {
  assert.deepEqual(COMMERCIAL_AUDIT_TYPES, [
    'commercial_offer_version',
    'commercial_usage_policy',
    'commercial_contract',
  ]);
  const payload = commercialAuditPayload({
    actionType: 'commercial_offer_version',
    resourceId: 9,
    reason: 'nova versão',
    extra: { offerKey: 'gestao', version: 2, amountCents: 56000 },
  });
  assert.equal(payload.actionType, 'commercial_offer_version');
  assert.equal(payload.resourceType, 'commercial');
  assert.equal(payload.additionalData.offerKey, 'gestao');
  assert.equal(payload.additionalData.reason, 'nova versão');
});
