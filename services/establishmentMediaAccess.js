'use strict';

const { resolveEntitlements, hasModule } = require('../tenancy/entitlements');
const { applySelfServiceEnforcement } = require('../commercial/enforceOnRequest');
const {
  resolveMediaEstablishment,
  houseScopeIds,
  scopeIncludesHouse,
} = require('./establishmentMediaCatalog');
const { parseMediaModule, isEstablishmentMediaEnabledFor } = require('./establishmentMediaFlags');

function permissionKey(moduleKey, write) {
  return moduleKey + (write ? ':update' : ':read');
}

function uepAllows(row, moduleKey, write) {
  if (!row) return false;
  if (moduleKey === 'eventos') {
    if (write) return row.can_create_os === true || row.can_edit_os === true;
    return row.can_view_os === true || row.can_create_os === true || row.can_edit_os === true;
  }
  if (row.can_access_gallery === false) return false;
  if (write) return row.can_create_cardapio === true || row.can_edit_cardapio === true;
  return row.can_view_cardapio !== false;
}

function galleryAllowsHouse(rows, house) {
  const aliases = new Set(houseScopeIds(house));
  const matches = rows.filter((row) => aliases.has(Number(row.establishment_id)));
  if (!matches.length) return true;
  return matches.every((row) => row.can_access_gallery !== false);
}

async function loadHousePermissionContext(pool, userId, houses) {
  const houseIds = houses.map((h) => Number(h.id)).filter(Boolean);
  const orgIds = [...new Set(houses.map((h) => Number(h.organization_id)).filter(Boolean))];
  const aliasIds = [...new Set(houses.flatMap((h) => houseScopeIds(h)))];

  const memberships = houseIds.length
    ? await pool.query(
      `SELECT m.establishment_id, m.organization_id, p.key
         FROM meu_backup_db.memberships m
         JOIN meu_backup_db.role_permissions rp ON rp.role_id = m.role_id
         JOIN meu_backup_db.permissions p ON p.id = rp.permission_id
        WHERE m.user_id = $1 AND m.is_active = TRUE
          AND m.organization_id = ANY($2::int[])
          AND (m.establishment_id IS NULL OR m.establishment_id = ANY($3::int[]))`,
      [userId, orgIds, houseIds]
    )
    : { rows: [] };

  const uep = aliasIds.length
    ? await pool.query(
      `SELECT establishment_id, can_view_cardapio, can_create_cardapio, can_edit_cardapio,
              can_access_gallery, can_view_os, can_create_os, can_edit_os
         FROM user_establishment_permissions
        WHERE user_id = $1 AND is_active = TRUE AND establishment_id = ANY($2::int[])`,
      [userId, aliasIds]
    )
    : { rows: [] };

  const modules = houseIds.length
    ? await pool.query(
      `SELECT em.establishment_id, m.key, em.is_enabled
         FROM meu_backup_db.establishment_modules em
         JOIN meu_backup_db.modules m ON m.id = em.module_id
        WHERE em.establishment_id = ANY($1::int[])`,
      [houseIds]
    )
    : { rows: [] };

  return { memberships: memberships.rows, uep: uep.rows, modules: modules.rows };
}

function membershipAllows(rows, house, permission) {
  return rows.some((row) =>
    Number(row.organization_id) === Number(house.organization_id) &&
    (row.establishment_id == null || Number(row.establishment_id) === Number(house.id)) &&
    row.key === permission
  );
}

function uepAllowsHouse(rows, house, moduleKey, write) {
  const aliases = new Set(houseScopeIds(house));
  return rows.some((row) => aliases.has(Number(row.establishment_id)) && uepAllows(row, moduleKey, write));
}

function modulesAllow(rows, house, moduleKey) {
  const houseRows = rows.filter((row) => Number(row.establishment_id) === Number(house.id));
  if (!houseRows.length) return true;
  return houseRows.some((row) => row.key === moduleKey && row.is_enabled === true);
}

async function authorizeMediaHouse(pool, req, rawId, { write = false, moduleKey } = {}) {
  const moduleName = parseMediaModule(moduleKey != null ? moduleKey : req.query?.module);
  if (!moduleName) return { status: 400 };
  const house = await resolveMediaEstablishment(pool, req, rawId);
  if (!house) return { status: 404 };
  if (!isEstablishmentMediaEnabledFor(house.id)) return { status: 404 };
  if (req.user.is_super_admin === true) return { status: 200, house, moduleKey: moduleName };

  const entitlements = await applySelfServiceEnforcement(pool, await resolveEntitlements(pool, req.user));
  if (!hasModule(entitlements, moduleName) || Number(entitlements.organizationId) !== Number(house.organization_id)) {
    return { status: 403 };
  }

  const permission = permissionKey(moduleName, write);
  const result = await pool.query(
    `SELECT (
        EXISTS (
          SELECT 1 FROM meu_backup_db.memberships m
          JOIN meu_backup_db.role_permissions rp ON rp.role_id = m.role_id
          JOIN meu_backup_db.permissions p ON p.id = rp.permission_id
          WHERE m.user_id = $1 AND m.organization_id = $2 AND m.is_active = TRUE
            AND (m.establishment_id = $3 OR m.establishment_id IS NULL)
            AND p.key = $4
        ) OR EXISTS (
          SELECT 1 FROM user_establishment_permissions u
          WHERE u.user_id = $1 AND u.is_active = TRUE AND u.establishment_id = ANY($5::int[])
            AND CASE WHEN $7 = 'eventos' THEN
              CASE WHEN $6::boolean THEN (u.can_create_os IS TRUE OR u.can_edit_os IS TRUE)
              ELSE (u.can_view_os IS TRUE OR u.can_create_os IS TRUE OR u.can_edit_os IS TRUE) END
            ELSE CASE WHEN $6::boolean THEN
              (u.can_create_cardapio IS TRUE OR u.can_edit_cardapio IS TRUE)
              ELSE u.can_view_cardapio IS DISTINCT FROM FALSE END END
        )
      )
      AND (
        $7 = 'eventos'
        OR NOT EXISTS (
          SELECT 1 FROM user_establishment_permissions g
           WHERE g.user_id = $1 AND g.is_active = TRUE AND g.establishment_id = ANY($5::int[])
             AND g.can_access_gallery IS FALSE
        )
      ) AS allowed`,
    [req.user.id, house.organization_id, house.id, permission, houseScopeIds(house), write, moduleName]
  );
  if (result.rows[0]?.allowed !== true) return { status: 403 };

  const modules = await pool.query(
    `SELECT m.key, em.is_enabled FROM meu_backup_db.establishment_modules em
      JOIN meu_backup_db.modules m ON m.id = em.module_id
      WHERE em.establishment_id = $1`,
    [house.id]
  );
  if (modules.rows.length && !modules.rows.some((m) => m.key === moduleName && m.is_enabled === true)) {
    return { status: 403 };
  }
  return { status: 200, house, moduleKey: moduleName };
}

async function listAuthorizedMediaEstablishments(pool, req, moduleKey) {
  const moduleName = parseMediaModule(moduleKey);
  if (!moduleName) return { status: 400 };
  const isSuper = req.user.is_super_admin === true;
  const result = await pool.query(
    `SELECT id, name, organization_id, legacy_place_id, legacy_bar_id
       FROM meu_backup_db.establishments
      WHERE ($1::boolean OR organization_id = $2)
      ORDER BY name, id`,
    [isSuper, req.tenant?.primaryOrganizationId || null]
  );
  const houses = result.rows;
  const allowedHouses = houses.filter((row) => isEstablishmentMediaEnabledFor(row.id));
  if (isSuper) {
    return { status: 200, establishments: allowedHouses.map((row) => ({ id: row.id, name: row.name })) };
  }

  const entitlements = await applySelfServiceEnforcement(pool, await resolveEntitlements(pool, req.user));
  if (!hasModule(entitlements, moduleName)) return { status: 200, establishments: [] };

  const scoped = allowedHouses.filter((house) =>
    Number(house.organization_id) === Number(entitlements.organizationId) &&
    scopeIncludesHouse(req.tenant, house)
  );
  if (!scoped.length) return { status: 200, establishments: [] };

  const ctx = await loadHousePermissionContext(pool, req.user.id, scoped);
  const permission = permissionKey(moduleName, false);
  const establishments = scoped
    .filter((house) =>
      (membershipAllows(ctx.memberships, house, permission) || uepAllowsHouse(ctx.uep, house, moduleName, false)) &&
      (moduleName === 'eventos' || galleryAllowsHouse(ctx.uep, house)) &&
      modulesAllow(ctx.modules, house, moduleName)
    )
    .map((house) => ({ id: house.id, name: house.name }));
  return { status: 200, establishments };
}

module.exports = {
  authorizeMediaHouse,
  listAuthorizedMediaEstablishments,
  houseScopeIds,
};
