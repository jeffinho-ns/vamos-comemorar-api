'use strict';

function publicPricingPreview(quoted, checkoutEnabled) {
  return {
    ...quoted,
    checkoutEnabled: checkoutEnabled === true,
  };
}

function publicDraftPreview(priced, { checkoutEnabled, ignoredClientTotal } = {}) {
  const body = {
    currency: priced.currency || 'BRL',
    interval: priced.interval || 'month',
    setupCents: priced.setupCents == null ? 0 : priced.setupCents,
    totalCents: priced.totalCents,
    lines: priced.lines,
    checkoutEnabled: checkoutEnabled === true,
    ignoredClientTotal,
    activatesModules: false,
  };
  if (Array.isArray(priced.houses)) body.houses = priced.houses;
  if (priced.pricingEngine) body.pricingEngine = priced.pricingEngine;
  return body;
}

module.exports = { publicPricingPreview, publicDraftPreview };
