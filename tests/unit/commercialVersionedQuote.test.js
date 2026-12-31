'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { priceVersionedSelection, quoteLinesFromPreview } = require('../../commercial/versionedQuote');
const { MODULE_PRICES, PACKAGES } = require('../../commercial/approvedPricingPolicy');

const offers = {
  modulePrices: { ...MODULE_PRICES },
  packages: Object.fromEntries(Object.entries(PACKAGES).map(([key, value]) => [key, { ...value, version: 1 }])),
  moduleVersions: Object.fromEntries(Object.keys(MODULE_PRICES).map((key) => [key, 1])),
};

test('cotação versionada cobra por casa e ignora total do cliente', () => {
  const priced = priceVersionedSelection({
    establishments: [
      { reference: 'Casa Centro', packageKey: 'completo', totalCents: 1 },
      { reference: 'Casa Sul', modules: ['cardapio', 'reservas'] },
    ],
    totalCents: 99,
  }, offers);
  assert.equal(priced.totalCents, 180000);
  assert.equal(priced.setupCents, 0);
  assert.equal(priced.currency, 'BRL');
  assert.equal(priced.lines.length, 2);
  assert.equal(priced.lines[0].monthlyCents, 120000);
  assert.equal(priced.lines[1].monthlyCents, 60000);
});

test('linhas de cotação persistem oferta, casa, desconto e módulos', () => {
  const priced = priceVersionedSelection({
    establishments: [{ reference: 'Casa Centro', packageKey: 'gestao' }],
  }, offers);
  const lines = quoteLinesFromPreview(priced);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].establishmentRef, 'Casa Centro');
  assert.equal(lines[0].packageKey, 'gestao');
  assert.equal(lines[0].offerVersion, 1);
  assert.equal(lines[0].discountCents, 5000);
  assert.equal(priced.lines[0].monthlyCents, 55000);
  assert.deepEqual(lines.map((line) => line.itemKey).sort(), ['cardapio', 'reservas']);
});
