'use strict';

function uniquePositive(values) {
  return [...new Set((values || []).map(Number).filter((id) => Number.isFinite(id) && id > 0))];
}

function houseMatchesSeed(house, seeds) {
  return seeds.includes(Number(house.id))
    || seeds.includes(Number(house.legacy_place_id))
    || seeds.includes(Number(house.legacy_bar_id));
}

/**
 * Monta IDs tipados. Se o mesmo número aponta para duas casas, a casa
 * só entra quando o vínculo canônico está explícito.
 */
function buildTypedIds(houses, establishmentIds, canonicalMembershipIds = []) {
  const seeds = uniquePositive(establishmentIds);
  const canonicalExplicit = new Set(uniquePositive(canonicalMembershipIds));
  const claimed = new Map();
  for (const house of houses || []) {
    for (const value of [house.id, house.legacy_place_id, house.legacy_bar_id]) {
      const id = Number(value);
      if (!Number.isFinite(id) || id <= 0) continue;
      if (!claimed.has(id)) claimed.set(id, new Set());
      claimed.get(id).add(Number(house.id));
    }
  }

  const selected = [];
  for (const house of houses || []) {
    if (canonicalExplicit.has(Number(house.id))) {
      selected.push(house);
      continue;
    }
    if (!houseMatchesSeed(house, seeds)) continue;
    const ambiguous = [house.id, house.legacy_place_id, house.legacy_bar_id]
      .map(Number)
      .filter((id) => seeds.includes(id) && (claimed.get(id) || new Set()).size > 1);
    if (ambiguous.length) continue;
    selected.push(house);
  }

  return {
    canonicalIds: uniquePositive(selected.map((house) => house.id)),
    placeIds: uniquePositive(selected.map((house) => house.legacy_place_id)),
    barIds: uniquePositive(selected.map((house) => house.legacy_bar_id)),
    listingEstablishmentIds: uniquePositive([
      ...selected.map((house) => house.legacy_place_id),
      ...selected
        .filter((house) => !house.legacy_place_id)
        .map((house) => house.legacy_bar_id),
      ...selected.map((house) => house.id),
    ]),
  };
}

async function attachTypedIds(pool, scope, canonicalMembershipIds = []) {
  if (!scope || scope.isAdmin) {
    return { ...scope, placeIds: [], barIds: [], canonicalIds: [], listingEstablishmentIds: scope?.establishmentIds || [] };
  }
  const orgs = uniquePositive(scope.organizationIds);
  if (!orgs.length) {
    return { ...scope, placeIds: [], barIds: [], canonicalIds: [], listingEstablishmentIds: [] };
  }
  try {
    const { rows } = await pool.query(
      `SELECT id, organization_id, legacy_place_id, legacy_bar_id
         FROM meu_backup_db.establishments
        WHERE organization_id = ANY($1::int[])`,
      [orgs],
    );
    return { ...scope, ...buildTypedIds(rows, scope.establishmentIds, canonicalMembershipIds) };
  } catch (_) {
    return { ...scope, placeIds: [], barIds: [], canonicalIds: [], listingEstablishmentIds: scope.establishmentIds || [] };
  }
}

module.exports = { buildTypedIds, attachTypedIds, uniquePositive };
