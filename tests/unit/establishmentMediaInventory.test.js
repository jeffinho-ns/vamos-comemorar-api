'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  requireInventoryEnv,
  createMockBucket,
  listBucketObjects,
  inventoryStorage,
} = require('../../services/establishmentMediaInventory');
const { buildIntegratedReport } = require('../../services/establishmentMediaAudit');

test('inventario recusa credencial ausente e nao cai no admin padrao', () => {
  assert.throws(() => requireInventoryEnv({}), /Storage Object Viewer/);
});

test('inventario mock pagina e nao baixa objetos', async () => {
  const bucket = createMockBucket([
    'cardapio/items/a.webp',
    'cardapio/items/b.webp',
    'users/profile/secret.webp',
    'events/capa.webp',
  ]);
  const page = await listBucketObjects(bucket, { prefixes: ['cardapio/'], pageSize: 1 });
  assert.deepEqual(page, ['cardapio/items/a.webp', 'cardapio/items/b.webp']);
  const report = await inventoryStorage({ MEDIA_INVENTORY_MODE: 'mock', MEDIA_INVENTORY_BUCKET: 'mock-bucket' }, [
    'cardapio/items/a.webp',
    'places/logo.webp',
  ]);
  assert.equal(report.mode, 'mock');
  assert.equal(report.count, 2);
});

test('auditoria integrada inclui casa sem imagens e marca basename como ambiguo', () => {
  const houses = [
    { id: 100, organization_id: 1, name: 'Sitio', organization_name: 'Org A', legacy_bar_id: 15, legacy_place_id: 10 },
    { id: 101, organization_id: 1, name: 'Sem Foto', organization_name: 'Org A', legacy_bar_id: 16, legacy_place_id: 11 },
  ];
  const report = buildIntegratedReport({
    houses,
    refs: [
      { source: 'menu_item', source_id: 1, legacy_id: 15, kind: 'bar', value: 'cardapio/sitio-item.webp' },
      { source: 'menu_item', source_id: 2, legacy_id: 15, kind: 'bar', value: 'a.webp' },
    ],
    inventory: new Set(['cardapio/sitio-item.webp']),
    catalog: [],
    bucket: 'mock-bucket',
    proxyOrigin: 'https://staging.example.com',
  });
  assert.equal(report.houses.length, 2);
  assert.deepEqual(report.housesWithoutImages, [101]);
  assert.equal(report.houses[0].recoverable, 1);
  assert.equal(report.houses[0].ambiguous, 1);
});
