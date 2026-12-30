'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalize, array, plan, candidates, loadExistingAssets } = require('../../scripts/saas/recover_establishment_media');
const { requireAuditEnv, collectAudit } = require('../../scripts/saas/audit_establishment_media');
const { escapeLikePattern } = require('../../services/likePattern');
const { normalizeSharedMediaFolder } = require('../../services/establishmentMediaFolders');
const bucket = 'staging.example';
const origin = 'https://staging.example.com';
const object = 'cardapio/items/a.webp';
const houses = [{id:101,organization_id:1,name:'Casa A',legacy_bar_id:15,legacy_place_id:10},{id:202,organization_id:2,name:'Casa B',legacy_bar_id:20,legacy_place_id:30}];
const ref = (id, value=object, kind='bar') => ({legacy_id:id,value,kind,source:'test',source_id:1});
test('normalizes exact storage paths and trusted URLs',()=>{
  assert.equal(normalize(object,bucket,origin),object);
  assert.equal(normalize('https://firebasestorage.googleapis.com/v0/b/'+bucket+'/o/'+encodeURIComponent(object)+'?alt=media&token=x',bucket,origin),object);
  assert.equal(normalize(origin+'/public/images/'+encodeURIComponent(object),bucket,origin),object);
  assert.equal(normalize('gs://'+bucket+'/'+object,bucket,origin),object);
});
test('rejects foreign bucket, external URLs, basename and traversal',()=>{
  for(const s of ['https://res.cloudinary.com/x/a.webp','https://foreign.example/public/images/'+object,'a.webp','cardapio/../a.webp','gs://other/'+object]) assert.equal(normalize(s,bucket,origin),null);
});
test('handles serialized arrays without throwing',()=>{
  assert.deepEqual(array('["a"]'),['a']); assert.equal(array('{broken'),null);
});
test('deduplicates references and reports every house',()=>{
  const r=plan(houses,[ref(15),ref(15)],new Set([object]),[],bucket,origin);
  assert.equal(r.ready.length,1); assert.equal(r.summary.length,2); assert.equal(r.summary[1].ready,0);
});
test('existing asset is not inserted again',()=>{
  const r=plan(houses,[ref(15)],new Set([object]),[{establishment_id:101,storage_path:object}],bucket,origin);
  assert.equal(r.ready.length,0); assert.equal(r.summary[0].existing,1);
});
test('cross-organization references remain pending',()=>{
  const r=plan(houses,[ref(15),ref(20)],new Set([object]),[],bucket,origin);
  assert.equal(r.ready.length,0); assert.equal(r.pending.length,2);
});
test('missing object remains pending even for mapped events',()=>{
  const r=plan(houses,[ref(15),ref(10,object,'operational')],new Set(),[],bucket,origin);
  assert.equal(r.ready.length,0); assert.equal(r.pending.length,2);
});
test('uniquely mapped event with existing storage object can be ready',()=>{
  const r=plan(houses,[{...ref(10,'events/sitio.webp','operational'),organization_id:1}],new Set(['events/sitio.webp']),[],bucket,origin);
  assert.equal(r.ready.length,1); assert.equal(r.ready[0].establishment_id,101);
});
test('ambiguous event mapping stays pending',()=>{
  const amb=[...houses,{id:303,organization_id:1,name:'Dup',legacy_place_id:10,legacy_bar_id:99}];
  const r=plan(amb,[ref(10,'events/sitio.webp','operational')],new Set(['events/sitio.webp']),[],bucket,origin);
  assert.equal(r.ready.length,0); assert.equal(r.pending[0].reason,'ambiguous');
});
test('places logo maps uniquely by place id',()=>{
  const r=plan(houses,[{legacy_id:10,value:'places/logo.webp',kind:'operational',source:'place_logo',source_id:10,organization_id:1}],new Set(['places/logo.webp']),[],bucket,origin);
  assert.equal(r.ready.length,1); assert.equal(r.ready[0].establishment_id,101);
});
test('establishment logo maps by canonical id',()=>{
  const r=plan(houses,[{legacy_id:101,value:object,kind:'establishment',source:'logo',source_id:101,organization_id:1}],new Set([object]),[],bucket,origin);
  assert.equal(r.ready.length,1);
});
test('places path is accepted and basename is rejected',()=>{
  assert.equal(normalize('places/logo.webp',bucket,origin),'places/logo.webp');
  assert.equal(normalize('logo.webp',bucket,origin),null);
});
test('executive events map as bar ids',()=>{
  const r=plan(houses,[ref(15,object,'bar')],new Set([object]),[],bucket,origin);
  assert.equal(r.ready.length,1); assert.equal(r.ready[0].establishment_id,101);
});
test('executive events with proven place origin use place namespace',()=>{
  const r=plan(houses,[{legacy_id:10,value:object,kind:'executive',source:'executive_logo',source_id:1}],new Set([object]),[],bucket,origin);
  assert.equal(r.ready.length,1); assert.equal(r.ready[0].establishment_id,101);
});
test('executive events with colliding place and bar stay pending',()=>{
  const collide=[...houses,{id:203,organization_id:2,name:'Casa B Bar 10',legacy_place_id:31,legacy_bar_id:10}];
  const r=plan(collide,[{legacy_id:10,value:object,kind:'executive',source:'executive_logo',source_id:8}],new Set([object]),[],bucket,origin);
  assert.equal(r.ready.length,0); assert.equal(r.pending[0].reason,'ambiguous');
});
test('cardapio_images with organization stay pending when org has one mapping wait they map uniquely by org only as review',()=>{
  const matches = candidates(houses, 1, 'organization');
  assert.equal(matches.length, 1);
  const r=plan(houses,[{legacy_id:1,value:object,kind:'organization',source:'cardapio_image',source_id:9,organization_id:1}],new Set([object]),[],bucket,origin);
  assert.equal(r.ready.length,0); assert.equal(r.pending[0].reason,'event_source_review');
});
test('cardapio_images with bar_id can be ready',()=>{
  const r=plan(houses,[{legacy_id:15,value:object,kind:'bar',source:'cardapio_image',source_id:3,organization_id:1}],new Set([object]),[],bucket,origin);
  assert.equal(r.ready.length,1);
});
test('dry-run treats missing media_assets as empty', async () => {
  const client = {
    query: async (sql) => {
      if (String(sql).includes('SAVEPOINT')) return { rows: [] };
      const err = new Error('missing'); err.code = '42P01'; throw err;
    }
  };
  assert.deepEqual(await loadExistingAssets(client), []);
});
test('logically deleted catalog rows are not recovered', () => {
  const r = plan(
    houses,
    [ref(15)],
    new Set([object]),
    [{ establishment_id: 101, storage_path: object, deleted_at: '2026-01-01' }],
    bucket,
    origin
  );
  assert.equal(r.ready.length, 0);
  assert.equal(r.pending[0].reason, 'logically_deleted');
});
test('recovery refuses missing staging lock', () => {
  const { requireRecoveryEnv } = require('../../services/establishmentMediaRecovery');
  assert.throws(() => requireRecoveryEnv({}), /staging configuration required/);
  assert.throws(
    () => requireRecoveryEnv({
      MEDIA_STAGING_DATABASE_URL: 'postgresql://local',
      MEDIA_STAGING_DATABASE_NAME: 'staging',
      MEDIA_STAGING_BUCKET: 'bucket',
      MEDIA_RECOVERY_ENV: 'production',
    }),
    /staging configuration required/
  );
});
test('audit env is required', () => {
  assert.throws(() => requireAuditEnv({}), /auditoria ausente/);
});
test('never associates by basename',()=>{
  assert.equal(normalize('a.webp',bucket,origin),null);
});
test('LIKE wildcards are escaped',()=>{
  assert.equal(escapeLikePattern('%'),'\\%');
  assert.equal(escapeLikePattern('a_b%'),'a\\_b\\%');
});
test('shared upload folders reject private prefixes',()=>{
  assert.equal(normalizeSharedMediaFolder('cardapio/items'),'cardapio/items');
  assert.equal(normalizeSharedMediaFolder('events'),'events');
  assert.equal(normalizeSharedMediaFolder('places/logo'),'places/logo');
  assert.equal(normalizeSharedMediaFolder('executive-events/logo'),'executive-events/logo');
  assert.equal(normalize('executive-events/logo/capa.webp',bucket,origin),'executive-events/logo/capa.webp');
  assert.equal(normalizeSharedMediaFolder('users/profile'),null);
  assert.equal(normalizeSharedMediaFolder('rh/docs'),null);
  assert.equal(normalizeSharedMediaFolder('flyers/sol'),null);
  const { isPrivateMediaPath } = require('../../services/establishmentMediaFolders');
  assert.equal(isPrivateMediaPath('users/profile/a.webp'), true);
  assert.equal(isPrivateMediaPath('whatsapp/campanha.webp'), true);
  assert.equal(isPrivateMediaPath('cardapio/items/a.webp'), false);
});
test('audit collect works without media_assets and counts places', async () => {
  const client = {
    query: async (sql, params) => {
      const text = String(sql);
      if (text.includes('SAVEPOINT')) return { rows: [] };
      if (text.includes('to_regclass')) {
        const name = String(params && params[0] || '');
        if (name.includes('media_assets')) return { rows: [{ oid: null }] };
        return { rows: [{ oid: 't' }] };
      }
      if (text.includes('FROM establishments') && text.includes('legacy_bar_id')) {
        return { rows: [{ id: 101, organization_id: 1, name: 'Casa A', organization_name: 'Org A', legacy_bar_id: 15, legacy_place_id: 10 }] };
      }
      return { rows: [] };
    },
  };
  const report = await collectAudit(client);
  assert.equal(report.mediaAssetsTable, false);
  assert.equal(report.sources.media_assets.missing_table, true);
  assert.equal(report.houses, 1);
  assert.ok(report.sources.places);
  assert.ok(report.sources.cardapio_images);
  assert.ok(report.sources.establishments);
  assert.equal(report.referencesByHouse[0].references, 0);
});

test('existing catalog in another organization blocks recovery even without legacy reference', () => {
  for (const deleted_at of [null, '2026-01-01']) {
    const r = plan(houses, [ref(15)], new Set([object]),
      [{ establishment_id: 202, storage_path: object, deleted_at }], bucket, origin);
    assert.equal(r.ready.length, 0);
    assert.equal(r.pending[0].reason, 'cross_organization_reference');
  }
});
test('unknown existing catalog owner blocks recovery', () => {
  const r = plan(houses, [ref(15)], new Set([object]),
    [{ establishment_id: 999, storage_path: object }], bucket, origin);
  assert.equal(r.ready.length, 0);
  assert.equal(r.pending[0].reason, 'cross_organization_reference');
});

test('mixed operational reference without organization remains pending',()=>{ const r=plan(houses,[ref(10,object,'operational')],new Set([object]),[],bucket,origin); assert.equal(r.ready.length,0); assert.equal(r.pending[0].reason,'event_source_review'); });
test('place reference without organization remains pending',()=>{
  const r=plan(houses,[ref(10,object,'place')],new Set([object]),[],bucket,origin);
  assert.equal(r.ready.length,0); assert.equal(r.pending[0].reason,'event_source_review');
});
test('incompatible organization is rejected',()=>{
  const r=plan(houses,[{...ref(15),organization_id:2}],new Set([object]),[],bucket,origin);
  assert.equal(r.ready.length,0); assert.equal(r.pending[0].reason,'organization_conflict');
});
test('ambiguous place mapping is not auto-imported',()=>{
  const amb=[...houses,{id:303,organization_id:3,name:'Dup',legacy_place_id:10,legacy_bar_id:77}];
  const r=plan(amb,[{...ref(10,object,'place'),organization_id:1}],new Set([object]),[],bucket,origin);
  assert.equal(r.ready.length,0); assert.equal(r.pending[0].reason,'ambiguous');
});
test('proven owner can be recovered',()=>{
  const r=plan(houses,[{...ref(10,'places/logo.webp','place'),organization_id:1}],new Set(['places/logo.webp']),[],bucket,origin);
  assert.equal(r.ready.length,1); assert.equal(r.ready[0].establishment_id,101);
});
test('audit env refuses administrative DATABASE_URL substitution',()=>{
  assert.throws(() => requireAuditEnv({
    MEDIA_AUDIT_DATABASE_URL: 'postgresql://admin@local/db',
    MEDIA_AUDIT_DATABASE_NAME: 'db',
    DATABASE_URL: 'postgresql://admin@local/db',
  }), /DATABASE_URL administrativo/);
});
test('staging rollback requires run id and keeps staging lock',()=>{
  const { requireRecoveryEnv } = require('../../services/establishmentMediaRecovery');
  assert.throws(() => requireRecoveryEnv({
    MEDIA_STAGING_DATABASE_URL: 'postgresql://local',
    MEDIA_STAGING_DATABASE_NAME: 'staging',
    MEDIA_STAGING_BUCKET: 'bucket',
    MEDIA_RECOVERY_ENV: 'staging',
    MEDIA_RECOVERY_ROLLBACK_CONFIRM: 'rollback-staging-only',
  }, { rollback: true }), /MEDIA_RECOVERY_RUN_ID required/);
});
test('production recovery refuses staging env and mocked inventory',()=>{
  const { requireProductionEnv } = require('../../scripts/saas/recover_establishment_media_production');
  assert.throws(() => requireProductionEnv({ MEDIA_RECOVERY_ENV: 'staging' }), /production configuration required/);
  assert.throws(() => requireProductionEnv({
    MEDIA_RECOVERY_ENV: 'production',
    MEDIA_PRODUCTION_DATABASE_URL: 'postgresql://local',
    MEDIA_PRODUCTION_DATABASE_NAME: 'prodcopy',
    MEDIA_PRODUCTION_BUCKET: 'bucket',
    MEDIA_INVENTORY_MODE: 'mock',
  }), /mocked inventory/);
});
