'use strict';

/**
 * Escolhe a organização ativa sem usar a primeira linha da lista quando há mais de uma.
 * Uma única membership continua sendo a organização da pessoa.
 * Várias memberships exigem um id que já esteja no token ou no pedido e que pertença ao usuário.
 */

function normalizeIds(values) {
  return [...new Set((values || []).map((value) => Number(value)).filter((id) => Number.isFinite(id) && id > 0))];
}

function selectActiveOrganization({
  organizationIds,
  tokenOrganizationId,
  requestedOrganizationId,
  isSuperAdmin = false,
}) {
  const ids = normalizeIds(organizationIds);
  const requested = Number(requestedOrganizationId);
  const tokenOrg = Number(tokenOrganizationId);
  const requestedOk = Number.isFinite(requested) && requested > 0;
  const tokenOk = Number.isFinite(tokenOrg) && tokenOrg > 0;

  if (isSuperAdmin) {
    if (requestedOk) return { ok: true, organizationId: requested, source: 'superadmin_request' };
    if (tokenOk) return { ok: true, organizationId: tokenOrg, source: 'superadmin_token' };
    if (ids.length === 1) return { ok: true, organizationId: ids[0], source: 'single' };
    return { ok: true, organizationId: null, source: 'superadmin' };
  }

  if (ids.length === 0) return { ok: true, organizationId: null, source: 'legacy_none' };
  if (ids.length === 1) return { ok: true, organizationId: ids[0], source: 'single' };

  if (requestedOk && ids.includes(requested)) {
    return { ok: true, organizationId: requested, source: 'request' };
  }
  if (tokenOk && ids.includes(tokenOrg)) {
    return { ok: true, organizationId: tokenOrg, source: 'token' };
  }
  return { ok: false, reason: 'context_required', organizationIds: ids };
}

module.exports = {
  selectActiveOrganization,
};
