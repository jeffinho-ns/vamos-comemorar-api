'use strict';

/**
 * Auditoria READ-ONLY da galeria/acervo legado.
 * Não usa DATABASE_URL, não exige media_assets e não aplica recovery.
 * Falha se a configuração explícita de auditoria estiver ausente.
 */

function requireAuditEnv(env = process.env) {
  const db = env.MEDIA_AUDIT_DATABASE_URL;
  const expectedDb = env.MEDIA_AUDIT_DATABASE_NAME;
  if (!db || !expectedDb) {
    throw new Error('Configuração explícita de auditoria ausente (MEDIA_AUDIT_DATABASE_URL e MEDIA_AUDIT_DATABASE_NAME).');
  }
  return { db, expectedDb };
}

async function tableExists(client, name) {
  const { rows } = await client.query('SELECT to_regclass($1) AS oid', [name]);
  return Boolean(rows[0] && rows[0].oid);
}

async function hasTable(client, name) {
  return (await tableExists(client, name)) || (await tableExists(client, 'meu_backup_db.' + name));
}

async function collectAudit(client) {
  const report = {
    houses: 0,
    mediaAssetsTable: await hasTable(client, 'media_assets'),
    sources: {},
  };

  async function count(label, sql) {
    try {
      const { rows } = await client.query(sql);
      report.sources[label] = rows[0];
    } catch (err) {
      report.sources[label] = { skipped: err.code === '42P01' || err.code === '42703' ? 'missing_table' : err.message };
    }
  }

  if (await hasTable(client, 'establishments')) {
    const houses = (await client.query(
      'SELECT id, organization_id, name, legacy_bar_id, legacy_place_id FROM establishments ORDER BY organization_id, id'
    )).rows;
    report.houses = houses.length;
    await count('establishments', `SELECT count(*)::int AS establishments,
      count(*) FILTER (WHERE nullif(trim(coalesce(to_jsonb(establishments)->>'logo', to_jsonb(establishments)->>'logourl', '')), '') IS NOT NULL)::int AS with_logo
      FROM establishments`);
  } else {
    report.sources.establishments = { skipped: 'missing_table' };
  }

  if (await hasTable(client, 'places')) {
    await count('places', `SELECT count(*)::int AS places,
      count(*) FILTER (WHERE nullif(trim(coalesce(to_jsonb(places)->>'logo', '')), '') IS NOT NULL)::int AS with_logo
      FROM places`);
  } else {
    report.sources.places = { skipped: 'missing_table' };
  }

  if (await hasTable(client, 'photos')) {
    await count('photos', `SELECT count(*)::int AS photos FROM photos`);
  }

  await count('menu_items', `SELECT count(*)::int AS refs FROM menu_items WHERE deleted_at IS NULL AND nullif(trim(imageurl),'') IS NOT NULL`);
  await count('bars', `SELECT count(*)::int AS bars FROM bars`);
  await count('eventos', `SELECT count(*)::int AS events FROM eventos`);
  await count('executive_events', `SELECT count(*)::int AS events FROM executive_events`);
  if (await hasTable(client, 'cardapio_images')) {
    await count('cardapio_images', `SELECT count(*)::int AS refs,
      count(*) FILTER (WHERE (to_jsonb(cardapio_images)->>'organization_id') IS NOT NULL)::int AS with_organization,
      count(*) FILTER (WHERE (to_jsonb(cardapio_images)->>'bar_id') IS NOT NULL)::int AS with_bar
      FROM cardapio_images`);
  } else {
    report.sources.cardapio_images = { skipped: 'missing_table' };
  }
  if (report.mediaAssetsTable) {
    await count('media_assets', `SELECT count(*)::int AS assets FROM media_assets WHERE deleted_at IS NULL`);
  } else {
    report.sources.media_assets = { assets: 0, missing_table: true };
  }
  return report;
}

async function main() {
  const { Pool } = require('pg');
  const { db, expectedDb } = requireAuditEnv();
  const pool = new Pool({ connectionString: db, max: 1 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const identity = await client.query('SELECT current_database() AS name');
    if (identity.rows[0].name !== expectedDb) throw new Error('Database mismatch');
    await client.query('SET LOCAL search_path TO meu_backup_db, public');
    const report = await collectAudit(client);
    await client.query('ROLLBACK');
    console.log(JSON.stringify({ mode: 'audit_read_only', database: expectedDb, ...report }, null, 2));
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* transação já encerrada */ }
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

module.exports = { requireAuditEnv, collectAudit, tableExists };
if (require.main === module) main().catch((err) => {
  console.error('Audit failed:', err.message);
  process.exitCode = 1;
});
