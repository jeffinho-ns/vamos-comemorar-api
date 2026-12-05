'use strict';

/**
 * Contrato futuro do RBAC de promoters.
 * A role semeada hoje não tem promoters:read/create/update/delete.
 * Por isso esta função ainda não está ligada nas rotas: ligá-la agora
 * tiraria o acesso de quem opera promoters em produção.
 */

const ACTION_PERMISSION = Object.freeze({
  read: 'promoters:read',
  create: 'promoters:create',
  update: 'promoters:update',
  delete: 'promoters:delete',
});

function promoterActionAllowed(entitlements, action) {
  if (!entitlements) return false;
  if (entitlements.allowAll === true) return true;
  if (!Array.isArray(entitlements.modules) || !entitlements.modules.includes('promoters')) {
    return false;
  }
  const permission = ACTION_PERMISSION[action];
  if (!permission) return false;
  if (entitlements.legacyScoped === true) return action === 'read';
  return Array.isArray(entitlements.permissions) && entitlements.permissions.includes(permission);
}

module.exports = {
  promoterActionAllowed,
  ACTION_PERMISSION,
};
