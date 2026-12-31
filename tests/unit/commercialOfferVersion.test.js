'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseOfferVersionInput,
  nextOfferVersion,
  checkoutEnabledForNewVersion,
} = require('../../commercial/offerVersionAdmin');

test('nova versão de oferta exige chave, valor e motivo', () => {
  const parsed = parseOfferVersionInput({
    offerKey: 'essencial',
    amountCents: 16000,
    reason: 'ajuste comercial autorizado',
  });
  assert.equal(parsed.offerKey, 'essencial');
  assert.equal(parsed.amountCents, 16000);
  assert.equal(parsed.reason, 'ajuste comercial autorizado');
  assert.throws(() => parseOfferVersionInput({ offerKey: 'essencial', amountCents: 16000 }), /motivo_obrigatorio/);
  assert.throws(() => parseOfferVersionInput({ offerKey: 'desconhecida', amountCents: 1, reason: 'x' }), /oferta_invalida/);
});

test('versão seguinte é sempre max+1 e nunca reescreve a anterior', () => {
  assert.equal(nextOfferVersion(1), 2);
  assert.equal(nextOfferVersion(null), 1);
  assert.equal(checkoutEnabledForNewVersion(false), false);
  assert.equal(checkoutEnabledForNewVersion(true), true);
});
