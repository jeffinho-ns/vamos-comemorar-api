'use strict';

// Only canonical establishment IDs are accepted. Never infer a legacy alias.
function positiveId(value) {
  if (!/^[1-9][0-9]*$/.test(String(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id <= 2147483647 ? id : null;
}

async function resolveMediaEstablishment(pool, req, rawId) {
  const id = positiveId(rawId);
  if (!id || !req.user || !req.tenant) return null;
  const tenant = req.tenant;
  if (!tenant.isAdmin) {
    if (!positiveId(tenant.primaryOrganizationId)) return null;
  }
  const result = await pool.query(
    'SELECT id, organization_id, legacy_place_id, legacy_bar_id FROM meu_backup_db.establishments WHERE id = $1',
    [id]
  );
  const establishment = result.rows[0];
  if (!establishment) return null;
  if (!tenant.isAdmin &&
      (Number(establishment.organization_id) !== Number(tenant.primaryOrganizationId) ||
       !Array.isArray(tenant.organizationIds) ||
       !tenant.organizationIds.map(Number).includes(Number(establishment.organization_id)))) return null;
  if (!tenant.isAdmin) {
    // tenantScope returns operational IDs, not canonical IDs.
    const operationalId = positiveId(establishment.legacy_place_id) ||
      positiveId(establishment.legacy_bar_id) || id;
    if (!Array.isArray(tenant.establishmentIds) ||
        !tenant.establishmentIds.map(Number).includes(operationalId)) return null;
  }
  return establishment;
}

// Call only after resolveMediaEstablishment and module permission checks.
async function listMediaAssets(pool, establishmentId, options = {}) {
  const id = positiveId(establishmentId);
  if (!id) throw new TypeError('Invalid canonical establishment ID');
  const page = Math.min(positiveId(options.page) || 1, 100000);
  const limit = Math.min(positiveId(options.limit) || 30, 100);
  const search = String(options.search || '').trim().slice(0, 200);
  const result = await pool.query(
    `SELECT id, establishment_id, storage_path, original_filename, mime_type,
            file_size, created_at
       FROM meu_backup_db.media_assets
      WHERE establishment_id = $1 AND deleted_at IS NULL
        AND ($2 = '' OR strpos(lower(coalesce(original_filename, '')), lower($2)) > 0)
      ORDER BY created_at DESC, id DESC
      LIMIT $3 OFFSET $4`,
    [id, search, limit + 1, (page - 1) * limit]
  );
  return { assets: result.rows.slice(0, limit), page, limit, hasMore: result.rows.length > limit };
}

module.exports = { positiveId, resolveMediaEstablishment, listMediaAssets };
