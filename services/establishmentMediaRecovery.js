'use strict';

const { randomUUID } = require('node:crypto');
const {
  normalizeMediaReference,
  parseMediaArray,
} = require('./establishmentMediaNormalize');
const {
  loadHouses,
  queryOptional,
} = require('./establishmentMediaAudit');
const { mapCandidates } = require('./establishmentMediaOwnership');
const { plan } = require('./establishmentMediaRecoveryPlan');
const { listBucketObjects, createMockBucket } = require('./establishmentMediaInventory');
const {
  hashPlan,
  beginRun,
  completeRun,
  rollbackRun,
  loadRun,
  loadRunAssets,
} = require('./establishmentMediaRecoveryLedger');
const {
  assertValid,
  validateRunId,
  validateDatabaseName,
  validateBucketName,
} = require('../validators/mediaRecoveryValidator');

function normalize(value, bucket, proxyOrigin) {
  return normalizeMediaReference(value, bucket, proxyOrigin);
}

function array(value) {
  return parseMediaArray(value);
}

function candidates(houses, id, kind) {
  return mapCandidates(houses, { legacy_id: id, kind });
}

async function loadExistingAssets(client) {
  const rows = await queryOptional(
    client,
    'SELECT establishment_id, storage_path, deleted_at, recovery_run_id, uploaded_by_user_id FROM media_assets'
  );
  if (rows) return rows;
  const withDeleted = await queryOptional(client, 'SELECT establishment_id, storage_path, deleted_at FROM media_assets');
  if (withDeleted) return withDeleted;
  const fallback = await queryOptional(client, 'SELECT establishment_id, storage_path FROM media_assets');
  return fallback || [];
}

function requireRecoveryEnv(env = process.env, { apply = false, rollback = false } = {}) {
  const db = env.MEDIA_STAGING_DATABASE_URL;
  const expectedDb = env.MEDIA_STAGING_DATABASE_NAME;
  const expectedBucket = env.MEDIA_STAGING_BUCKET;
  if (!db || !expectedDb || !expectedBucket || env.MEDIA_RECOVERY_ENV !== 'staging') {
    throw new Error('Explicit staging configuration required');
  }
  assertValid(validateDatabaseName(expectedDb));
  assertValid(validateBucketName(expectedBucket));
  if (apply && env.MEDIA_RECOVERY_CONFIRM !== 'apply-staging-only') {
    throw new Error('Explicit staging apply confirmation required');
  }
  if (rollback && env.MEDIA_RECOVERY_ROLLBACK_CONFIRM !== 'rollback-staging-only') {
    throw new Error('Explicit staging rollback confirmation required');
  }
  if ((apply || rollback) && env.MEDIA_RECOVERY_RUN_ID) {
    assertValid(validateRunId(env.MEDIA_RECOVERY_RUN_ID));
  }
  if (rollback && !env.MEDIA_RECOVERY_RUN_ID) {
    throw new Error('MEDIA_RECOVERY_RUN_ID required for rollback');
  }
  return { db, expectedDb, expectedBucket };
}

async function inventoryFromEnv(env, mockObjects) {
  if (env.MEDIA_INVENTORY_MODE === 'mock' || env.MEDIA_RECOVERY_STORAGE === 'mock') {
    const bucket = createMockBucket(mockObjects, env.MEDIA_STAGING_BUCKET || 'mock-bucket');
    const objects = await listBucketObjects(bucket);
    return { name: bucket.name, objects: new Set(objects) };
  }
  const { inventoryStorage } = require('./establishmentMediaInventory');
  const report = await inventoryStorage(env, []);
  return { name: report.bucket, objects: new Set(report.objects) };
}

async function collectRecoveryInputs(client) {
  const houses = await loadHouses(client);
  const { collectReferences } = require('./establishmentMediaAudit');
  const refs = await collectReferences(client);
  const existing = await loadExistingAssets(client);
  return { houses, refs, existing };
}

async function applyReadyAssets(client, ready, runId) {
  const id = assertValid(validateRunId(runId));
  const inserted = [];
  for (const asset of ready) {
    const result = await client.query(
      `INSERT INTO media_assets (establishment_id, storage_path, original_filename, recovery_run_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (establishment_id, storage_path) DO NOTHING
       RETURNING id, establishment_id, storage_path`,
      [asset.establishment_id, asset.storage_path, asset.original_filename, id]
    );
    if (result.rowCount) inserted.push({ ...result.rows[0], recovery_run_id: id });
  }
  return inserted;
}

async function rollbackInserted(client, inserted, runId) {
  if (!runId) throw new Error('Recovery run ID required');
  let rows = inserted || [];
  let ids = rows.map((row) => row.id).filter(Boolean);
  if (!ids.length) {
    rows = await loadRunAssets(client, runId);
    ids = rows.map((row) => row.id).filter(Boolean);
  }
  if (!ids.length) return 0;
  const result = await client.query(
    `UPDATE media_assets
        SET deleted_at = now()
      WHERE id = ANY($1::bigint[])
        AND recovery_run_id = $2
        AND deleted_at IS NULL
        AND uploaded_by_user_id IS NULL`,
    [ids, runId]
  );
  return result.rowCount;
}

function newRunId() {
  return 'media-recovery-' + randomUUID();
}

module.exports = {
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
  hashPlan,
  beginRun,
  completeRun,
  rollbackRun,
  loadRun,
  loadRunAssets,
};
