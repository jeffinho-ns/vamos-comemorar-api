'use strict';

/**
 * Procedimento SEPARADO de recovery em produção.
 * Não remove a trava MEDIA_RECOVERY_ENV=staging do script de staging.
 * Padrão: plano/dry-run. Apply exige plano aprovado, hash, confirmação e inventário real.
 * Não move, renomeia nem apaga arquivos. Não altera referências legadas.
 */

const fs = require('node:fs');
const { Pool } = require('pg');
const {
  plan,
  collectRecoveryInputs,
  applyReadyAssets,
  hashPlan,
  beginRun,
  completeRun,
  rollbackRun,
  loadRun,
} = require('../../services/establishmentMediaRecovery');
const { inventoryStorage, requireInventoryEnv } = require('../../services/establishmentMediaInventory');
const {
  assertValid,
  validateRunId,
  validateDatabaseName,
  validateBucketName,
  validatePlanHash,
  validateApproverEmail,
} = require('../../validators/mediaRecoveryValidator');

function requireProductionEnv(env = process.env, { apply = false, rollback = false, approve = false } = {}) {
  if (env.MEDIA_RECOVERY_ENV !== 'production') {
    throw new Error('Explicit production configuration required');
  }
  if (env.MEDIA_INVENTORY_MODE === 'mock' || env.MEDIA_RECOVERY_STORAGE === 'mock') {
    throw new Error('Production recovery refuses mocked inventory');
  }
  const db = env.MEDIA_PRODUCTION_DATABASE_URL;
  const expectedDb = assertValid(validateDatabaseName(env.MEDIA_PRODUCTION_DATABASE_NAME));
  const expectedBucket = assertValid(validateBucketName(env.MEDIA_PRODUCTION_BUCKET));
  if (!db) throw new Error('MEDIA_PRODUCTION_DATABASE_URL required');
  if (apply && env.MEDIA_RECOVERY_CONFIRM !== 'apply-production-approved') {
    throw new Error('Explicit production apply confirmation required');
  }
  if (rollback && env.MEDIA_RECOVERY_ROLLBACK_CONFIRM !== 'rollback-production-approved') {
    throw new Error('Explicit production rollback confirmation required');
  }
  if (approve && env.MEDIA_RECOVERY_APPROVE_CONFIRM !== 'approve-production-plan') {
    throw new Error('Explicit production plan approval confirmation required');
  }
  return { db, expectedDb, expectedBucket };
}

function readApprovedPlan(env) {
  if (!env.MEDIA_RECOVERY_PLAN_FILE) throw new Error('MEDIA_RECOVERY_PLAN_FILE required');
  const approved = JSON.parse(fs.readFileSync(env.MEDIA_RECOVERY_PLAN_FILE, 'utf8'));
  const planHash = assertValid(validatePlanHash(env.MEDIA_RECOVERY_PLAN_HASH || approved.planHash));
  if (approved.planHash !== planHash) throw new Error('Approved plan hash mismatch');
  if (approved.approved !== true) throw new Error('Plan is not approved');
  assertValid(validateApproverEmail(approved.approvedBy));
  return { approved, planHash };
}

async function withClient(env, flags, fn) {
  const { db, expectedDb, expectedBucket } = requireProductionEnv(env, flags);
  const pool = new Pool({ connectionString: db, max: 1 });
  const client = await pool.connect();
  try {
    return await fn(client, expectedDb, expectedBucket);
  } finally {
    client.release();
    await pool.end();
  }
}

async function buildLivePlan(client, env, expectedDb, expectedBucket) {
  requireInventoryEnv(env);
  const inventory = await inventoryStorage(env, []);
  if (inventory.mode === 'mock') throw new Error('Production recovery refuses mocked inventory');
  if (inventory.bucket !== expectedBucket) throw new Error('Bucket mismatch');
  const { houses, refs, existing } = await collectRecoveryInputs(client);
  const report = plan(
    houses,
    refs,
    new Set(inventory.objects),
    existing,
    inventory.bucket,
    env.MEDIA_LEGACY_PROXY_ORIGIN
  );
  const planHash = hashPlan({
    database: expectedDb,
    bucket: expectedBucket,
    ready: report.ready,
    pending: report.pending,
  });
  return { report, planHash, inventoryCount: inventory.objects.length };
}

async function main() {
  const env = process.env;
  const apply = process.argv.includes('--apply');
  const rollback = process.argv.includes('--rollback');
  const approve = process.argv.includes('--approve-plan');
  const validate = process.argv.includes('--validate');

  await withClient(env, { apply, rollback, approve }, async (client, expectedDb, expectedBucket) => {
    const mutating = apply || rollback;
    await client.query(mutating
      ? 'BEGIN ISOLATION LEVEL REPEATABLE READ'
      : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      const identity = await client.query('SELECT current_database() AS name');
      if (identity.rows[0].name !== expectedDb) throw new Error('Database mismatch');
      await client.query('SET LOCAL search_path TO meu_backup_db, public');

      if (rollback) {
        const runId = assertValid(validateRunId(env.MEDIA_RECOVERY_RUN_ID));
        const result = await rollbackRun(client, {
          runId,
          database: expectedDb,
          bucket: expectedBucket,
        });
        await client.query('COMMIT');
        console.log(JSON.stringify({ mode: 'production_rollback', ...result }, null, 2));
        return;
      }

      const live = await buildLivePlan(client, env, expectedDb, expectedBucket);

      if (approve) {
        const approvedBy = assertValid(validateApproverEmail(env.MEDIA_RECOVERY_APPROVED_BY));
        if (!env.MEDIA_RECOVERY_PLAN_FILE) throw new Error('MEDIA_RECOVERY_PLAN_FILE required');
        const payload = {
          approved: true,
          approvedBy,
          approvedAt: new Date().toISOString(),
          database: expectedDb,
          bucket: expectedBucket,
          planHash: live.planHash,
          ready: live.report.ready,
          pending: live.report.pending,
        };
        fs.writeFileSync(env.MEDIA_RECOVERY_PLAN_FILE, JSON.stringify(payload, null, 2));
        await client.query('ROLLBACK');
        console.log(JSON.stringify({ mode: 'production_plan_approved', planHash: live.planHash }, null, 2));
        return;
      }

      if (validate) {
        const runId = assertValid(validateRunId(env.MEDIA_RECOVERY_RUN_ID));
        const run = await loadRun(client, runId);
        await client.query('ROLLBACK');
        console.log(JSON.stringify({
          mode: 'production_validate',
          run,
          livePlanHash: live.planHash,
        }, null, 2));
        return;
      }

      if (!apply) {
        await client.query('ROLLBACK');
        console.log(JSON.stringify({
          mode: 'production_dry_run',
          database: expectedDb,
          bucket: expectedBucket,
          planHash: live.planHash,
          inventoryCount: live.inventoryCount,
          ...live.report,
        }, null, 2));
        return;
      }

      const runId = assertValid(validateRunId(env.MEDIA_RECOVERY_RUN_ID));
      const { approved, planHash } = readApprovedPlan(env);
      if (approved.database !== expectedDb || approved.bucket !== expectedBucket) {
        throw new Error('Approved plan target mismatch');
      }
      if (live.planHash !== planHash) throw new Error('Plan integrity check failed');

      await beginRun(client, {
        runId,
        database: expectedDb,
        bucket: expectedBucket,
        environment: 'production',
        planHash,
      });
      const inserted = await applyReadyAssets(client, live.report.ready, runId);
      await completeRun(client, runId, inserted);
      await client.query('COMMIT');
      console.log(JSON.stringify({
        mode: 'production_apply',
        runId,
        database: expectedDb,
        bucket: expectedBucket,
        planHash,
        inserted: inserted.length,
        insertedRows: inserted,
        pending: live.report.pending,
        summary: live.report.summary,
      }, null, 2));
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) { /* transação já encerrada */ }
      throw err;
    }
  });
}

module.exports = { requireProductionEnv, readApprovedPlan };
if (require.main === module) {
  main().catch((err) => {
    console.error('Production recovery failed:', err.message);
    process.exitCode = 1;
  });
}
