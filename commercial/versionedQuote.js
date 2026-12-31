'use strict';

const { previewPricing } = require('./pricingPreview');
const { loadLatestOffers } = require('./offerCatalog');
const { isVersionedSelection } = require('./draftSelection');

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

function priceVersionedSelection(selection, offers) {
  const establishments = isVersionedSelection(selection)
    ? selection.establishments
    : selection && selection.establishments;
  try {
    const preview = previewPricing({ establishments }, {
      modulePrices: offers.modulePrices,
      packages: offers.packages,
    });
    const lines = preview.lines.map((line) => {
      const offerKey = line.packageKey || null;
      const offerVersion = offerKey
        ? (offers.packages[offerKey] && offers.packages[offerKey].version) || offers.packageVersions[offerKey]
        : null;
      return {
        ...line,
        offerKey: offerKey || 'avulso',
        offerVersion: offerVersion || 1,
        moduleVersions: Object.fromEntries(
          line.modules.map((key) => [key, offers.moduleVersions[key] || 1]),
        ),
      };
    });
    return {
      ...preview,
      lines,
      houses: lines,
      pricingEngine: 'commercial_offer_versions',
    };
  } catch (_error) {
    refuse(400, 'invalid_pricing_selection');
  }
}

function quoteLinesFromPreview(priced, modulePrices = {}) {
  const rows = [];
  for (const house of priced.lines) {
    house.modules.forEach((moduleKey, index) => {
      const last = index === house.modules.length - 1;
      const standalone = Number(modulePrices[moduleKey] || 0);
      const contracted = house.packageKey ? (last ? house.monthlyCents : 0) : standalone;
      rows.push({
        itemKey: moduleKey,
        establishmentRef: house.reference,
        packageKey: house.packageKey,
        offerKey: house.packageKey || moduleKey,
        offerVersion: house.packageKey
          ? house.offerVersion
          : (house.moduleVersions && house.moduleVersions[moduleKey]) || 1,
        discountCents: house.discountCents,
        standaloneCents: house.standaloneCents,
        monthlyCents: house.monthlyCents,
        currency: priced.currency,
        interval: priced.interval,
        quantity: 1,
        unitCents: contracted,
        totalCents: contracted,
      });
    });
  }
  return rows;
}

async function priceDraftSelection(pool, selection) {
  const offers = await loadLatestOffers(pool);
  const priced = priceVersionedSelection(selection, offers);
  const lines = quoteLinesFromPreview(priced, offers.modulePrices);
  return { ...priced, quoteLines: lines, offers };
}

module.exports = {
  priceVersionedSelection,
  quoteLinesFromPreview,
  priceDraftSelection,
};
