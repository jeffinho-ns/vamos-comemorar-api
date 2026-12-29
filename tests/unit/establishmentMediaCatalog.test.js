'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { positiveId, resolveMediaEstablishment, listMediaAssets } =
  require('../../services/establishmentMediaCatalog');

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
