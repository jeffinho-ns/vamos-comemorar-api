'use strict';

const jwt = require('jsonwebtoken');
const { getJwtSecret } = require('../security/jwtSecret');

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

async function barInHouse(pool, actor, barId) {
  if (!actor) return false;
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
  const found = await pool.query(
    `SELECT id FROM meu_backup_db.places WHERE id = $1 AND organization_id = $2`,
    [Number(placeId), actor.organization_id],
  );
  return Boolean(found.rows[0]);
}

module.exports = { readOperationsActor, barInHouse, itemInHouse, placeInHouse };
