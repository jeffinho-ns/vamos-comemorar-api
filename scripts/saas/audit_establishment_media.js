'use strict';

/**
 * Auditoria READ-ONLY da galeria/acervo legado.
 * Não usa DATABASE_URL, não exige media_assets e não aplica recovery.
 * Falha se a configuração explícita de auditoria estiver ausente.
 */

const { Pool } = require('pg');
const { tableExists, collectAuditSummary } = require('../../services/establishmentMediaAudit');

function requireAuditEnv(env = process.env) {
  const db = env.MEDIA_AUDIT_DATABASE_URL;
  const expectedDb = env.MEDIA_AUDIT_DATABASE_NAME;
  if (!db || !expectedDb) {
    throw new Error('Configuração explícita de auditoria ausente (MEDIA_AUDIT_DATABASE_URL e MEDIA_AUDIT_DATABASE_NAME).');
  }
  if (env.DATABASE_URL && db === env.DATABASE_URL) {
    throw new Error('Auditoria recusa DATABASE_URL administrativo. Use MEDIA_AUDIT_DATABASE_URL de leitura.');
  }
  return { db, expectedDb };
}

async function collectAudit(client) {
  const detailed = await collectAuditSummary(client);
  return {
    houses: detailed.houses,
    mediaAssetsTable: detailed.mediaAssetsTable,
    sources: {
      ...detailed.sources,
      establishments: { establishments: detailed.houses },
      media_assets: detailed.mediaAssetsTable ? { present: true } : { assets: 0, missing_table: true },
      places: { present: true },
      cardapio_images: { present: true },
    },
    establishments: detailed.establishments,
    referencesByHouse: detailed.referencesByHouse,
    housesWithoutImages: (detailed.referencesByHouse || [])
      .filter((row) => row.references === 0)
      .map((row) => row.establishment_id),
  };
}

async function main() {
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
if (require.main === module) {
  main().catch((err) => {
    console.error('Audit failed:', err.message);
    process.exitCode = 1;
  });
}
