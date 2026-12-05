'use strict';

const GRANTING_STATUSES = new Set(['active', 'trialing']);

function moduleKeyFromPermission(permissionKey) {
  const text = String(permissionKey || '');
  const index = text.indexOf(':');
  return index > 0 ? text.slice(0, index) : text;
}

/**
 * Resolve acesso comercial sem substituir o entitlement operacional.
 * managed: devolve o conjunto legado, mesmo sem assinatura nova.
 * self_service: só itens com status que concede acesso. Falha e lista vazia negam.
 * Dependência paga não é ligada sozinha.
 */
function resolveCommercialAccess(input) {
  const legacyModules = Array.isArray(input.legacyModules) ? [...input.legacyModules] : [];
  const legacyPermissions = Array.isArray(input.legacyPermissions)
    ? [...input.legacyPermissions]
    : [];
  const mode = input.commercialMode === 'self_service' ? 'self_service' : 'managed';

  if (mode === 'managed') {
    return {
      source: 'managed_legacy',
      commercialMode: 'managed',
      modules: legacyModules,
      permissions: legacyPermissions,
      failClosed: false,
      blocksNewOperations: false,
    };
  }

  if (input.queryFailed) {
    return denied('fail_closed');
  }
  if (input.subscriptionMissing) {
    return denied('no_subscription');
  }

  const items = Array.isArray(input.subscriptionItems) ? input.subscriptionItems : [];
  const suspended = items.some((item) => item.status === 'suspended');
  const modules = [
    ...new Set(
      items
        .filter((item) => GRANTING_STATUSES.has(item.status))
        .map((item) => item.key)
        .filter(Boolean),
    ),
  ];
  const allowed = new Set(modules);
  const permissions = legacyPermissions.filter((permission) =>
    allowed.has(moduleKeyFromPermission(permission)),
  );

  return {
    source: 'self_service',
    commercialMode: 'self_service',
    modules,
    permissions,
    failClosed: false,
    blocksNewOperations: suspended && modules.length === 0,
  };
}

function denied(source) {
  return {
    source,
    commercialMode: 'self_service',
    modules: [],
    permissions: [],
    failClosed: true,
    blocksNewOperations: true,
  };
}

function selectOrganizationScope(organizationIds, selectedOrganizationId) {
  const ids = (organizationIds || []).map((id) => Number(id)).filter((id) => id > 0);
  const selected = Number(selectedOrganizationId);
  if (!selected) return { ok: false, reason: 'missing_selection' };
  if (!ids.includes(selected)) return { ok: false, reason: 'out_of_scope' };
  return { ok: true, organizationId: selected };
}

function sameOrganization(left, right) {
  return Number(left) > 0 && Number(left) === Number(right);
}

module.exports = {
  GRANTING_STATUSES,
  resolveCommercialAccess,
  selectOrganizationScope,
  sameOrganization,
};
