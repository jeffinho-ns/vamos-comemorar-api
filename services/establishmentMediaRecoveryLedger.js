'use strict';

const { createHash } = require('node:crypto');
const { queryOptional } = require('./establishmentMediaAudit');
const { assertValid, validateRunId, validateDatabaseName, validateBucketName } = require('../validators/mediaRecoveryValidator');

function stableReady(ready) {
  return [...(ready || [])]
    .map((item) => ({
      establishment_id: item.establishment_id,
      storage_path: item.storage_path,
      original_filename: item.original_filename || null,
    }))
    .sort((a, b) => String(a.establishment_id).localeCompare(String(b.establishment_id))
      || String(a.storage_path).localeCompare(String(b.storage_path)));
}

function hashPlan({ database, bucket, ready, pending }) {
  const payload = {
    database,
    bucket,
    ready: stableReady(ready),
    pending: [...(pending || [])].map((item) => ({
      reason: item.reason,
      source: item.source || null,
      source_id: item.source_id || null,
      candidates: item.candidates || [],
    })).sort((a, b) => String(a.reason).localeCompare(String(b.reason))
      || String(a.source || '').localeCompare(String(b.source || ''))
      || String(a.source_id || '').localeCompare(String(b.source_id || ''))),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

async function beginRun(client, { runId, database, bucket, environment, planHash }) {
  const id = assertValid(validateRunId(runId));
  const dbName = assertValid(validateDatabaseName(database));
  const bucketName = assertValid(validateBucketName(bucket));
  try {
    await client.query(
      `INSERT INTO media_recovery_runs
         (run_id, database_name, bucket, environment, status, plan_hash)
       VALUES ($1, $2, $3, $4, 'started', $5)`,
      [id, dbName, bucketName, environment, planHash]
    );
  } catch (err) {
    if (err && err.code === '23505') {
      throw new Error('Recovery run ID already used');
    }
    throw err;
  }
  return id;
}

async function completeRun(client, runId, inserted) {
  const id = assertValid(validateRunId(runId));
  for (const row of inserted || []) {
    await client.query(
      `INSERT INTO media_recovery_run_assets
         (run_id, media_asset_id, establishment_id, storage_path)
       VALUES ($1, $2, $3, $4)`,
      [id, row.id, row.establishment_id, row.storage_path]
    );
  }
  await client.query(
    `UPDATE media_recovery_runs
        SET status = 'committed',
            inserted_count = $2,
            committed_at = now()
      WHERE run_id = $1`,
    [id, (inserted || []).length]
  );
}

async function loadRun(client, runId) {
  const id = assertValid(validateRunId(runId));
  const rows = await queryOptional(
    client,
    `SELECT run_id, database_name, bucket, environment, status, plan_hash,
            inserted_count, created_at, committed_at, rolled_back_at
       FROM media_recovery_runs
      WHERE run_id = $1`,
    [id]
  );
  return rows && rows[0] ? rows[0] : null;
}

async function loadRunAssets(client, runId) {
  const id = assertValid(validateRunId(runId));
  const fromLedger = await queryOptional(
    client,
    `SELECT media_asset_id AS id, establishment_id, storage_path
       FROM media_recovery_run_assets
      WHERE run_id = $1
      ORDER BY media_asset_id`,
    [id]
  );
  if (fromLedger && fromLedger.length) return fromLedger;
  const fromAssets = await queryOptional(
    client,
    `SELECT id, establishment_id, storage_path
       FROM media_assets
      WHERE recovery_run_id = $1
      ORDER BY id`,
    [id]
  );
  return fromAssets || [];
}

async function rollbackRun(client, { runId, database, bucket }) {
  const id = assertValid(validateRunId(runId));
  const expectedDb = assertValid(validateDatabaseName(database));
  const expectedBucket = assertValid(validateBucketName(bucket));
  const run = await loadRun(client, id);
  if (!run) throw new Error('Recovery run not found');
  if (run.database_name !== expectedDb) throw new Error('Database mismatch');
  if (run.bucket !== expectedBucket) throw new Error('Bucket mismatch');
  if (run.status === 'rolled_back') return { runId: id, logicallyDeleted: 0, alreadyRolledBack: true };
  if (run.status !== 'committed') throw new Error('Recovery run is not committed');

  const inserted = await loadRunAssets(client, id);
  const ids = inserted.map((row) => row.id).filter(Boolean);
  let updated = 0;
  if (ids.length) {
    const result = await client.query(
      `UPDATE media_assets
          SET deleted_at = now()
        WHERE id = ANY($1::bigint[])
          AND recovery_run_id = $2
          AND deleted_at IS NULL
          AND uploaded_by_user_id IS NULL`,
      [ids, id]
    );
    updated = result.rowCount;
  }
  await client.query(
    `UPDATE media_recovery_runs
        SET status = 'rolled_back',
            rolled_back_at = now()
      WHERE run_id = $1
        AND status = 'committed'`,
    [id]
  );
  return { runId: id, logicallyDeleted: updated, alreadyRolledBack: false };
}

module.exports = {
  hashPlan,
  beginRun,
  completeRun,
  loadRun,
  loadRunAssets,
  rollbackRun,
};
