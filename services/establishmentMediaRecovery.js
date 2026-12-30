'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const {
  normalizeMediaReference,
  parseMediaArray,
} = require('./establishmentMediaNormalize');
const {
  collectReferences,
  loadHouses,
  loadCatalog,
  queryOptional,
} = require('./establishmentMediaAudit');
const { listBucketObjects, createMockBucket } = require('./establishmentMediaInventory');

function normalize(value, bucket, proxyOrigin) {
  return normalizeMediaReference(value, bucket, proxyOrigin);
}

function array(value) {
  return parseMediaArray(value);
}

function candidates(houses, id, kind) {
  if (id == null) return [];
  if (kind === 'organization') {
    return houses.filter((house) => house.organization_id != null && String(house.organization_id) === String(id));
  }
  if (kind === 'establishment') {
    return houses.filter((house) => String(house.id) === String(id));
  }
  return houses.filter((house) =>
    (house.legacy_bar_id != null && String(house.legacy_bar_id) === String(id)) ||
    (kind !== 'bar' && house.legacy_place_id != null && String(house.legacy_place_id) === String(id))
  );
}

function catalogKey(establishmentId, storagePath) {
  return String(establishmentId) + ':' + storagePath;
}

function plan(houses, refs, inventory, existing, bucket, origin) {
  const summary = houses.map((house) => ({
    organization_id: house.organization_id,
    establishment_id: house.id,
    name: house.name,
    ready: 0,
    existing: 0,
    pending: 0,
  }));
  const byId = new Map(summary.map((house) => [String(house.establishment_id), house]));
  const pending = [];
  const ready = [];
  const seen = new Set();
  const referenced = new Set();
  const occupied = new Set();
  const deleted = new Set();
  for (const asset of existing) {
    const key = catalogKey(asset.establishment_id, asset.storage_path);
    if (asset.deleted_at) deleted.add(key);
    else occupied.add(key);
  }

  for (const ref of refs) {
    const matches = candidates(houses, ref.legacy_id, ref.kind);
    const object = normalize(ref.value, bucket, origin);
    if (object) referenced.add(object);
    const house = matches.length === 1 ? matches[0] : null;
    let reason = ref.issue || (!house ? (matches.length ? 'ambiguous' : 'unmapped') : null);
    if (!reason && ref.kind !== 'bar' && ref.kind !== 'operational' && ref.kind !== 'establishment') {
      reason = 'event_source_review';
    }
    if (!reason && ref.kind === 'operational' && ref.organization_id == null) reason = 'event_source_review';
    if (!reason && ref.organization_id != null && String(ref.organization_id) !== String(house.organization_id)) {
      reason = 'organization_conflict';
    }
    if (!reason && !object) reason = 'external_or_unresolved_reference';
    if (!reason && object.startsWith('media/establishments/') && object.split('/')[2] !== String(house.id)) {
      reason = 'storage_owner_conflict';
    }
    if (!reason && !inventory.has(object)) reason = 'missing_storage_object';
    if (reason) {
      pending.push({ source: ref.source, source_id: ref.source_id, candidates: matches.map((item) => item.id), reason });
      for (const match of matches) byId.get(String(match.id)).pending += 1;
      continue;
    }
    const key = catalogKey(house.id, object);
    if (seen.has(key)) continue;
    seen.add(key);
    if (deleted.has(key)) {
      pending.push({ source: ref.source, source_id: ref.source_id, candidates: [house.id], reason: 'logically_deleted' });
      byId.get(String(house.id)).pending += 1;
      continue;
    }
    if (occupied.has(key)) {
      byId.get(String(house.id)).existing += 1;
      continue;
    }
    ready.push({
      establishment_id: house.id,
      storage_path: object,
      original_filename: path.posix.basename(object),
    });
    byId.get(String(house.id)).ready += 1;
  }

  const owners = new Map();
  for (const ref of refs) {
    const object = normalize(ref.value, bucket, origin);
    if (!object) continue;
    const matches = candidates(houses, ref.legacy_id, ref.kind);
    if (!owners.has(object)) owners.set(object, new Set());
    for (const house of matches) owners.get(object).add(String(house.organization_id));
  }
  // Existing catalog ownership is evidence too, including logically deleted assets.
  for (const asset of existing) {
    const house = houses.find(h => String(h.id) === String(asset.establishment_id));
    if (!owners.has(asset.storage_path)) owners.set(asset.storage_path, new Set());
    owners.get(asset.storage_path).add(house ? String(house.organization_id) : 'unknown-owner');
  }
  for (let i = ready.length - 1; i >= 0; i -= 1) {
    const asset = ready[i];
    if ((owners.get(asset.storage_path)?.size || 0) > 1 || owners.get(asset.storage_path)?.has('unknown-owner')) {
      ready.splice(i, 1);
      const row = byId.get(String(asset.establishment_id));
      row.ready -= 1;
      row.pending += 1;
      pending.push({ candidates: [asset.establishment_id], reason: 'cross_organization_reference' });
    }
  }
  return {
    summary,
    ready,
    pending,
    unreferencedCount: [...inventory].filter((item) => !referenced.has(item)).length,
  };
}

async function loadExistingAssets(client) {
  const rows = await queryOptional(client, 'SELECT establishment_id, storage_path, deleted_at FROM media_assets');
  if (rows) return rows;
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
  if (apply && env.MEDIA_RECOVERY_CONFIRM !== 'apply-staging-only') {
    throw new Error('Explicit staging apply confirmation required');
  }
  if (rollback && env.MEDIA_RECOVERY_ROLLBACK_CONFIRM !== 'rollback-staging-only') {
    throw new Error('Explicit staging rollback confirmation required');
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
  const refs = await collectReferences(client);
  const existing = await loadExistingAssets(client);
  return { houses, refs, existing };
}

async function applyReadyAssets(client, ready, runId) {
  const inserted = [];
  for (const asset of ready) {
    const result = await client.query(
      `INSERT INTO media_assets (establishment_id, storage_path, original_filename, recovery_run_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (establishment_id, storage_path) DO NOTHING
       RETURNING id, establishment_id, storage_path`,
      [asset.establishment_id, asset.storage_path, asset.original_filename, runId]
    );
    if (result.rowCount) inserted.push({ ...result.rows[0], recovery_run_id: runId });
  }
  return inserted;
}

async function rollbackInserted(client, inserted, runId) {
  if (!runId) throw new Error('Recovery run ID required');
  const ids = inserted.map((row) => row.id).filter(Boolean);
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
};
