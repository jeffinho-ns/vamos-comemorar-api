'use strict';
const path = require('node:path');
const IMAGE = /\.(jpg|jpeg|png|webp|gif|avif)$/i;
function normalize(value, bucket, proxyOrigin) {
  if (typeof value !== 'string') return null;
  let s = value.trim();
  try {
    if (/^https?:\/\//i.test(s)) {
      const u = new URL(s);
      const prefix = '/v0/b/' + bucket + '/o/';
      if (u.hostname === 'firebasestorage.googleapis.com' && u.pathname.startsWith(prefix)) s = decodeURIComponent(u.pathname.slice(prefix.length));
      else if (u.origin === proxyOrigin && u.pathname.startsWith('/public/images/')) s = decodeURIComponent(u.pathname.slice('/public/images/'.length));
      else return null; // External FTP/Cloudinary/other bucket: manual review, never guess by basename.
    } else if (s.startsWith('gs://' + bucket + '/')) s = s.slice(bucket.length + 6);
    if (!/^(cardapio\/|events\/|cardapio-agilizaiapp\/|media\/establishments\/|places\/|executive-events\/)/.test(s) ||
        /[?#\\\x00-\x1f]/.test(s) || s.split('/').some(p => !p || p === '.' || p === '..') || !IMAGE.test(s)) return null;
    return s;
  } catch (_) { return null; }
}
function array(value) {
  if (value == null) return [];
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch (_) { return null; } }
  return Array.isArray(value) ? value : null;
}
function candidates(houses, id, kind) {
  if (id == null) return [];
  if (kind === 'organization') {
    return houses.filter(h => h.organization_id != null && String(h.organization_id) === String(id));
  }
  if (kind === 'establishment') {
    return houses.filter(h => String(h.id) === String(id));
  }
  return houses.filter(h => (h.legacy_bar_id != null && String(h.legacy_bar_id) === String(id)) ||
    (kind !== 'bar' && h.legacy_place_id != null && String(h.legacy_place_id) === String(id)));
}

async function queryOptional(client, sql, params) {
  await client.query('SAVEPOINT media_optional');
  try {
    const result = await client.query(sql, params);
    await client.query('RELEASE SAVEPOINT media_optional');
    return result.rows;
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT media_optional');
    if (err && (err.code === '42P01' || err.code === '42703')) return null;
    throw err;
  }
}

async function loadExistingAssets(client) {
  const rows = await queryOptional(client, 'SELECT establishment_id,storage_path FROM media_assets');
  return rows || [];
}
function plan(houses, refs, inventory, existing, bucket, origin) {
  const summary = houses.map(h => ({ organization_id: h.organization_id, establishment_id: h.id, name: h.name, ready: 0, existing: 0, pending: 0 }));
  const byId = new Map(summary.map(h => [String(h.establishment_id), h]));
  const pending = [], ready = [], seen = new Set(), referenced = new Set();
  const occupied = new Set(existing.map(a => String(a.establishment_id) + ':' + a.storage_path));
  for (const r of refs) {
    const matches = candidates(houses, r.legacy_id, r.kind);
    const object = normalize(r.value, bucket, origin);
    if (object) referenced.add(object);
    const h = matches.length === 1 ? matches[0] : null;
    let reason = r.issue || (!h ? (matches.length ? 'ambiguous' : 'unmapped') : null);
    if (!reason && r.kind !== 'bar' && r.kind !== 'operational' && r.kind !== 'establishment') reason = 'event_source_review';
    if (!reason && r.organization_id != null && String(r.organization_id) !== String(h.organization_id)) reason = 'organization_conflict';
    if (!reason && !object) reason = 'external_or_unresolved_reference';
    if (!reason && object.startsWith('media/establishments/') && object.split('/')[2] !== String(h.id)) reason = 'storage_owner_conflict';
    if (!reason && !inventory.has(object)) reason = 'missing_storage_object';
    if (reason) {
      pending.push({ source: r.source, source_id: r.source_id, candidates: matches.map(x => x.id), reason });
      for (const m of matches) byId.get(String(m.id)).pending++;
      continue;
    }
    const key = String(h.id) + ':' + object;
    if (seen.has(key)) continue;
    seen.add(key);
    if (occupied.has(key)) { byId.get(String(h.id)).existing++; continue; }
    ready.push({ establishment_id: h.id, storage_path: object, original_filename: path.posix.basename(object) });
    byId.get(String(h.id)).ready++;
  }
  // A reference used by multiple organizations is not proof of exclusive ownership.
  const owners = new Map();
  for (const r of refs) {
    const object = normalize(r.value, bucket, origin);
    if (!object) continue;
    const matches = candidates(houses, r.legacy_id, r.kind);
    if (!owners.has(object)) owners.set(object, new Set());
    for (const h of matches) owners.get(object).add(String(h.organization_id));
  }
  for (let i = ready.length - 1; i >= 0; i--) {
    const a = ready[i];
    if ((owners.get(a.storage_path)?.size || 0) > 1) {
      ready.splice(i, 1);
      const s = byId.get(String(a.establishment_id)); s.ready--; s.pending++;
      pending.push({ candidates: [a.establishment_id], reason: 'cross_organization_reference' });
    }
  }
  return { summary, ready, pending, unreferencedCount: [...inventory].filter(p => !referenced.has(p)).length };
}
async function main() {
  require('dotenv').config();
  const { Pool } = require('pg');
  const { getBucket } = require('../../services/firebaseStorageAdminService');
  const apply = process.argv.includes('--apply');
  // Never use application database defaults. Explicit isolated staging credentials only.
  const db = process.env.MEDIA_STAGING_DATABASE_URL;
  const expectedDb = process.env.MEDIA_STAGING_DATABASE_NAME;
  const expectedBucket = process.env.MEDIA_STAGING_BUCKET;
  if (!db || !expectedDb || !expectedBucket || process.env.MEDIA_RECOVERY_ENV !== 'staging') throw Error('Explicit staging configuration required');
  if (apply && process.env.MEDIA_RECOVERY_CONFIRM !== 'apply-staging-only') throw Error('Explicit staging apply confirmation required');
  if (process.env.FIREBASE_STORAGE_BUCKET !== expectedBucket) throw Error('Bucket mismatch');
  const pool = new Pool({ connectionString: db, max: 1 });
  const client = await pool.connect();
  try {
    await client.query(apply ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const q = async (sql, params) => (await client.query(sql, params)).rows;
    if ((await q('SELECT current_database() AS name'))[0].name !== expectedDb) throw Error('Database mismatch');
    await client.query('SET LOCAL search_path TO meu_backup_db, public');
    await client.query('SET LOCAL row_security = off'); // fail rather than silently omit tenants
    const houses = await q('SELECT id, organization_id, name, legacy_bar_id, legacy_place_id FROM establishments ORDER BY organization_id,id');
    const refs = [];
    const add = (row, kind, id, source, value, issue) => { if (issue || (typeof value === 'string' && value.trim() && !/^(null|undefined)$/i.test(value.trim()))) refs.push({ source_id: row.id, legacy_id: id, kind, source, value, issue, organization_id: row.organization_id }); };
    for (const row of await q('SELECT id, barid, imageurl, organization_id FROM menu_items WHERE deleted_at IS NULL')) add(row,'bar',row.barid,'menu_item',row.imageurl);
    for (const { data: row } of await q('SELECT to_jsonb(b) AS data FROM bars b')) {
      for (const key of ['logourl','coverimageurl','popupimageurl']) add(row,'bar',row.id,key,row[key]);
      for (const key of ['coverimages','partner_logos','ad_images']) {
        const values = array(row[key]);
        if (!values) add(row,'bar',row.id,key,null,'invalid_array');
        else for (const v of values) {
          const value = typeof v === 'string' ? v : v?.url;
          add(row,'bar',row.id,key,value,typeof value !== 'string' || !value.trim() ? 'invalid_entry' : null);
        }
      }
    }
    for (const row of await q('SELECT id,id_place,organization_id,imagem_do_evento,imagem_do_combo FROM eventos')) for (const key of ['imagem_do_evento','imagem_do_combo']) add(row,'operational',row.id_place,key,row[key]);
    for (const { data: row } of await q('SELECT to_jsonb(e) AS data FROM executive_events e')) for (const key of ['logo_url','cover_image_url']) add(row,'bar',row.establishment_id,key,row[key]);
    const placeRows = await queryOptional(client, 'SELECT to_jsonb(p) AS data FROM places p');
    if (placeRows) {
      for (const { data: row } of placeRows) {
        add(row, 'operational', row.id, 'place_logo', row.logo);
      }
    }
    const placePhotos = await queryOptional(client, 'SELECT to_jsonb(ph) AS data FROM photos ph');
    if (placePhotos) {
      for (const { data: row } of placePhotos) {
        add({ id: row.id, organization_id: row.organization_id }, 'operational', row.place_id, 'place_photo', row.photo || row.url);
      }
    }
    const establishmentRows = await queryOptional(client, 'SELECT to_jsonb(e) AS data FROM establishments e');
    if (establishmentRows) {
      for (const { data: row } of establishmentRows) {
        for (const key of ['logo', 'logourl', 'coverimageurl', 'cover_image_url']) {
          if (row[key]) add({ id: row.id, organization_id: row.organization_id }, 'establishment', row.id, key, row[key]);
        }
      }
    }
    const cardapioImages = await queryOptional(client, 'SELECT to_jsonb(ci) AS data FROM cardapio_images ci');
    if (cardapioImages) {
      for (const { data: row } of cardapioImages) {
        const value = row.filename || row.url;
        if (row.bar_id != null) add(row, 'bar', row.bar_id, 'cardapio_image', value);
        else if (row.organization_id != null) add({ ...row, organization_id: row.organization_id }, 'organization', row.organization_id, 'cardapio_image', value);
        else add(row, 'bar', null, 'cardapio_image', value, 'unmapped');
      }
    }
    const existing = await loadExistingAssets(client);
    const bucket = getBucket();
    if (bucket.name !== expectedBucket) throw Error('Resolved bucket mismatch');
    const inventory = new Set();
    for (const prefix of ['cardapio/','events/','cardapio-agilizaiapp/','media/establishments/','places/','executive-events/']) {
      let options = { prefix, autoPaginate: false, maxResults: 1000 };
      while (options) {
        const [files, next] = await bucket.getFiles(options);
        for (const f of files) if (IMAGE.test(f.name)) inventory.add(f.name);
        options = next?.pageToken ? next : null;
      }
    }
    const report = plan(houses, refs, inventory, existing, bucket.name, process.env.MEDIA_LEGACY_PROXY_ORIGIN);
    let inserted = 0;
    if (apply) for (const a of report.ready) {
      const result = await client.query('INSERT INTO media_assets (establishment_id,storage_path,original_filename) VALUES ($1,$2,$3) ON CONFLICT (establishment_id,storage_path) DO NOTHING', [a.establishment_id,a.storage_path,a.original_filename]);
      inserted += result.rowCount;
    }
    await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    console.log(JSON.stringify({ mode: apply ? 'staging_apply' : 'dry_run', inventoryCount: inventory.size, inserted, ...report }, null, 2));
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); await pool.end(); }
}
module.exports = { normalize, array, candidates, plan, queryOptional, loadExistingAssets };
if (require.main === module) main().catch(e => { console.error('Recovery failed:', e.message); process.exitCode = 1; });
