'use strict';

const auth = require('../middleware/auth');
const tenantMiddleware = require('../tenancy/tenantMiddleware');
const { resolveActorScope, resolveAccessibleBarIds, canAccessBarId, canAccessPlaceId, loadActorHouses } = require('../tenancy/orgIsolation');
const { positiveId } = require('./establishmentMediaCatalog');

function requireLegacyMediaAuth(req, res, next) {
  return auth(req, res, () => tenantMiddleware()(req, res, next));
}

function requireLegacyMediaUser(req, res, next) {
  if (!req.user || !req.user.id) {
    return res.status(403).json({
      message: 'Token é necessário',
      error: 'MISSING_TOKEN',
    });
  }
  return next();
}

async function resolveActorBarIds(pool, user) {
  const actor = await resolveActorScope(pool, user);
  if (actor.isSuperAdmin) return { actor, barIds: null, organizationIds: actor.organizationIds || [] };
  const barIds = await resolveAccessibleBarIds(pool, actor);
  return { actor, barIds: Array.isArray(barIds) ? barIds : [], organizationIds: actor.organizationIds || [] };
}

async function actorCanAccessGuest(pool, req, guestId) {
  if (!req.user) return false;
  if (req.user.is_super_admin === true) return true;
  const id = positiveId(guestId);
  if (!id) return false;
  try {
    const { rows } = await pool.query(
      `SELECT e.id_place, e.organization_id, r.user_id
         FROM convidados c
         JOIN reservas r ON r.id = c.reserva_id
         JOIN meu_backup_db.eventos e ON e.id = r.evento_id
        WHERE c.id = $1
        LIMIT 1`,
      [id],
    );
    if (!rows.length) return false;
    if (Number(rows[0].user_id) === Number(req.user.id)) return true;
    if (
      rows[0].organization_id != null &&
      Array.isArray(req.tenant?.organizationIds) &&
      req.tenant.organizationIds.length &&
      !req.tenant.organizationIds.map(Number).includes(Number(rows[0].organization_id))
    ) {
      return false;
    }
    return actorCanAccessPlaceId(pool, req, rows[0].id_place);
  } catch (_) {
    return false;
  }
}

async function actorScopeFromRequest(pool, req) {
  if (req.actorScope) return req.actorScope;
  const actor = await resolveActorScope(pool, req.user);
  req.actorScope = actor;
  return actor;
}

async function actorCanAccessBarId(pool, req, barId) {
  if (!req.user) return false;
  if (req.user.is_super_admin === true || req.tenant?.isAdmin === true) return true;
  return canAccessBarId(pool, await actorScopeFromRequest(pool, req), barId);
}

async function actorCanAccessPlaceId(pool, req, placeId) {
  if (!req.user) return false;
  if (req.user.is_super_admin === true || req.tenant?.isAdmin === true) return true;
  return canAccessPlaceId(pool, await actorScopeFromRequest(pool, req), placeId);
}

async function actorCanAccessOperationalId(pool, req, operationalId) {
  if (!req.user) return false;
  if (req.user.is_super_admin === true || req.tenant?.isAdmin === true) return true;
  const id = positiveId(operationalId);
  if (!id) return false;
  try {
    const actor = await actorScopeFromRequest(pool, req);
    const houses = await loadActorHouses(pool, actor);
    const actorMatch = (houses || []).some((house) =>
      [house.id, house.legacy_place_id, house.legacy_bar_id]
        .map(Number)
        .some((alias) => Number.isFinite(alias) && alias > 0 && alias === id),
    );
    if (!actorMatch) return false;
    const orgIds = (actor.organizationIds || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
    const { rows } = await pool.query(
      `SELECT organization_id
         FROM meu_backup_db.establishments
        WHERE id = $1 OR legacy_place_id = $1 OR legacy_bar_id = $1`,
      [id],
    );
    return !rows.some((row) => !orgIds.includes(Number(row.organization_id)));
  } catch (_) {
    return false;
  }
}

async function actorCanWriteLegacyMedia(pool, req) {
  if (!req.user) return false;
  if (req.user.is_super_admin === true || req.tenant?.isAdmin === true) return true;
  try {
    const orgIds = Array.isArray(req.tenant?.organizationIds)
      ? req.tenant.organizationIds.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : [];
    const activeOrg = Number(req.tenant?.primaryOrganizationId);
    const scopedOrgs = Number.isFinite(activeOrg) && activeOrg > 0 ? [activeOrg] : orgIds;
    const membership = await pool.query(
      `SELECT 1
         FROM meu_backup_db.memberships m
         JOIN meu_backup_db.role_permissions rp ON rp.role_id = m.role_id
         JOIN meu_backup_db.permissions p ON p.id = rp.permission_id
        WHERE m.user_id = $1 AND m.is_active = TRUE
          AND p.key IN ('cardapio:update', 'eventos:update')
          AND ($2::int[] IS NULL OR m.organization_id = ANY($2::int[]))
        LIMIT 1`,
      [req.user.id, scopedOrgs.length ? scopedOrgs : null]
    );
    if (membership.rows.length) return true;
  } catch (_) {
    /* memberships/RBAC podem não existir no legado */
  }
  try {
    const { barIds } = await resolveActorBarIds(pool, req.user);
    const ids = Array.isArray(barIds) ? barIds : (req.tenant?.establishmentIds || []);
    if (!ids.length) return false;
    const uep = await pool.query(
      `SELECT 1
         FROM meu_backup_db.user_establishment_permissions
        WHERE user_id = $1 AND is_active = TRUE AND establishment_id = ANY($2::int[])
          AND (can_create_cardapio IS TRUE OR can_edit_cardapio IS TRUE
            OR can_create_os IS TRUE OR can_edit_os IS TRUE)
        LIMIT 1`,
      [req.user.id, ids]
    );
    return uep.rows.length > 0;
  } catch (_) {
    return false;
  }
}

async function requireLegacyMediaWrite(req, res, next) {
  try {
    const pool = req.app && req.app.get ? req.app.get('pool') : null;
    if (!pool) return res.status(503).json({ error: 'Pool de conexão indisponível' });
    if (!(await actorCanWriteLegacyMedia(pool, req))) {
      return res.status(403).json({ error: 'Acesso somente leitura.' });
    }
    return next();
  } catch (err) {
    console.error('[media] write check failed', err.message);
    return res.sendStatus(503);
  }
}

async function actorCanCreateHouse(pool, req) {
  if (!req.user) return false;
  if (req.user.is_super_admin === true || req.tenant?.isAdmin === true) return true;
  const orgId = Number(req.tenant?.primaryOrganizationId);
  if (!Number.isFinite(orgId) || orgId <= 0) return false;
  try {
    const membership = await pool.query(
      `SELECT 1
         FROM meu_backup_db.memberships
        WHERE user_id = $1 AND organization_id = $2 AND is_active = TRUE
          AND establishment_id IS NULL
        LIMIT 1`,
      [req.user.id, orgId]
    );
    return membership.rows.length > 0;
  } catch (_) {
    return false;
  }
}

async function imageBelongsToActor(pool, req, image) {
  if (!req.user) return false;
  if (req.user.is_super_admin === true || req.tenant?.isAdmin === true) return true;
  const { barIds, organizationIds } = await resolveActorBarIds(pool, req.user);
  if (image.organization_id == null && image.bar_id == null) {
    return false;
  }
  if (image.organization_id != null && !organizationIds.map(Number).includes(Number(image.organization_id))) {
    return false;
  }
  if (image.organization_id != null && organizationIds.map(Number).includes(Number(image.organization_id))) {
    if (image.bar_id == null || !Array.isArray(barIds) || barIds.includes(Number(image.bar_id))) return true;
  }
  if (image.bar_id != null && Array.isArray(barIds) && barIds.includes(Number(image.bar_id))) return true;
  return false;
}

module.exports = {
  requireLegacyMediaAuth,
  requireLegacyMediaUser,
  requireLegacyMediaWrite,
  resolveActorBarIds,
  actorCanAccessOperationalId,
  actorCanAccessBarId,
  actorCanAccessPlaceId,
  actorCanAccessGuest,
  actorCanWriteLegacyMedia,
  actorCanCreateHouse,
  imageBelongsToActor,
};
