'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildTypedIds } = require('../../tenancy/typedScope');
const {
  resolveReservationHouse,
  reservationAccessAllowed,
  canReadReservationEstablishment,
} = require('../../tenancy/reservationScope');

const orgAHouse = { id: 100, organization_id: 10, legacy_place_id: 10, legacy_bar_id: 11 };
const orgBHouse = { id: 200, organization_id: 20, legacy_place_id: 10, legacy_bar_id: 11 };

test('org A não lê place/bar da org B mesmo com IDs numéricos iguais', async () => {
  const scopedA = buildTypedIds([orgAHouse], [10, 11], [100]);
  assert.deepEqual(scopedA.canonicalIds, [100]);
  assert.equal(scopedA.placeIds.includes(10), true);

  const housesA = [orgAHouse];
  const foreign = resolveReservationHouse(housesA, 10, 'place');
  assert.equal(foreign.ok, true);
  assert.equal(foreign.house.organization_id, 10);

  const mixed = resolveReservationHouse([orgAHouse, orgBHouse], 10, 'place');
  assert.equal(mixed.ok, false);
  assert.equal(mixed.reason, 'id_ambiguo');

  const tenantA = {
    isAdmin: false,
    organizationIds: [10],
    canonicalIds: [100],
    placeIds: [10],
    barIds: [11],
  };
  const pool = {
    async query(_sql, params) {
      assert.deepEqual(params[0], [10]);
      return { rows: [orgAHouse] };
    },
  };
  const allowedOwn = await canReadReservationEstablishment(pool, { tenant: tenantA }, 10, 'place');
  assert.equal(allowedOwn, true);

  const poolForeign = {
    async query() {
      return { rows: [orgAHouse] };
    },
  };
  const denied = await canReadReservationEstablishment(
    poolForeign,
    { tenant: { ...tenantA, canonicalIds: [200], organizationIds: [10] } },
    10,
    'place',
  );
  assert.equal(denied, false);
  assert.equal(reservationAccessAllowed(tenantA, { ok: true, house: orgBHouse }), false);
});

test('IDs iguais entre organizações falham fechado fora do escopo canônico', () => {
  const resolvedB = resolveReservationHouse([orgBHouse], 11, 'bar');
  assert.equal(resolvedB.ok, true);
  assert.equal(reservationAccessAllowed({
    isAdmin: false,
    canonicalIds: [100],
  }, resolvedB), false);
});
