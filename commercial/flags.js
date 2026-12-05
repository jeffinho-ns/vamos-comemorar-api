'use strict';

/**
 * Flags da fundação comercial. Todas desligadas por padrão.
 * Não alteram SAAS_MODE nem SAAS_RLS_MODE.
 * Flag de frontend não autoriza acesso na API.
 * A flag de enforcement é reconhecida, mas nesta fase não substitui requireModule.
 */

const FLAG_NAMES = Object.freeze([
  'SAAS_COMMERCIAL_CATALOG_ENABLED',
  'SAAS_COMMERCIAL_ENTITLEMENTS_SHADOW_ENABLED',
  'SAAS_COMMERCIAL_ENTITLEMENTS_ENABLED',
  'SAAS_SELF_SERVICE_NAV_ENABLED',
  'SAAS_SELF_SERVICE_SIGNUP_ENABLED',
  'SAAS_SELF_SERVICE_CHECKOUT_ENABLED',
  'SAAS_SELF_SERVICE_PROVISIONING_ENABLED',
  'SAAS_SELF_SERVICE_ONBOARDING_ENABLED',
]);

function isFlagOn(name) {
  return String(process.env[name] || '').trim().toLowerCase() === 'on';
}

function flagSnapshot() {
  const snapshot = {};
  for (const name of FLAG_NAMES) snapshot[name] = isFlagOn(name);
  return snapshot;
}

function isCommercialCatalogEnabled() {
  return isFlagOn('SAAS_COMMERCIAL_CATALOG_ENABLED');
}

function isCommercialShadowEnabled() {
  return isFlagOn('SAAS_COMMERCIAL_ENTITLEMENTS_SHADOW_ENABLED');
}

function commercialAnnotationActive() {
  return isCommercialCatalogEnabled() || isCommercialShadowEnabled();
}

/**
 * Liga o caminho comercial só com a env exatamente `on`.
 * requireModule não consulta esta função. O padrão continua desligado.
 */
function isCommercialEntitlementsEnforced() {
  return isFlagOn('SAAS_COMMERCIAL_ENTITLEMENTS_ENABLED');
}

function selfServiceProductFlags() {
  return {
    signup: isFlagOn('SAAS_SELF_SERVICE_SIGNUP_ENABLED'),
    checkout: isFlagOn('SAAS_SELF_SERVICE_CHECKOUT_ENABLED'),
    provisioning: isFlagOn('SAAS_SELF_SERVICE_PROVISIONING_ENABLED'),
    onboarding: isFlagOn('SAAS_SELF_SERVICE_ONBOARDING_ENABLED'),
    nav: isFlagOn('SAAS_SELF_SERVICE_NAV_ENABLED'),
  };
}

module.exports = {
  FLAG_NAMES,
  isFlagOn,
  flagSnapshot,
  isCommercialCatalogEnabled,
  isCommercialShadowEnabled,
  commercialAnnotationActive,
  isCommercialEntitlementsEnforced,
  selfServiceProductFlags,
};
