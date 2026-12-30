'use strict';

/**
 * Lista órfãos de upload. Somente leitura por padrão.
 * Não apaga objetos no Firebase e não altera media_assets.
 */

const { Pool } = require('pg');
const { listOrphanUploads } = require('../../services/establishmentMediaOrphans');
const { requireAuditEnv } = require('./audit_establishment_media');

async function main() {
  const { db, expectedDb } = requireAuditEnv();
  const pool = new Pool({ connectionString: db, max: 1 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const identity = await client.query('SELECT current_database() AS name');
    if (identity.rows[0].name !== expectedDb) throw new Error('Database mismatch');
    await client.query('SET LOCAL search_path TO meu_backup_db, public');
    const orphans = await listOrphanUploads(client, {
      status: process.env.MEDIA_ORPHAN_STATUS || undefined,
    });
    await client.query('ROLLBACK');
    console.log(JSON.stringify({
      mode: 'orphan_reconcile_read_only',
      database: expectedDb,
      count: orphans.length,
      orphans,
      note: 'Nenhum objeto Firebase foi apagado. Confirmação incerta permanece para revisão humana.',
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
    console.error('Orphan reconcile failed:', err.message);
    process.exitCode = 1;
  });
}

module.exports = { requireAuditEnv };
