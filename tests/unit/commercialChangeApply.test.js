'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { priceVersionedSelection } = require('../../commercial/versionedQuote');
const { MODULE_PRICES, PACKAGES } = require('../../commercial/approvedPricingPolicy');
const {
  storedChangeSelection,
  ignoreClientTotal,
  nextCycleAmountCents,
} = require('../../commercial/applyPendingChange');

const offers = {
  modulePrices: { ...MODULE_PRICES },
  packages: Object.fromEntries(Object.entries(PACKAGES).map(([key, value]) => [key, { ...value, version: 1 }])),
  moduleVersions: Object.fromEntries(Object.keys(MODULE_PRICES).map((key) => [key, 1])),
  packageVersions: Object.fromEntries(Object.keys(PACKAGES).map((key) => [key, 1])),
};

test('alteração versionada usa preço do banco e ignora total do cliente', () => {
  const selection = storedChangeSelection({
    establishments: [{ reference: 'Casa Sul', packageKey: 'gestao', totalCents: 1 }],
    totalCents: 1,
  });
  const priced = priceVersionedSelection(selection, offers);
  assert.equal(priced.totalCents, 55000);
  assert.equal(ignoreClientTotal({ totalCents: 1, establishments: selection.establishments }).totalCents, undefined);
  assert.equal(nextCycleAmountCents({ pendingAmountCents: priced.totalCents, currentAmountCents: 15000, hasPending: true }), 55000);
  assert.equal(nextCycleAmountCents({ pendingAmountCents: 1, currentAmountCents: 15000, hasPending: false }), 15000);
});

test('upgrade e downgrade de pacote recalculam o valor contratado', () => {
  const upgraded = priceVersionedSelection({
    establishments: [{ reference: 'Casa Sul', packageKey: 'completo' }],
  }, offers);
  const downgraded = priceVersionedSelection({
    establishments: [{ reference: 'Casa Sul', modules: ['cardapio'] }],
  }, offers);
  assert.equal(upgraded.totalCents, 120000);
  assert.equal(downgraded.totalCents, 15000);
  assert.deepEqual(downgraded.lines[0].modules, ['cardapio']);
});
