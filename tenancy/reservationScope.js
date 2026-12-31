'use strict';

function uniquePositive(values) {
  return [...new Set((values || []).map(Number).filter((id) => Number.isFinite(id) && id > 0))];
}

function matchesKind(house, id, kind) {
  const placeId = Number(house.legacy_place_id);
  const barId = Number(house.legacy_bar_id);
  const canonical = Number(house.id);
  if (kind === 'place') return placeId === id;
  if (kind === 'bar') return barId === id;
  if (kind === 'canonical') return canonical === id;
  return placeId === id || barId === id || canonical === id;
}

/**
 * Resolve o ID recebido para UMA casa. Colisão place/bar ou duas casas
 * com o mesmo número no mesmo tipo falha fechado.
 */
function resolveReservationHouse(houses, rawId, kind = 'operational') {
  const id = Number(rawId);
  if (!Number.isFinite(id) || id <= 0) return { ok: false, reason: 'id_invalido' };
  const matched = (houses || []).filter((house) => matchesKind(house, id, kind));
  if (matched.length === 1) return { ok: true, house: matched[0] };
  if (matched.length === 0) return { ok: false, reason: 'casa_ausente' };
  return { ok: false, reason: 'id_ambiguo' };
}

function reservationAccessAllowed(tenant, resolved) {
  if (!tenant) return true;
  if (tenant.isAdmin) return true;
  if (!resolved || !resolved.ok) return false;
  const canonicalIds = uniquePositive(tenant.canonicalIds);
  if (!canonicalIds.length) return false;
  return canonicalIds.includes(Number(resolved.house.id));
}

async function loadHousesForOrganizations(pool, organizationIds) {
  const orgs = uniquePositive(organizationIds);
  if (!orgs.length) return [];
  const { rows } = await pool.query(
    `SELECT id, organization_id, legacy_place_id, legacy_bar_id
       FROM meu_backup_db.establishments
      WHERE organization_id = ANY($1::int[])`,
    [orgs],
  );
  return rows;
}

async function canReadReservationEstablishment(pool, req, establishmentId, kind = 'operational') {
  const tenant = req && req.tenant;
  if (!tenant || tenant.isAdmin) return true;
  const typed = Array.isArray(tenant.canonicalIds) || Array.isArray(tenant.placeIds) || Array.isArray(tenant.barIds);
  if (!typed) {
    const { canReadEstablishment } = require('./queryScope');
    return canReadEstablishment(req, establishmentId);
  }
  if (!uniquePositive(tenant.canonicalIds).length) return false;
  const houses = await loadHousesForOrganizations(pool, tenant.organizationIds);
  const scoped = houses.filter((house) => uniquePositive(tenant.canonicalIds).includes(Number(house.id)));
  const resolved = resolveReservationHouse(scoped, establishmentId, kind);
  return reservationAccessAllowed(tenant, resolved);
}

async function denyIfCannotReadReservation(pool, req, res, establishmentId, kind, notFoundMessage = 'Reserva não encontrada') {
  if (await canReadReservationEstablishment(pool, req, establishmentId, kind)) return true;
  res.status(404).json({ success: false, error: notFoundMessage });
  return false;
}

module.exports = {
  resolveReservationHouse,
  reservationAccessAllowed,
  canReadReservationEstablishment,
  denyIfCannotReadReservation,
  loadHousesForOrganizations,
};
