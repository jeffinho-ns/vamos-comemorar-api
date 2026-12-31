'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { publicPricingPreview, publicDraftPreview } = require('../../commercial/publicPreview');

test('preview HTTP expõe checkoutEnabled da flag e omite catálogo interno', () => {
  const quoted = publicPricingPreview({
    currency: 'BRL',
    interval: 'month',
    setupCents: 0,
    totalCents: 15000,
    checkoutEnabled: false,
    lines: [{ reference: 'Casa', packageKey: 'essencial', monthlyCents: 15000 }],
  }, true);
  assert.equal(quoted.checkoutEnabled, true);
  assert.equal(quoted.totalCents, 15000);
  assert.equal('offers' in quoted, false);

  const draft = publicDraftPreview({
    currency: 'BRL',
    interval: 'month',
    setupCents: 0,
    totalCents: 15000,
    checkoutEnabled: false,
    lines: [{ reference: 'Casa', monthlyCents: 15000 }],
    houses: [{ reference: 'Casa', monthlyCents: 15000 }],
    pricingEngine: 'commercial_offer_versions',
    offers: { modulePrices: { cardapio: 15000 } },
    quoteLines: [{ itemKey: 'cardapio', unitCents: 15000 }],
  }, { checkoutEnabled: true, ignoredClientTotal: 1 });
  assert.equal(draft.checkoutEnabled, true);
  assert.equal(draft.ignoredClientTotal, 1);
  assert.equal(draft.activatesModules, false);
  assert.equal(draft.pricingEngine, 'commercial_offer_versions');
  assert.equal('offers' in draft, false);
  assert.equal('quoteLines' in draft, false);
});

test('preview HTTP mantém checkout desligado quando a flag não autoriza', () => {
  const quoted = publicPricingPreview({ totalCents: 55000, checkoutEnabled: false, lines: [] }, false);
  assert.equal(quoted.checkoutEnabled, false);
});
