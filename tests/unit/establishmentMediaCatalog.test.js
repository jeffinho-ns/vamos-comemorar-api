'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { positiveId, resolveMediaEstablishment, listMediaAssets, scopeIncludesHouse } =
  require('../../services/establishmentMediaCatalog');
const {
  safeOriginalFilename,
  isEstablishmentMediaEnabledFor,
  parseEstablishmentMediaAllowlist,
} = require('../../services/establishmentMediaFlags');
const { isSafePublicImagePath, normalizePublicImagePath } = require('../../services/publicImagePath');

const req = { user: { id: 7 }, tenant: {
  isAdmin: false, establishmentIds: [42], organizationIds: [3], primaryOrganizationId: 3
} };
const poolFor = row => ({ query: async () => ({ rows: row ? [row] : [] }) });

test('reject invalid identifiers', () => {
  for (const id of [null, 0, -1, '1e2', '2.5', '1 OR 1=1', 2147483648]) {
    assert.equal(positiveId(id), null);
  }
  assert.equal(positiveId('42'), 42);
});
test('canonical ID resolves through operational place ID', async () => {
  const row = { id: 100, organization_id: 3, legacy_place_id: 42, legacy_bar_id: 8 };
  assert.deepEqual(await resolveMediaEstablishment(poolFor(row), req, 100), row);
});
test('canonical numeric collision does not grant access', async () => {
  const row = { id: 42, organization_id: 3, legacy_place_id: 99 };
  assert.equal(await resolveMediaEstablishment(poolFor(row), req, 42), null);
});
test('cross-organization access is denied', async () => {
  const row = { id: 100, organization_id: 4, legacy_place_id: 42 };
  assert.equal(await resolveMediaEstablishment(poolFor(row), req, 100), null);
});
test('missing authentication or tenant is denied', async () => {
  const pool = { query: async () => { throw new Error('must not query'); } };
  assert.equal(await resolveMediaEstablishment(pool, {}, 100), null);
  assert.equal(await resolveMediaEstablishment(pool, { user: { id: 7 } }, 100), null);
});
test('Sitio Ilha accepts bar 15 even when place 10 is also mapped', async () => {
  const sitioReq = { user: { id: 7 }, tenant: {
    isAdmin: false, establishmentIds: [15], organizationIds: [3], primaryOrganizationId: 3
  } };
  const row = { id: 100, organization_id: 3, legacy_place_id: 10, legacy_bar_id: 15 };
  assert.equal(scopeIncludesHouse(sitioReq.tenant, row), true);
  assert.deepEqual(await resolveMediaEstablishment(poolFor(row), sitioReq, 100), row);
});
test('Sitio Ilha accepts place 10 in scope', async () => {
  const sitioReq = { user: { id: 7 }, tenant: {
    isAdmin: false, establishmentIds: [10], organizationIds: [3], primaryOrganizationId: 3
  } };
  const row = { id: 100, organization_id: 3, legacy_place_id: 10, legacy_bar_id: 15 };
  assert.deepEqual(await resolveMediaEstablishment(poolFor(row), sitioReq, 100), row);
});
test('missing originalname is stored as null', () => {
  assert.equal(safeOriginalFilename(undefined), null);
  assert.equal(safeOriginalFilename('  capa.png  '), 'capa.png');
});
test('public image path rejects traversal and keeps legitimate prefixes', () => {
  for (const bad of ['../secret.webp', 'cardapio/../a.webp', 'cardapio//a.webp', 'cardapio\\a.webp', 'a\0.webp', '']) {
    assert.equal(isSafePublicImagePath(bad), false);
  }
  for (const good of ['cardapio/items/a.webp', 'events/capa.webp', 'cardapio-agilizaiapp/x.webp', 'media/establishments/1/a.webp', 'places/p.webp', 'users/profile/u.webp']) {
    assert.equal(normalizePublicImagePath(good), good);
  }
});
test('allowlist stays inert while the global flag is off', () => {
  const previousFlag = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  const previousAllow = process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'false';
  process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = '100';
  try {
    assert.equal(isEstablishmentMediaEnabledFor(100), false);
  } finally {
    process.env.ESTABLISHMENT_MEDIA_ENABLED = previousFlag;
    if (previousAllow === undefined) delete process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
    else process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = previousAllow;
  }
});
test('empty allowlist enables nobody when the flag is on', () => {
  const previousFlag = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  const previousAllow = process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'true';
  delete process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
  try {
    assert.equal(parseEstablishmentMediaAllowlist('').size, 0);
    assert.equal(isEstablishmentMediaEnabledFor(7), false);
    assert.equal(isEstablishmentMediaEnabledFor(100), false);
  } finally {
    process.env.ESTABLISHMENT_MEDIA_ENABLED = previousFlag;
    if (previousAllow === undefined) delete process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
    else process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = previousAllow;
  }
});
test('allowlist can restrict the catalog to one canonical establishment', () => {
  const previousFlag = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  const previousAllow = process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'true';
  process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = '100';
  try {
    assert.equal(isEstablishmentMediaEnabledFor(100), true);
    assert.equal(isEstablishmentMediaEnabledFor(7), false);
  } finally {
    process.env.ESTABLISHMENT_MEDIA_ENABLED = previousFlag;
    if (previousAllow === undefined) delete process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
    else process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = previousAllow;
  }
});
test('list scopes SQL and bounds pagination', async () => {
  const pool = { query: async (sql, args) => {
    assert.match(sql, /WHERE establishment_id = \$1 AND deleted_at IS NULL/);
    assert.deepEqual(args, [100, 'foto', 101, 100]);
    return { rows: Array.from({ length: 101 }, (_, id) => ({ id })) };
  } };
  const result = await listMediaAssets(pool, 100, { page: 2, limit: 500, search: 'foto' });
  assert.equal(result.assets.length, 100);
  assert.equal(result.hasMore, true);
});
