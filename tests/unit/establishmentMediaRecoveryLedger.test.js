'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { hashPlan, beginRun, rollbackRun } = require('../../services/establishmentMediaRecoveryLedger');
const { requireRecoveryEnv } = require('../../services/establishmentMediaRecovery');

function memoryClient() {
  const runs = new Map();
  const assets = [];
  return {
    runs,
    assets,
    async query(sql, params = []) {
      const text = String(sql);
      if (text.includes('SAVEPOINT') || text.includes('RELEASE SAVEPOINT') || text.includes('ROLLBACK TO SAVEPOINT')) {
        return { rows: [] };
      }
      if (text.includes('INSERT INTO media_recovery_runs')) {
        if (runs.has(params[0])) {
          const err = new Error('duplicate');
          err.code = '23505';
          throw err;
        }
        runs.set(params[0], {
          run_id: params[0],
          database_name: params[1],
          bucket: params[2],
          environment: params[3],
          status: 'started',
          plan_hash: params[4],
        });
        return { rows: [], rowCount: 1 };
      }
      if (text.includes('FROM media_recovery_runs')) {
        const row = runs.get(params[0]);
        return { rows: row ? [row] : [] };
      }
      if (text.includes('FROM media_recovery_run_assets')) return { rows: [] };
      if (text.includes('FROM media_assets')) return { rows: assets.filter((row) => row.recovery_run_id === params[0]) };
      return { rows: [], rowCount: 0 };
    },
  };
}

test('plan hash is stable for the same ready set', () => {
  const ready = [
    { establishment_id: 2, storage_path: 'b.webp', original_filename: 'b.webp' },
    { establishment_id: 1, storage_path: 'a.webp', original_filename: 'a.webp' },
  ];
  const first = hashPlan({ database: 'staging', bucket: 'bucket', ready, pending: [] });
  const second = hashPlan({ database: 'staging', bucket: 'bucket', ready: [...ready].reverse(), pending: [] });
  assert.equal(first, second);
  assert.equal(first.length, 64);
});

test('run id cannot be reused', async () => {
  const client = memoryClient();
  await beginRun(client, {
    runId: 'media-recovery-aaaa1111',
    database: 'stagingdb',
    bucket: 'staging-bucket',
    environment: 'staging',
    planHash: 'a'.repeat(64),
  });
  await assert.rejects(() => beginRun(client, {
    runId: 'media-recovery-aaaa1111',
    database: 'stagingdb',
    bucket: 'staging-bucket',
    environment: 'staging',
    planHash: 'a'.repeat(64),
  }), /already used/);
});

test('rollback with wrong run id fails', async () => {
  const client = memoryClient();
  await assert.rejects(() => rollbackRun(client, {
    runId: 'media-recovery-missing1',
    database: 'stagingdb',
    bucket: 'staging-bucket',
  }), /not found/);
});

test('staging apply path still requires staging lock', () => {
  assert.throws(() => requireRecoveryEnv({
    MEDIA_STAGING_DATABASE_URL: 'postgresql://local',
    MEDIA_STAGING_DATABASE_NAME: 'stagingdb',
    MEDIA_STAGING_BUCKET: 'staging-bucket',
    MEDIA_RECOVERY_ENV: 'production',
    MEDIA_RECOVERY_CONFIRM: 'apply-staging-only',
  }, { apply: true }), /staging configuration required/);
});
