'use strict';

/**
 * Recovery da galeria, separado em fases:
 * 1) auditoria read-only (outro script)
 * 2) plano / dry-run (padrão)
 * 3) aplicação autorizada (--apply)
 * 4) validação
 * 5) rollback lógico da execução
 *
 * Nunca usa DATABASE_URL. Nunca remove a trava MEDIA_RECOVERY_ENV=staging.
 */

const fs = require('node:fs');
const { Pool } = require('pg');
const {
  normalize,
  array,
  candidates,
  plan,
  queryOptional,
  loadExistingAssets,
  requireRecoveryEnv,
  inventoryFromEnv,
  collectRecoveryInputs,
  applyReadyAssets,
  rollbackInserted,
  newRunId,
} = require('../../services/establishmentMediaRecovery');

function readMockObjects(env = process.env) {
  if (!env.MEDIA_MOCK_INVENTORY_FILE) return [];
  const parsed = JSON.parse(fs.readFileSync(env.MEDIA_MOCK_INVENTORY_FILE, 'utf8'));
  return Array.isArray(parsed) ? parsed : parsed.objects || [];
}

async function withClient(env, apply, fn) {
  const { db, expectedDb, expectedBucket } = requireRecoveryEnv(env, {
    apply,
    rollback: process.argv.includes('--rollback'),
  });
  const pool = new Pool({ connectionString: db, max: 1 });
  const client = await pool.connect();
  try {
    return await fn(client, expectedDb, expectedBucket);
  } finally {
    client.release();
    await pool.end();
  }
}

async function main() {
  const apply = process.argv.includes('--apply');
  const rollback = process.argv.includes('--rollback');
  const env = process.env;
  const runId = env.MEDIA_RECOVERY_RUN_ID || newRunId();

  await withClient(env, apply, async (client, expectedDb, expectedBucket) => {
    await client.query(apply || rollback ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const identity = await client.query('SELECT current_database() AS name');
    if (identity.rows[0].name !== expectedDb) throw new Error('Database mismatch');
    await client.query('SET LOCAL search_path TO meu_backup_db, public');

    if (rollback) {
      if (!env.MEDIA_RECOVERY_LEDGER) throw new Error('MEDIA_RECOVERY_LEDGER ausente');
      const ledger = JSON.parse(fs.readFileSync(env.MEDIA_RECOVERY_LEDGER, 'utf8'));
      if (!Array.isArray(ledger.inserted) || !ledger.inserted.length) {
        throw new Error('Ledger de recovery vazio ou inválido');
      }
      const updated = await rollbackInserted(client, ledger.inserted);
      await client.query('COMMIT');
      console.log(JSON.stringify({ mode: 'rollback', runId: ledger.runId, logicallyDeleted: updated }, null, 2));
      return;
    }

    const { houses, refs, existing } = await collectRecoveryInputs(client);
    const inventory = await inventoryFromEnv(env, readMockObjects(env));
    if (inventory.name !== expectedBucket) throw new Error('Bucket mismatch');
    const report = plan(houses, refs, inventory.objects, existing, inventory.name, env.MEDIA_LEGACY_PROXY_ORIGIN);
    let inserted = [];
    if (apply) inserted = await applyReadyAssets(client, report.ready, runId);
    await client.query(apply ? 'COMMIT' : 'ROLLBACK');

    const output = {
      mode: apply ? 'staging_apply' : 'dry_run',
      runId,
      database: expectedDb,
      bucket: expectedBucket,
      inventoryCount: inventory.objects.size,
      inserted: inserted.length,
      insertedRows: inserted,
      ...report,
    };
    if (apply && env.MEDIA_RECOVERY_LEDGER && inserted.length) {
      fs.writeFileSync(env.MEDIA_RECOVERY_LEDGER, JSON.stringify({ runId, inserted }, null, 2));
    }
    console.log(JSON.stringify(output, null, 2));
  });
}

module.exports = {
  normalize,
  array,
  candidates,
  plan,
  queryOptional,
  loadExistingAssets,
};
if (require.main === module) {
  main().catch((err) => {
    console.error('Recovery failed:', err.message);
    process.exitCode = 1;
  });
}
