'use strict';
const {MODULE_PRICES, PACKAGES} = require('./approvedPricingPolicy');

// Preview only. Runtime checkout must use persisted price versions and availability.
function previewPricing({establishments}, {modulePrices = MODULE_PRICES, packages = PACKAGES} = {}) {
  if (!Array.isArray(establishments) || !establishments.length || establishments.length > 100) throw new Error('invalid_establishments');
  const seen = new Set();
  const lines = establishments.map(entry => {
    if (!entry || typeof entry.reference !== 'string' || !entry.reference.trim() || seen.has(entry.reference.trim())) throw new Error('invalid_establishment_reference');
    seen.add(entry.reference.trim());
    const pkg = entry.packageKey == null ? null : Object.hasOwn(packages, entry.packageKey) ? packages[entry.packageKey] : undefined;
    if (pkg === undefined) throw new Error('invalid_package');
    if (pkg && entry.modules != null) throw new Error('ambiguous_selection');
    const keys = pkg ? pkg.modules : entry.modules;
    if (!Array.isArray(keys) || !keys.length || keys.some(k => typeof k !== 'string' || !Object.hasOwn(modulePrices,k))) throw new Error('invalid_modules');
    const modules = [...new Set(keys)];
    const has = k => modules.includes(k);
    if ((has('sol') || has('campanhas')) && !has('whatsapp') || has('promoters') && !has('eventos') || has('cortesias') && !has('promoters') || has('checkin') && !has('reservas') && !has('eventos')) throw new Error('missing_dependency');
    const standaloneCents = modules.reduce((sum,k)=>sum+modulePrices[k],0);
    const monthlyCents = pkg ? pkg.amountCents : standaloneCents;
    return {reference:entry.reference.trim(),packageKey:entry.packageKey ?? null,modules,standaloneCents,monthlyCents,discountCents:standaloneCents-monthlyCents};
  });
  return {currency:'BRL',interval:'month',setupCents:0,totalCents:lines.reduce((s,l)=>s+l.monthlyCents,0),lines,checkoutEnabled:false};
}
module.exports = {previewPricing};
