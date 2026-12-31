'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { canReadEstablishment } = require('../../tenancy/queryScope');
const { resolveReservationHouse, reservationAccessAllowed } = require('../../tenancy/reservationScope');

const actorHouseB = {
  isAdmin: false,
  organizationIds: [20],
  establishmentIds: [10],
  placeIds: [],
  barIds: [10],
  canonicalIds: [200],
};

test('igualdade nua autoriza place 10 quando o escopo tem bar 10', () => {
  assert.equal(canReadEstablishment({ tenant: actorHouseB }, 10), true);
});

test('tipo place recusa o mesmo número vindo de um bar', () => {
  assert.equal(canReadEstablishment({ tenant: actorHouseB }, 10, 'place'), false);
  assert.equal(canReadEstablishment({ tenant: { ...actorHouseB, placeIds: [10], barIds: [] } }, 10, 'place'), true);
});

test('resolvedor recusa colisão place/bar entre casas', () => {
  const houses = [
    { id: 100, organization_id: 10, legacy_place_id: 10, legacy_bar_id: 11 },
    { id: 200, organization_id: 20, legacy_place_id: 21, legacy_bar_id: 10 },
  ];
  const collided = resolveReservationHouse(houses, 10, 'operational');
  assert.equal(collided.ok, false);
  const ownBar = resolveReservationHouse(houses.filter((row) => row.organization_id === 20), 10, 'bar');
  assert.equal(ownBar.ok, true);
  assert.equal(ownBar.house.id, 200);
  const foreignPlace = resolveReservationHouse(houses.filter((row) => row.organization_id === 20), 10, 'place');
  assert.equal(foreignPlace.ok, false);
});

test('dono da casa continua lendo a própria reserva operacional', () => {
  const houses = [{ id: 100, organization_id: 10, legacy_place_id: 10, legacy_bar_id: 11 }];
  const resolved = resolveReservationHouse(houses, 10, 'operational');
  assert.equal(resolved.ok, true);
  assert.equal(reservationAccessAllowed({
    isAdmin: false,
    canonicalIds: [100],
  }, resolved), true);
});

test('org A não autoriza reserva da org B com o mesmo número de place/bar', () => {
  const housesB = [{ id: 200, organization_id: 20, legacy_place_id: 10, legacy_bar_id: 10 }];
  const resolved = resolveReservationHouse(housesB, 10, 'bar');
  assert.equal(resolved.ok, true);
  assert.equal(reservationAccessAllowed({
    isAdmin: false,
    canonicalIds: [100],
    organizationIds: [10],
  }, resolved), false);
});
