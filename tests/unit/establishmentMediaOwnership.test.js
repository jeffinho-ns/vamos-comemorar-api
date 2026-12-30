'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyOwnership, resolveExecutiveOrigin, mapCandidates } = require('../../services/establishmentMediaOwnership');
const { buildIntegratedReport } = require('../../services/establishmentMediaAudit');
const { plan } = require('../../services/establishmentMediaRecovery');

const houses = [
  { id: 101, organization_id: 1, name: 'Casa A', organization_name: 'Org A', legacy_bar_id: 15, legacy_place_id: 10 },
  { id: 202, organization_id: 2, name: 'Casa B', organization_name: 'Org B', legacy_bar_id: 20, legacy_place_id: 30 },
];

test('operational mapping uses place namespace only', () => {
  const mixed = [
    ...houses,
    { id: 203, organization_id: 2, name: 'Bar 10', legacy_bar_id: 10, legacy_place_id: 31 },
  ];
  const matches = mapCandidates(mixed, { legacy_id: 10, kind: 'operational' });
  assert.deepEqual(matches.map((house) => house.id), [101]);
});

test('place and bar collision is ambiguous for executive origin', () => {
  const mixed = [
    ...houses,
    { id: 203, organization_id: 2, name: 'Bar 10', legacy_bar_id: 10, legacy_place_id: 31 },
  ];
  const resolved = resolveExecutiveOrigin(mixed, 10);
  assert.equal(resolved.proven, false);
  assert.equal(resolved.reason, 'ambiguous');
});

test('audit and recovery agree that unproven place stays pending', () => {
  const refs = [{ source: 'place_logo', source_id: 10, legacy_id: 10, kind: 'place', value: 'places/logo.webp' }];
  const recovery = plan(houses, refs, new Set(['places/logo.webp']), [], 'bucket', null);
  const audit = buildIntegratedReport({
    houses,
    refs,
    inventory: new Set(['places/logo.webp']),
    catalog: [],
    bucket: 'bucket',
  });
  assert.equal(recovery.ready.length, 0);
  assert.equal(audit.houses[0].recoverable, 0);
  assert.equal(audit.houses[0].unowned, 1);
  assert.equal(classifyOwnership({ houses, ref: refs[0] }).reason, 'event_source_review');
});

test('integrated report includes houses without images and identity fields', () => {
  const report = buildIntegratedReport({
    houses: [...houses, { id: 303, organization_id: 1, name: 'Sem Foto', organization_name: 'Org A', legacy_bar_id: 16, legacy_place_id: 11 }],
    refs: [{ source: 'menu_item', source_id: 1, legacy_id: 15, kind: 'bar', value: 'cardapio/a.webp' }],
    inventory: new Set(['cardapio/a.webp']),
    catalog: [],
    bucket: 'bucket',
  });
  assert.equal(report.houses.length, 3);
  assert.ok(report.housesWithoutImages.includes(303));
  const empty = report.houses.find((row) => row.establishment_id === 303);
  assert.equal(empty.organization_name, 'Org A');
  assert.equal(empty.establishment_name, 'Sem Foto');
  assert.equal(empty.canonical_id, 303);
  assert.equal(empty.legacy_place_id, 11);
  assert.equal(empty.legacy_bar_id, 16);
});
