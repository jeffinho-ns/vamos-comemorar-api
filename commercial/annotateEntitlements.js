'use strict';

const {
  commercialAnnotationActive,
  isCommercialCatalogEnabled,
  isCommercialShadowEnabled,
} = require('./flags');
const { resolveCommercialAccess } = require('./accessResolver');

/**
 * Acrescenta anotação comercial e, no modo shadow, compara conjuntos.
 * Não substitui modules nem permissions do resultado operacional.
 */
async function annotateCommercialDecision(pool, result) {
  if (!commercialAnnotationActive()) return result;
  const copy = { ...result };
  const mode = await readCommercialMode(pool, copy.organizationId);
  if (isCommercialCatalogEnabled()) copy.commercialMode = mode;

  if (isCommercialShadowEnabled() && mode === 'self_service' && copy.organizationId) {
    const loaded = await readSubscriptionItems(pool, copy.organizationId);
    const decision = resolveCommercialAccess({
      commercialMode: mode,
      legacyModules: Array.isArray(copy.modules) ? copy.modules : [],
      legacyPermissions: Array.isArray(copy.permissions) ? copy.permissions : [],
      subscriptionItems: loaded.items,
      subscriptionMissing: loaded.subscriptionMissing,
      queryFailed: loaded.queryFailed,
    });
    logDivergence(copy, decision);
  }

  return copy;
}

async function readCommercialMode(pool, organizationId) {
  if (!organizationId || !pool || typeof pool.query !== 'function') return 'managed';
  try {
    const { rows } = await pool.query(
      `SELECT commercial_mode
         FROM meu_backup_db.organizations
        WHERE id = $1`,
      [organizationId],
    );
    return rows[0]?.commercial_mode === 'self_service' ? 'self_service' : 'managed';
  } catch (_) {
    return 'managed';
  }
}

async function readSubscriptionItems(pool, organizationId) {
  try {
    const { rows } = await pool.query(
      `SELECT c.key, si.status
         FROM meu_backup_db.subscription_items si
         JOIN meu_backup_db.commercial_catalog_items c ON c.id = si.catalog_item_id
        WHERE si.organization_id = $1`,
      [organizationId],
    );
    return {
      items: rows,
      subscriptionMissing: rows.length === 0,
      queryFailed: false,
    };
  } catch (_) {
    return { items: [], subscriptionMissing: false, queryFailed: true };
  }
}

function logDivergence(legacy, decision) {
  const legacyModules = new Set(Array.isArray(legacy.modules) ? legacy.modules : []);
  const nextModules = new Set(decision.modules || []);
  const extra = [...nextModules].filter((key) => !legacyModules.has(key));
  const missing = [...legacyModules].filter((key) => key !== '*' && !nextModules.has(key));
  if (!extra.length && !missing.length && !decision.failClosed) return;
  console.warn(
    '[commercial:shadow]',
    JSON.stringify({
      organizationId: legacy.organizationId || null,
      extra,
      missing,
      failClosed: decision.failClosed === true,
    }),
  );
}

module.exports = {
  annotateCommercialDecision,
  commercialAnnotationActive,
};
