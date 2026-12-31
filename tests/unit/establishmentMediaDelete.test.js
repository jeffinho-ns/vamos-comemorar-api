'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  positiveAssetId,
  findActiveMediaAsset,
  countMediaAssetUsage,
  logicallyDeleteMediaAsset,
} = require('../../services/establishmentMediaDelete');

test('asset id inválido é recusado', () => {
  for (const id of [null, 0, -1, '1e2', '2.5', '1 OR 1=1', '']) {
    assert.equal(positiveAssetId(id), null);
  }
  assert.equal(positiveAssetId('42'), 42);
});

test('busca só o asset ativo da casa canônica', async () => {
  const queries = [];
  const pool = {
    query: async (sql, params) => {
      queries.push({ sql, params });
      return { rows: [{ id: 9, establishment_id: 17, storage_path: 'media/establishments/17/a.webp' }] };
    },
  };
  const asset = await findActiveMediaAsset(pool, 17, 9);
  assert.equal(asset.storage_path, 'media/establishments/17/a.webp');
  assert.match(queries[0].sql, /establishment_id = \$1/);
  assert.match(queries[0].sql, /deleted_at IS NULL/);
  assert.deepEqual(queries[0].params, [17, 9]);
});

function highestPlaceholder(sql) {
  const matches = [...String(sql).matchAll(/\$(\d+)/g)].map((match) => Number(match[1]));
  return matches.length ? Math.max(...matches) : 0;
}

test('uso conta referências do storage_path sem apagar o objeto', async () => {
  const queries = [];
  const pool = {
    query: async (sql, params) => {
      queries.push({ sql, params });
      assert.equal(params.length, highestPlaceholder(sql));
      if (/menu_items/.test(sql)) return { rows: [{ count: '2' }] };
      if (/\bbars\b/.test(sql)) return { rows: [{ count: '1' }] };
      return { rows: [{ count: '0' }] };
    },
  };
  const usage = await countMediaAssetUsage(pool, 'media/establishments/17/a.webp', {
    id: 17, legacy_bar_id: 15, legacy_place_id: 18,
  });
  assert.equal(usage.items, 2);
  assert.equal(usage.bars, 1);
  assert.equal(usage.total, 3);
  assert.equal(queries.length, 6);
  assert.deepEqual(queries.find((row) => /menu_items/.test(row.sql)).params.slice(-1), [15]);
  assert.deepEqual(queries.find((row) => /\bbars\b/.test(row.sql)).params[1], 15);
});

test('exclusão lógica marca deleted_at e não chama storage', async () => {
  const queries = [];
  const pool = {
    query: async (sql, params) => {
      queries.push({ sql, params });
      return { rowCount: 1, rows: [{ id: 9 }] };
    },
  };
  const result = await logicallyDeleteMediaAsset(pool, 17, 9);
  assert.equal(result.status, 200);
  assert.match(queries[0].sql, /SET deleted_at = now()/);
  assert.doesNotMatch(queries[0].sql, /DELETE FROM/);
  assert.deepEqual(queries[0].params, [17, 9]);
});
