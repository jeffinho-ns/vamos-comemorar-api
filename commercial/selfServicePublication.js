'use strict';

const { assertCommercialTestPool } = require('./portalGuard');
const { isSelfServiceOnboardingEnabled } = require('./flags');
const { FLOW_VERSION, FLOW_STEPS } = require('./onboardingFlows');

function refuse(status, message) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

async function loadOwner(pool, accountId) {
  const found = await pool.query(
    `SELECT r.organization_id, e.id AS establishment_id, e.slug, e.name
       FROM meu_backup_db.commercial_identity_links l
       JOIN meu_backup_db.commercial_provisioning_runs r
         ON r.account_id = l.account_id
        AND r.organization_id = l.organization_id
        AND r.status = 'completed'
       JOIN meu_backup_db.establishments e ON e.id = r.establishment_id
      WHERE l.account_id = $1 AND l.link_kind = 'owner_explicit'
      ORDER BY r.id DESC
      LIMIT 1`,
    [accountId],
  );
  return found.rows[0] || null;
}

async function setPublished(pool, accountId, flowKey, published) {
  if (!isSelfServiceOnboardingEnabled()) refuse(404, 'not_found');
  if (flowKey !== 'cardapio' && flowKey !== 'reservas') refuse(400, 'modulo_desconhecido');
  await assertCommercialTestPool(pool);
  const owner = await loadOwner(pool, accountId);
  if (!owner) refuse(404, 'onboarding_indisponivel');
  const required = FLOW_STEPS[flowKey].filter((step) => step !== 'publicacao');
  const rows = await pool.query(
    `SELECT step_key, status, payload FROM meu_backup_db.commercial_onboarding_steps
      WHERE organization_id = $1 AND flow_key = $2 AND flow_version = $3`,
    [owner.organization_id, flowKey, FLOW_VERSION],
  );
  const done = new Map(rows.rows.filter((row) => row.status === 'done').map((row) => [row.step_key, row.payload]));
  if (required.some((step) => !done.has(step))) refuse(409, 'configuracao_incompleta');
  const updated = await pool.query(
    `UPDATE meu_backup_db.commercial_onboarding_steps
        SET payload = jsonb_set(COALESCE(payload, '{}'::jsonb), '{published}', $1::jsonb, true),
            status = 'done', updated_at = now()
      WHERE organization_id = $2 AND flow_key = $3 AND flow_version = $4 AND step_key = 'publicacao'
      RETURNING step_key`,
    [published ? 'true' : 'false', owner.organization_id, flowKey, FLOW_VERSION],
  );
  if (!updated.rows[0]) refuse(404, 'onboarding_indisponivel');
  if (flowKey === 'cardapio') await projectMenu(pool, owner, done, published === true);
  if (flowKey === 'reservas') await projectReservations(pool, owner, done, published === true);
  return { slug: owner.slug, flowKey, published: published === true };
}

async function projectMenu(pool, owner, done, visible) {
  const bar = await pool.query(
    `INSERT INTO meu_backup_db.bars (name, slug, description, organization_id, visible)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (slug) DO UPDATE
       SET name = EXCLUDED.name, visible = EXCLUDED.visible
     RETURNING id`,
    [owner.name, owner.slug, `Cardápio ${owner.name}`, owner.organization_id, visible],
  );
  const barId = bar.rows[0].id;
  const prices = (done.get('precos') && done.get('precos').items) || [];
  for (const item of prices) {
    const category = await pool.query(
      `INSERT INTO meu_backup_db.menu_categories (barid, name, "order", organization_id)
       SELECT $1::int, $2::varchar, 0, $3::int
        WHERE NOT EXISTS (
          SELECT 1 FROM meu_backup_db.menu_categories WHERE barid = $1::int AND name = $2::varchar
        )
       RETURNING id`,
      [barId, item.category, owner.organization_id],
    );
    const categoryId = category.rows[0]
      ? category.rows[0].id
      : (await pool.query(
        `SELECT id FROM meu_backup_db.menu_categories WHERE barid = $1 AND name = $2`,
        [barId, item.category],
      )).rows[0].id;
    const price = Number((item.priceCents / 100).toFixed(2));
    const existing = await pool.query(
      `SELECT id FROM meu_backup_db.menu_items WHERE barid = $1 AND name = $2`,
      [barId, item.name],
    );
    if (existing.rows[0]) {
      await pool.query(
        `UPDATE meu_backup_db.menu_items
            SET price = $1, categoryid = $2, visible = $3, organization_id = $4
          WHERE id = $5`,
        [price, categoryId, visible, owner.organization_id, existing.rows[0].id],
      );
    } else {
      await pool.query(
        `INSERT INTO meu_backup_db.menu_items
           (name, price, categoryid, barid, "order", organization_id, visible)
         VALUES ($1, $2, $3, $4, 0, $5, $6)`,
        [item.name, price, categoryId, barId, owner.organization_id, visible],
      );
    }
  }
  await pool.query(
    `UPDATE meu_backup_db.establishments SET legacy_bar_id = $1, updated_at = now() WHERE id = $2`,
    [barId, owner.establishment_id],
  );
}

async function projectReservations(pool, owner, done, active) {
  const place = await pool.query(
    `INSERT INTO meu_backup_db.places (slug, name, description, status, visible, organization_id)
     VALUES ($1, $2, $3, 'active', $4, $5)
     ON CONFLICT (slug) DO UPDATE
       SET name = EXCLUDED.name, visible = EXCLUDED.visible
     RETURNING id`,
    [owner.slug, owner.name, `Reservas ${owner.name}`, active, owner.organization_id],
  );
  const placeId = place.rows[0].id;
  const areas = (done.get('areas') && done.get('areas').areas) || [];
  const tables = (done.get('mesas') && done.get('mesas').tables) || [];
  for (const areaName of areas) {
    const area = await pool.query(
      `INSERT INTO meu_backup_db.restaurant_areas
         (name, description, capacity_dinner, is_active, establishment_id)
       SELECT $1::varchar, $2::varchar, 0, $3::boolean, $4::int
        WHERE NOT EXISTS (
          SELECT 1 FROM meu_backup_db.restaurant_areas
           WHERE establishment_id = $4::int AND name = $1::varchar
        )
       RETURNING id`,
      [areaName, areaName, active, placeId],
    );
    const areaId = area.rows[0]
      ? area.rows[0].id
      : (await pool.query(
        `UPDATE meu_backup_db.restaurant_areas
            SET is_active = $3
          WHERE establishment_id = $1 AND name = $2
          RETURNING id`,
        [placeId, areaName, active],
      )).rows[0].id;
    for (const table of tables.filter((row) => row.area === areaName)) {
      const current = await pool.query(
        `SELECT id FROM meu_backup_db.restaurant_tables WHERE area_id = $1 AND table_number = $2`,
        [areaId, table.name],
      );
      if (current.rows[0]) {
        await pool.query(
          `UPDATE meu_backup_db.restaurant_tables
              SET capacity = $1, is_active = $2, establishment_id = $3
            WHERE id = $4`,
          [table.seats, active, placeId, current.rows[0].id],
        );
      } else {
        await pool.query(
          `INSERT INTO meu_backup_db.restaurant_tables
             (area_id, table_number, capacity, is_active, establishment_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [areaId, table.name, table.seats, active, placeId],
        );
      }
    }
  }
  await pool.query(
    `UPDATE meu_backup_db.establishments SET legacy_place_id = $1, updated_at = now() WHERE id = $2`,
    [placeId, owner.establishment_id],
  );
}

module.exports = { setPublished };
