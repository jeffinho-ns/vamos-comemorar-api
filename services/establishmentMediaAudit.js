'use strict';

const { classifyMediaReference, parseMediaArray, findVariantGroups } = require('./establishmentMediaNormalize');
const { classifyOwnership, mapCandidates } = require('./establishmentMediaOwnership');

async function tableExists(client, name) {
  const { rows } = await client.query('SELECT to_regclass($1) AS oid', [name]);
  return Boolean(rows[0] && rows[0].oid);
}

async function hasTable(client, name) {
  return (await tableExists(client, name)) || (await tableExists(client, 'meu_backup_db.' + name));
}

async function queryOptional(client, sql, params) {
  await client.query('SAVEPOINT media_audit_optional');
  try {
    const result = await client.query(sql, params);
    await client.query('RELEASE SAVEPOINT media_audit_optional');
    return result.rows;
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT media_audit_optional');
    if (err && (err.code === '42P01' || err.code === '42703')) return null;
    throw err;
  }
}

function pushRef(refs, row) {
  const value = row.value;
  if (row.issue || (typeof value === 'string' && value.trim() && !/^(null|undefined)$/i.test(value.trim()))) {
    refs.push(row);
  }
}

async function loadHouses(client) {
  const rows = await queryOptional(
    client,
    `SELECT e.id, e.organization_id, e.name, e.legacy_bar_id, e.legacy_place_id,
            o.name AS organization_name
       FROM establishments e
       LEFT JOIN organizations o ON o.id = e.organization_id
      ORDER BY e.organization_id, e.id`
  );
  if (rows) return rows;
  return (await queryOptional(
    client,
    `SELECT id, organization_id, name, legacy_bar_id, legacy_place_id, NULL::text AS organization_name
       FROM establishments ORDER BY organization_id, id`
  )) || [];
}

async function collectReferences(client) {
  const refs = [];
  const add = (partial) => pushRef(refs, partial);

  const menu = await queryOptional(client, 'SELECT to_jsonb(m) AS data FROM menu_items m');
  for (const { data: row } of menu || []) {
    if (row.deleted_at) continue;
    add({
      source: 'menu_item', source_id: row.id, legacy_id: row.barid, kind: 'bar',
      value: row.imageurl, organization_id: row.organization_id, deleted: false,
    });
  }

  const bars = await queryOptional(client, 'SELECT to_jsonb(b) AS data FROM bars b');
  for (const { data: row } of bars || []) {
    for (const key of ['logourl', 'coverimageurl', 'popupimageurl']) {
      add({ source: 'bar_' + key, source_id: row.id, legacy_id: row.id, kind: 'bar', value: row[key] });
    }
    for (const key of ['coverimages', 'partner_logos', 'ad_images']) {
      const values = parseMediaArray(row[key]);
      if (row[key] != null && !values) {
        add({ source: 'bar_' + key, source_id: row.id, legacy_id: row.id, kind: 'bar', value: null, issue: 'invalid_array' });
      } else {
        for (const item of values || []) {
          const value = typeof item === 'string' ? item : item && item.url;
          add({
            source: 'bar_' + key, source_id: row.id, legacy_id: row.id, kind: 'bar',
            value, issue: typeof value === 'string' && value.trim() ? null : 'invalid_entry',
          });
        }
      }
    }
  }

  const events = await queryOptional(client, 'SELECT to_jsonb(e) AS data FROM eventos e');
  for (const { data: row } of events || []) {
    for (const key of ['imagem_do_evento', 'imagem_do_combo']) {
      add({
        source: key, source_id: row.id, legacy_id: row.id_place, kind: 'place',
        value: row[key], organization_id: row.organization_id,
      });
    }
  }

  const executive = await queryOptional(client, 'SELECT to_jsonb(e) AS data FROM executive_events e');
  for (const { data: row } of executive || []) {
    for (const key of ['logo_url', 'cover_image_url']) {
      add({
        source: 'executive_' + key,
        source_id: row.id,
        legacy_id: row.establishment_id,
        kind: 'executive',
        value: row[key],
        organization_id: row.organization_id,
      });
    }
  }

  const places = await queryOptional(client, 'SELECT to_jsonb(p) AS data FROM places p');
  const placeOrg = new Map();
  for (const { data: row } of places || []) {
    if (row && row.id != null) placeOrg.set(String(row.id), row.organization_id);
    add({
      source: 'place_logo', source_id: row.id, legacy_id: row.id, kind: 'place',
      value: row.logo, organization_id: row.organization_id,
    });
  }

  const photos = await queryOptional(client, 'SELECT to_jsonb(ph) AS data FROM photos ph');
  for (const { data: row } of photos || []) {
    const organizationId = row.organization_id != null
      ? row.organization_id
      : placeOrg.get(String(row.place_id));
    add({
      source: 'place_photo', source_id: row.id, legacy_id: row.place_id, kind: 'place',
      value: row.photo || row.url, organization_id: organizationId,
    });
  }

  const establishments = await queryOptional(client, 'SELECT to_jsonb(e) AS data FROM establishments e');
  for (const { data: row } of establishments || []) {
    for (const key of ['logo', 'logourl', 'coverimageurl', 'cover_image_url', 'popupimageurl']) {
      add({
        source: 'establishment_' + key, source_id: row.id, legacy_id: row.id, kind: 'establishment',
        value: row[key], organization_id: row.organization_id,
      });
    }
    for (const key of ['coverimages', 'partner_logos', 'ad_images']) {
      const values = parseMediaArray(row[key]);
      if (row[key] != null && !values) {
        add({
          source: 'establishment_' + key, source_id: row.id, legacy_id: row.id, kind: 'establishment',
          value: null, issue: 'invalid_array', organization_id: row.organization_id,
        });
      } else {
        for (const item of values || []) {
          const value = typeof item === 'string' ? item : item && item.url;
          add({
            source: 'establishment_' + key, source_id: row.id, legacy_id: row.id, kind: 'establishment',
            value, organization_id: row.organization_id,
            issue: typeof value === 'string' && value.trim() ? null : 'invalid_entry',
          });
        }
      }
    }
  }

  const images = await queryOptional(client, 'SELECT to_jsonb(ci) AS data FROM cardapio_images ci');
  for (const { data: row } of images || []) {
    const value = row.filename || row.url;
    if (row.bar_id != null) {
      add({ source: 'cardapio_image', source_id: row.id, legacy_id: row.bar_id, kind: 'bar', value, organization_id: row.organization_id });
    } else if (row.organization_id != null) {
      add({ source: 'cardapio_image', source_id: row.id, legacy_id: row.organization_id, kind: 'organization', value, organization_id: row.organization_id });
    } else {
      add({ source: 'cardapio_image', source_id: row.id, legacy_id: null, kind: 'bar', value, issue: 'unmapped' });
    }
  }

  return refs;
}

async function loadCatalog(client) {
  const rows = await queryOptional(
    client,
    'SELECT id, establishment_id, storage_path, deleted_at FROM media_assets'
  );
  return rows || [];
}

function emptyHouseReport(house) {
  return {
    organization_id: house.organization_id,
    organization_name: house.organization_name || null,
    establishment_id: house.id,
    canonical_id: house.id,
    establishment_name: house.name,
    legacy_place_id: house.legacy_place_id == null ? null : house.legacy_place_id,
    legacy_bar_id: house.legacy_bar_id == null ? null : house.legacy_bar_id,
    references: 0,
    identified: 0,
    existing: 0,
    recoverable: 0,
    already_catalogued: 0,
    duplicates: 0,
    missing_files: 0,
    external_references: 0,
    unconfirmed_owner: 0,
    unowned: 0,
    organization_conflicts: 0,
    ambiguous: 0,
    variants: 0,
    logically_deleted: 0,
  };
}

function buildIntegratedReport({ houses, refs, inventory, catalog, bucket, proxyOrigin }) {
  const byId = new Map(houses.map((house) => [String(house.id), emptyHouseReport(house)]));
  const referenced = new Set();
  const seen = new Map();
  const owners = new Map();
  const classifiedRefs = [];

  for (const ref of refs) {
    const ownership = classifyOwnership({ houses, ref });
    const matches = ownership.matches;
    const classified = classifyMediaReference(ref.value, bucket, proxyOrigin);
    if (classified.path) referenced.add(classified.path);
    const house = ownership.house;
    let status = ownership.reason || null;
    if (status === 'unmapped') status = 'unconfirmed_owner';
    if (status === 'event_source_review') status = 'unconfirmed_owner';
    if (status === 'organization_conflict' || status === 'storage_owner_conflict') status = 'organization_conflicts';
    if (!status && classified.kind === 'external') status = 'external_references';
    if (!status && classified.kind !== 'storage') status = classified.kind === 'ambiguous' ? 'ambiguous' : 'external_references';
    if (!status && classified.path && classified.path.startsWith('media/establishments/') &&
        classified.path.split('/')[2] !== String(house.id)) status = 'organization_conflicts';
    if (!status && classified.path && inventory && !inventory.has(classified.path)) status = 'missing_files';
    if (!status && house && classified.path) {
      const key = String(house.id) + ':' + classified.path;
      seen.set(key, (seen.get(key) || 0) + 1);
      if (!owners.has(classified.path)) owners.set(classified.path, new Set());
      owners.get(classified.path).add(String(house.organization_id));
    }
    classifiedRefs.push({ ref, matches, classified, house, status });
  }

  const catalogActive = new Set();
  const catalogDeleted = new Set();
  for (const row of catalog) {
    const key = String(row.establishment_id) + ':' + row.storage_path;
    if (row.deleted_at) catalogDeleted.add(key);
    else catalogActive.add(key);
    const house = houses.find((item) => String(item.id) === String(row.establishment_id));
    if (!owners.has(row.storage_path)) owners.set(row.storage_path, new Set());
    owners.get(row.storage_path).add(house ? String(house.organization_id) : 'unknown-owner');
  }

  for (const item of classifiedRefs) {
    const targets = item.house ? [item.house] : item.matches;
    for (const house of targets) {
      const report = byId.get(String(house.id));
      if (!report) continue;
      report.references += 1;
      if (item.status === 'ambiguous') report.ambiguous += 1;
      else if (item.status === 'unconfirmed_owner') {
        report.unconfirmed_owner += 1;
        report.unowned += 1;
      } else if (item.status === 'external_references') report.external_references += 1;
      else if (item.status === 'organization_conflicts') report.organization_conflicts += 1;
      else if (item.status === 'missing_files') report.missing_files += 1;
      else if (item.classified.path) {
        report.identified += 1;
        const key = String(house.id) + ':' + item.classified.path;
        const ownerSet = owners.get(item.classified.path);
        const ownerConflict = ownerSet && (ownerSet.size > 1 || ownerSet.has('unknown-owner'));
        if (ownerConflict) report.organization_conflicts += 1;
        else if (catalogDeleted.has(key)) report.logically_deleted += 1;
        else if (catalogActive.has(key)) report.already_catalogued += 1;
        else if (inventory && inventory.has(item.classified.path)) report.recoverable += 1;
        if ((seen.get(key) || 0) > 1) report.duplicates += 1;
        if (inventory && inventory.has(item.classified.path)) report.existing += 1;
      }
    }
  }

  for (const [path, orgIds] of owners.entries()) {
    if (orgIds.size <= 1) continue;
    for (const item of classifiedRefs) {
      if (item.classified.path !== path || !item.house) continue;
      const report = byId.get(String(item.house.id));
      if (report) report.organization_conflicts += 1;
    }
  }

  const variants = findVariantGroups([...(inventory || []), ...referenced]);
  for (const group of variants) {
    const housesSeen = new Set();
    for (const item of classifiedRefs) {
      if (!item.house || !group.members.includes(item.classified.path)) continue;
      housesSeen.add(String(item.house.id));
    }
    for (const houseId of housesSeen) byId.get(houseId).variants += 1;
  }

  const housesWithoutImages = [...byId.values()].filter((row) => row.references === 0);
  return {
    houses: [...byId.values()],
    housesWithoutImages: housesWithoutImages.map((row) => row.establishment_id),
    unreferencedObjects: inventory ? [...inventory].filter((path) => !referenced.has(path)).sort() : [],
    variants,
    catalogWithoutMediaAssetsTable: catalog.length === 0,
  };
}

async function collectAuditSummary(client) {
  const report = {
    houses: 0,
    mediaAssetsTable: await hasTable(client, 'media_assets'),
    sources: {},
    establishments: [],
  };
  const houses = await loadHouses(client);
  report.houses = houses.length;
  report.establishments = houses.map((house) => ({
    id: house.id,
    canonical_id: house.id,
    organization_id: house.organization_id,
    organization_name: house.organization_name,
    name: house.name,
    establishment_name: house.name,
    legacy_bar_id: house.legacy_bar_id,
    legacy_place_id: house.legacy_place_id,
  }));
  const refs = await collectReferences(client);
  const counts = new Map(houses.map((house) => [String(house.id), 0]));
  for (const ref of refs) {
    const ownership = classifyOwnership({ houses, ref });
    if (ownership.house) counts.set(String(ownership.house.id), (counts.get(String(ownership.house.id)) || 0) + 1);
  }
  report.referencesByHouse = houses.map((house) => ({
    establishment_id: house.id,
    organization_id: house.organization_id,
    name: house.name,
    references: counts.get(String(house.id)) || 0,
  }));
  report.sources.references = refs.length;
  report.sources.houses_without_images = report.referencesByHouse.filter((row) => row.references === 0).length;
  report.mediaAssetsTable = await hasTable(client, 'media_assets');
  return report;
}

module.exports = {
  tableExists,
  hasTable,
  queryOptional,
  loadHouses,
  collectReferences,
  loadCatalog,
  collectAuditSummary,
  buildIntegratedReport,
  mapCandidates,
};
