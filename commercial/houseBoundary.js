'use strict';

const jwt = require('jsonwebtoken');
const { getJwtSecret } = require('../security/jwtSecret');
const { resolveReservationHouse } = require('../tenancy/reservationScope');

function readOperationsActor(header) {
  const token = String(header || '').startsWith('Bearer ') ? String(header).slice(7).trim() : '';
  if (!token) return null;
  try {
    const payload = jwt.verify(token, getJwtSecret());
    if (!payload || payload.token_use !== 'operations' || !payload.organization_id) return null;
    return payload;
  } catch (_error) {
    return null;
  }
}

async function loadOrgHouses(pool, organizationId) {
  const found = await pool.query(
    `SELECT id, organization_id, legacy_place_id, legacy_bar_id
       FROM meu_backup_db.establishments
      WHERE organization_id = $1`,
    [Number(organizationId)],
  );
  return found.rows;
}

async function resolveActorHouse(pool, actor, rawId) {
  if (!actor) return { ok: false, reason: 'sessao_invalida' };
  const houses = await loadOrgHouses(pool, actor.organization_id);
  return resolveReservationHouse(houses, rawId, 'operational');
}

async function barInHouse(pool, actor, barId) {
  if (!actor) return false;
  const resolved = await resolveActorHouse(pool, actor, barId);
  if (resolved.ok && Number(resolved.house.legacy_bar_id) === Number(barId)) return true;
  const found = await pool.query(
    `SELECT id FROM meu_backup_db.bars WHERE id = $1 AND organization_id = $2`,
    [Number(barId), actor.organization_id],
  );
  return Boolean(found.rows[0]);
}

async function itemInHouse(pool, actor, itemId) {
  if (!actor) return false;
  const found = await pool.query(
    `SELECT i.id
       FROM meu_backup_db.menu_items i
       JOIN meu_backup_db.bars b ON b.id = i.barid
      WHERE i.id = $1 AND b.organization_id = $2`,
    [Number(itemId), actor.organization_id],
  );
  return Boolean(found.rows[0]);
}

async function placeInHouse(pool, actor, placeId) {
  if (!actor) return false;
  const resolved = await resolveActorHouse(pool, actor, placeId);
  return resolved.ok === true;
}

async function houseHasModule(pool, actor, establishmentId, moduleKey) {
  if (!actor) return false;
  const resolved = await resolveActorHouse(pool, actor, establishmentId);
  if (!resolved.ok) return false;
  const found = await pool.query(
    `SELECT 1
       FROM meu_backup_db.commercial_grants
      WHERE organization_id = $1
        AND establishment_id = $2
        AND module_key = $3
        AND is_enabled = TRUE
      LIMIT 1`,
    [actor.organization_id, resolved.house.id, moduleKey],
  );
  return Boolean(found.rows[0]);
}

module.exports = { readOperationsActor, barInHouse, itemInHouse, placeInHouse, houseHasModule };
