'use strict';

/**
 * Cruza PostgreSQL e inventário de storage. Somente leitura.
 */

const fs = require('node:fs');
const { Pool } = require('pg');
const { requireAuditEnv } = require('./audit_establishment_media');
const { inventoryStorage } = require('../../services/establishmentMediaInventory');
const {
  loadHouses,
  collectReferences,
  loadCatalog,
  buildIntegratedReport,
} = require('../../services/establishmentMediaAudit');

async function main() {
  const env = process.env;
  const { db, expectedDb } = requireAuditEnv(env);
  let mockObjects = [];
  if (env.MEDIA_INVENTORY_MODE === 'mock' && env.MEDIA_MOCK_INVENTORY_FILE) {
    const parsed = JSON.parse(fs.readFileSync(env.MEDIA_MOCK_INVENTORY_FILE, 'utf8'));
    mockObjects = Array.isArray(parsed) ? parsed : parsed.objects || [];
  }
  const inventory = await inventoryStorage(env, mockObjects);
  const pool = new Pool({ connectionString: db, max: 1 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const identity = await client.query('SELECT current_database() AS name');
    if (identity.rows[0].name !== expectedDb) throw new Error('Database mismatch');
    await client.query('SET LOCAL search_path TO meu_backup_db, public');
    const houses = await loadHouses(client);
    const refs = await collectReferences(client);
    const catalog = await loadCatalog(client);
    const report = buildIntegratedReport({
      houses,
      refs,
      inventory: new Set(inventory.objects),
      catalog,
      bucket: inventory.bucket,
      proxyOrigin: env.MEDIA_LEGACY_PROXY_ORIGIN,
    });
    await client.query('ROLLBACK');
    console.log(JSON.stringify({
      mode: 'integrated_audit_read_only',
      database: expectedDb,
      bucket: inventory.bucket,
      inventoryCount: inventory.count,
      ...report,
    }, null, 2));
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* transação já encerrada */ }
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Integrated audit failed:', err.message);
    process.exitCode = 1;
  });
}
