'use strict';

const path = require('node:path');
const { normalizeMediaReference } = require('./establishmentMediaNormalize');
const { classifyOwnership } = require('./establishmentMediaOwnership');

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
    const ownership = classifyOwnership({ houses, ref });
    const matches = ownership.matches;
    const object = normalizeMediaReference(ref.value, bucket, origin);
    if (object) referenced.add(object);
    const house = ownership.house;
    let reason = ownership.reason;
    if (!reason && !object) reason = 'external_or_unresolved_reference';
    if (!reason && object.startsWith('media/establishments/') && object.split('/')[2] !== String(house.id)) {
      reason = 'storage_owner_conflict';
    }
    if (!reason && !inventory.has(object)) reason = 'missing_storage_object';
    if (reason) {
      pending.push({
        source: ref.source,
        source_id: ref.source_id,
        candidates: matches.map((item) => item.id),
        reason,
      });
      for (const match of matches) {
        const row = byId.get(String(match.id));
        if (row) row.pending += 1;
      }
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
    const object = normalizeMediaReference(ref.value, bucket, origin);
    if (!object) continue;
    const matches = classifyOwnership({ houses, ref }).matches;
    if (!owners.has(object)) owners.set(object, new Set());
    for (const house of matches) owners.get(object).add(String(house.organization_id));
  }
  for (const asset of existing) {
    const house = houses.find((item) => String(item.id) === String(asset.establishment_id));
    if (!owners.has(asset.storage_path)) owners.set(asset.storage_path, new Set());
    owners.get(asset.storage_path).add(house ? String(house.organization_id) : 'unknown-owner');
  }
  for (let i = ready.length - 1; i >= 0; i -= 1) {
    const asset = ready[i];
    const ownerSet = owners.get(asset.storage_path);
    if ((ownerSet && ownerSet.size > 1) || (ownerSet && ownerSet.has('unknown-owner'))) {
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

module.exports = { plan, catalogKey };
