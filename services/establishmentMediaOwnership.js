'use strict';

function sameId(left, right) {
  return left != null && right != null && String(left) === String(right);
}

function uniqueHouses(list) {
  const seen = new Map();
  for (const house of list || []) {
    if (house && house.id != null) seen.set(String(house.id), house);
  }
  return [...seen.values()];
}

function housesBy(houses, predicate) {
  return (houses || []).filter(predicate);
}

function matchNamespace(houses, id, kind) {
  if (id == null) return [];
  if (kind === 'organization') {
    return housesBy(houses, (house) => sameId(house.organization_id, id));
  }
  if (kind === 'establishment') {
    return housesBy(houses, (house) => sameId(house.id, id));
  }
  if (kind === 'bar') {
    return housesBy(houses, (house) => sameId(house.legacy_bar_id, id));
  }
  if (kind === 'place' || kind === 'operational') {
    return housesBy(houses, (house) => sameId(house.legacy_place_id, id));
  }
  return [];
}

function resolveExecutiveOrigin(houses, id) {
  const bar = matchNamespace(houses, id, 'bar');
  const place = matchNamespace(houses, id, 'place');
  const canon = matchNamespace(houses, id, 'establishment');
  const matches = uniqueHouses([...bar, ...place, ...canon]);
  if (!matches.length) {
    return { matches, house: null, proven: false, namespace: null, reason: 'unmapped' };
  }
  if (matches.length > 1) {
    return { matches, house: null, proven: false, namespace: null, reason: 'ambiguous' };
  }
  const house = matches[0];
  const barProven = bar.length === 1 && sameId(bar[0].id, house.id);
  const placeProven = place.length === 1 && sameId(place[0].id, house.id);
  const canonProven = canon.length === 1 && sameId(canon[0].id, house.id);
  if (!barProven && !placeProven && !canonProven) {
    return { matches, house, proven: false, namespace: null, reason: 'event_source_review' };
  }
  const namespace = barProven && placeProven
    ? 'bar+place'
    : barProven
      ? 'bar'
      : placeProven
        ? 'place'
        : 'establishment';
  return { matches, house, proven: true, namespace, reason: null };
}

function mapCandidates(houses, ref) {
  if (!ref) return [];
  if (ref.kind === 'executive') {
    return resolveExecutiveOrigin(houses, ref.legacy_id).matches;
  }
  return matchNamespace(houses, ref.legacy_id, ref.kind);
}

function requiresOrganizationEvidence(kind) {
  return kind === 'operational' || kind === 'place';
}

function classifyOwnership({ houses, ref }) {
  const mapped = ref && ref.kind === 'executive'
    ? resolveExecutiveOrigin(houses, ref.legacy_id)
    : {
        matches: mapCandidates(houses, ref),
        house: null,
        proven: true,
        namespace: ref && ref.kind,
        reason: null,
      };

  const matches = mapped.matches;
  const house = matches.length === 1 ? matches[0] : null;
  let reason = ref && ref.issue ? ref.issue : null;
  if (!reason && !house) reason = matches.length ? 'ambiguous' : 'unmapped';
  if (!reason && ref.kind === 'executive' && !mapped.proven) {
    reason = mapped.reason || 'event_source_review';
  }
  if (!reason && ref.kind === 'organization') reason = 'event_source_review';
  if (!reason && requiresOrganizationEvidence(ref.kind) && ref.organization_id == null) {
    reason = 'event_source_review';
  }
  if (!reason && house && ref.organization_id != null && !sameId(ref.organization_id, house.organization_id)) {
    reason = 'organization_conflict';
  }
  if (!reason && house && house.organization_id == null) reason = 'unconfirmed_owner';
  return {
    matches,
    house: reason ? null : house,
    candidateHouse: house,
    reason,
    namespace: mapped.namespace || (ref && ref.kind) || null,
  };
}

module.exports = {
  sameId,
  uniqueHouses,
  matchNamespace,
  resolveExecutiveOrigin,
  mapCandidates,
  classifyOwnership,
  requiresOrganizationEvidence,
};
