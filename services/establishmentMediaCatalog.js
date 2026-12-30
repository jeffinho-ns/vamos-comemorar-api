'use strict';

// Canonical establishment IDs are used in URLs. Authorization accepts any
// operational alias of that house that is present in the tenant scope.
function positiveId(value) {
  if (!/^[1-9][0-9]*$/.test(String(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id <= 2147483647 ? id : null;
}

function houseScopeIds(house) {
  if (!house) return [];
  const ids = [
    positiveId(house.id),
    positiveId(house.legacy_place_id),
    positiveId(house.legacy_bar_id),
  ].filter(Boolean);
  return [...new Set(ids)];
}

function operationalHouseIds(house) {
  if (!house) return [];
  const ids = [
    positiveId(house.legacy_place_id),
    positiveId(house.legacy_bar_id),
  ].filter(Boolean);
  return [...new Set(ids)];
}

function scopeIncludesHouse(tenant, house) {
  if (!tenant || !house) return false;
  if (tenant.isAdmin === true) return true;
  const scope = new Set((tenant.establishmentIds || []).map(Number).filter((n) => Number.isFinite(n) && n > 0));
  const operational = operationalHouseIds(house);
  if (operational.some((id) => scope.has(id))) return true;
  // Sem place/bar: o único identificador utilizável é o canônico.
  if (!operational.length && scope.has(Number(house.id))) return true;
  // Id canônico só autoriza se o escopo também contiver um alias operacional
  // da mesma casa — evita colisão numérica com outro place/bar.
  if (scope.has(Number(house.id)) && operational.some((id) => scope.has(id))) return true;
  return false;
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
  if (!tenant.isAdmin && !scopeIncludesHouse(tenant, establishment)) return null;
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

module.exports = {
  positiveId,
  houseScopeIds,
  operationalHouseIds,
  scopeIncludesHouse,
  resolveMediaEstablishment,
  listMediaAssets,
};
