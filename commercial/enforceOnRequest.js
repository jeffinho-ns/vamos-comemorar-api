'use strict';

const { isCommercialEntitlementsEnforced } = require('./flags');
const { resolveCommercialAccess } = require('./accessResolver');

/**
 * Só troca o conjunto de módulos quando a flag está ligada e a organização
 * é self-service. Cliente gerenciado e coluna ausente seguem o contrato operacional.
 */
async function applySelfServiceEnforcement(pool, entitlements) {
  if (!isCommercialEntitlementsEnforced()) return entitlements;
  if (!entitlements || entitlements.allowAll || !entitlements.organizationId) return entitlements;
  if (!pool || typeof pool.query !== 'function') return entitlements;

  let mode = 'managed';
  try {
    const modeRes = await pool.query(
      `SELECT commercial_mode FROM meu_backup_db.organizations WHERE id = $1`,
      [entitlements.organizationId],
    );
    mode = modeRes.rows[0]?.commercial_mode || 'managed';
  } catch (err) {
    if (err && err.code === '42703') return entitlements;
    throw err;
  }
  if (mode !== 'self_service') return entitlements;

  let items = [];
  let queryFailed = false;
  try {
    const itemRes = await pool.query(
      `SELECT i.status, c.key
         FROM meu_backup_db.subscription_items i
         JOIN meu_backup_db.commercial_catalog_items c ON c.id = i.catalog_item_id
        WHERE i.organization_id = $1`,
      [entitlements.organizationId],
    );
    items = itemRes.rows;
  } catch (err) {
    queryFailed = true;
    if (!(err && (err.code === '42P01' || err.code === '42703'))) {
      console.error('[commercial] falha ao ler itens', err.message);
    }
  }

  const decision = resolveCommercialAccess({
    commercialMode: 'self_service',
    legacyModules: entitlements.modules,
    legacyPermissions: entitlements.permissions,
    subscriptionItems: items,
    subscriptionMissing: !queryFailed && items.length === 0,
    queryFailed,
  });

  return {
    ...entitlements,
    allowAll: false,
    modules: decision.modules,
    permissions: decision.permissions,
    commercialMode: 'self_service',
    commercialSource: decision.source,
  };
}

function closureReadAllowed(req) {
  if (!req || !['GET', 'HEAD'].includes(req.method)) return false;
  const url = String(req.originalUrl || req.path || '');
  return /\/api\/me\b|\/billing\b|\/faturas\b|\/invoices\b|\/export\b/.test(url);
}

module.exports = {
  applySelfServiceEnforcement,
  closureReadAllowed,
};
