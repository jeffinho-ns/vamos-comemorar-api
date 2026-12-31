'use strict';

const { MODULE_PRICES, PACKAGES } = require('./approvedPricingPolicy');
const { recordCommercialAudit } = require('./commercialAudit');

const KNOWN_OFFERS = Object.freeze([
  ...Object.keys(MODULE_PRICES),
  ...Object.keys(PACKAGES),
]);

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

function parseOfferVersionInput(body) {
  const input = body || {};
  const offerKey = String(input.offerKey || input.offer_key || '').trim();
  if (!KNOWN_OFFERS.includes(offerKey)) refuse(400, 'oferta_invalida');
  const amountCents = Number(input.amountCents !== undefined ? input.amountCents : input.amount_cents);
  if (!Number.isInteger(amountCents) || amountCents < 0) refuse(400, 'valor_invalido');
  const reason = String(input.reason || '').trim();
  if (!reason) refuse(400, 'motivo_obrigatorio');
  const moduleKeys = Array.isArray(input.moduleKeys)
    ? input.moduleKeys.map(String)
    : (Array.isArray(input.module_keys) ? input.module_keys.map(String) : null);
  return { offerKey, amountCents, moduleKeys, reason };
}

function nextOfferVersion(current) {
  const version = Number(current);
  if (!Number.isInteger(version) || version < 1) return 1;
  return version + 1;
}

function checkoutEnabledForNewVersion(existing) {
  return existing === true;
}

async function listOffersWithHistory(pool) {
  const latest = await pool.query(
    `SELECT DISTINCT ON (offer_key)
            offer_key, version, amount_cents, module_keys, currency, checkout_enabled
       FROM meu_backup_db.commercial_offer_versions
      ORDER BY offer_key, version DESC`,
  );
  const history = await pool.query(
    `SELECT offer_key, version, amount_cents, checkout_enabled
       FROM meu_backup_db.commercial_offer_versions
      ORDER BY offer_key, version DESC`,
  );
  const grouped = {};
  for (const row of history.rows) {
    if (!grouped[row.offer_key]) grouped[row.offer_key] = [];
    grouped[row.offer_key].push({
      version: row.version,
      amount_cents: row.amount_cents,
      checkout_enabled: row.checkout_enabled,
    });
  }
  return {
    offers: latest.rows,
    history: grouped,
    checkoutEnabled: false,
    billingUnit: 'establishment',
    setupCents: 0,
  };
}

async function createOfferVersion(pool, body, actor, meta = {}) {
  const parsed = parseOfferVersionInput(body);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query(
      `SELECT version, module_keys, checkout_enabled
         FROM meu_backup_db.commercial_offer_versions
        WHERE offer_key = $1
        ORDER BY version DESC
        LIMIT 1
        FOR UPDATE`,
      [parsed.offerKey],
    );
    const previous = current.rows[0];
    const moduleKeys = parsed.moduleKeys && parsed.moduleKeys.length
      ? parsed.moduleKeys
      : (previous ? previous.module_keys : (PACKAGES[parsed.offerKey]
        ? [...PACKAGES[parsed.offerKey].modules]
        : [parsed.offerKey]));
    if (!moduleKeys.length) refuse(400, 'modulos_invalidos');
    const version = nextOfferVersion(previous && previous.version);
    const checkoutEnabled = checkoutEnabledForNewVersion(previous && previous.checkout_enabled);
    const inserted = await client.query(
      `INSERT INTO meu_backup_db.commercial_offer_versions
         (offer_key, version, amount_cents, module_keys, checkout_enabled)
       VALUES ($1,$2,$3,$4,$5)
       RETURNING id, offer_key, version, amount_cents, module_keys, currency, checkout_enabled`,
      [parsed.offerKey, version, parsed.amountCents, moduleKeys, checkoutEnabled],
    );
    await client.query('COMMIT');
    await recordCommercialAudit(pool, {
      actionType: 'commercial_offer_version',
      resourceId: inserted.rows[0].id,
      reason: parsed.reason,
      extra: {
        offerKey: parsed.offerKey,
        version,
        amountCents: parsed.amountCents,
        previousVersion: previous ? previous.version : null,
      },
      actor,
      method: meta.method,
      url: meta.url,
    });
    return inserted.rows[0];
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* já encerrada */ }
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  parseOfferVersionInput,
  nextOfferVersion,
  checkoutEnabledForNewVersion,
  listOffersWithHistory,
  createOfferVersion,
};
