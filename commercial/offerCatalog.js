'use strict';

const { MODULE_PRICES, PACKAGES } = require('./approvedPricingPolicy');

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

async function loadLatestOffers(pool) {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (offer_key) offer_key, version, amount_cents, module_keys
       FROM meu_backup_db.commercial_offer_versions
      ORDER BY offer_key, version DESC`,
  );
  const modulePrices = Object.create(null);
  const packages = Object.create(null);
  const moduleVersions = Object.create(null);
  const packageVersions = Object.create(null);
  for (const row of rows) {
    if (Object.hasOwn(MODULE_PRICES, row.offer_key)) {
      modulePrices[row.offer_key] = row.amount_cents;
      moduleVersions[row.offer_key] = row.version;
    }
    if (Object.hasOwn(PACKAGES, row.offer_key)) {
      packages[row.offer_key] = { amountCents: row.amount_cents, modules: row.module_keys, version: row.version };
      packageVersions[row.offer_key] = row.version;
    }
  }
  if (
    Object.keys(modulePrices).length !== Object.keys(MODULE_PRICES).length
    || Object.keys(packages).length !== Object.keys(PACKAGES).length
  ) {
    refuse(503, 'pricing_unavailable');
  }
  return { rows, modulePrices, packages, moduleVersions, packageVersions };
}

module.exports = { loadLatestOffers };
