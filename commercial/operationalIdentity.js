'use strict';

const jwt = require('jsonwebtoken');
const { getJwtSecret } = require('../security/jwtSecret');

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

async function loadOwner(pool, accountId) {
  const found = await pool.query(
    `SELECT a.email, a.full_name, a.password_hash, l.user_id, l.organization_id,
            e.id AS establishment_id, e.legacy_place_id, e.legacy_bar_id
       FROM meu_backup_db.commercial_accounts a
       JOIN meu_backup_db.commercial_identity_links l
         ON l.account_id = a.id AND l.link_kind = 'owner_explicit'
       JOIN meu_backup_db.commercial_provisioning_runs r
         ON r.account_id = a.id AND r.organization_id = l.organization_id AND r.status = 'completed'
       JOIN meu_backup_db.establishments e ON e.id = r.establishment_id
      WHERE a.id = $1
      ORDER BY r.id DESC
      LIMIT 1`,
    [accountId],
  );
  return found.rows[0] || null;
}

async function contractedModules(pool, organizationId, establishmentId) {
  const found = await pool.query(
    `SELECT module_key FROM meu_backup_db.commercial_grants
      WHERE organization_id = $1 AND is_enabled = TRUE
        AND ($2::int IS NULL OR establishment_id = $2)
      ORDER BY module_key`,
    [organizationId, establishmentId || null],
  );
  return found.rows.map((row) => row.module_key);
}

async function contractedHouses(pool, organizationId) {
  const found = await pool.query(
    `SELECT e.id, e.legacy_place_id, e.legacy_bar_id, e.name,
            COALESCE(array_agg(g.module_key ORDER BY g.module_key) FILTER (WHERE g.is_enabled), '{}') AS modules
       FROM meu_backup_db.establishments e
       LEFT JOIN meu_backup_db.commercial_grants g
         ON g.establishment_id = e.id AND g.organization_id = e.organization_id
      WHERE e.organization_id = $1
      GROUP BY e.id
      ORDER BY e.id`,
    [organizationId],
  );
  return found.rows.map((row) => ({
    establishmentId: row.id,
    name: row.name,
    modules: row.modules || [],
    establishmentIds: [row.legacy_place_id, row.legacy_bar_id, row.id].map(Number).filter((id) => id > 0),
  }));
}

async function issueOperationalSession(pool, accountId) {
  const owner = await loadOwner(pool, accountId);
  if (!owner) refuse(404, 'acesso_operacional_indisponivel');
  const houses = await contractedHouses(pool, owner.organization_id);
  const modules = [...new Set(houses.flatMap((house) => house.modules))];
  if (modules.length === 0) refuse(404, 'acesso_operacional_indisponivel');

  const existing = await pool.query(
    `SELECT id FROM public.users WHERE lower(email) = lower($1) LIMIT 1`,
    [owner.email],
  );
  const occupied = existing.rows[0];
  if (occupied && Number(occupied.id) !== Number(owner.user_id)) {
    refuse(409, 'email_ja_operacional');
  }

  let userId = owner.user_id ? Number(owner.user_id) : null;
  let created = false;
  if (!userId) {
    const inserted = await pool.query(
      `INSERT INTO public.users (email, name, password, role, organization_id, is_super_admin)
       VALUES ($1, $2, $3, 'gerente', $4, FALSE)
       RETURNING id`,
      [owner.email, owner.full_name, owner.password_hash, owner.organization_id],
    );
    userId = inserted.rows[0].id;
    created = true;
    await pool.query(
      `UPDATE meu_backup_db.commercial_identity_links
          SET user_id = $1
        WHERE account_id = $2 AND organization_id = $3 AND link_kind = 'owner_explicit'`,
      [userId, accountId, owner.organization_id],
    );
  }

  for (const house of houses) {
    await pool.query(
      `INSERT INTO meu_backup_db.memberships (user_id, organization_id, establishment_id, is_active)
       VALUES ($1, $2, $3, TRUE)
       ON CONFLICT (user_id, organization_id, establishment_id) DO NOTHING`,
      [userId, owner.organization_id, house.establishmentId],
    );
  }

  const establishmentIds = [...new Set(houses.flatMap((house) => house.establishmentIds))];
  const token = jwt.sign(
    {
      id: userId,
      email: owner.email,
      role: 'gerente',
      is_super_admin: false,
      organization_id: owner.organization_id,
      token_use: 'operations',
    },
    getJwtSecret(),
    { expiresIn: '12h' },
  );
  return {
    token,
    userId,
    role: 'gerente',
    email: owner.email,
    created,
    modules,
    establishmentIds: [...new Set(establishmentIds)],
    establishments: houses,
    organizationId: owner.organization_id,
  };
}

module.exports = { issueOperationalSession };
