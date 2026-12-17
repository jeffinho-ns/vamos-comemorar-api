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
  'SAAS_COMMERCIAL_PORTAL_ENABLED',
  'SAAS_COMMERCIAL_DEMO_ENABLED',
  'SAAS_COMMERCIAL_OUTBOX_ENABLED',
  'SAAS_COMMERCIAL_BILLING_ENABLED',
  'SAAS_COMMERCIAL_CHECKOUT_ENABLED',
  'SAAS_COMMERCIAL_NEW_SALES_PAUSED',
  'SAAS_COMMERCIAL_PILOT_ALLOWLIST_ENABLED',
  'SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED',
  'SAAS_COMMERCIAL_MP_SANDBOX_ENABLED',
  'MERCADO_PAGO_SAAS_ENABLED',
  'MERCADO_PAGO_SAAS_SANDBOX_ENABLED',
  'MERCADO_PAGO_SAAS_PRODUCTION_ENABLED',
  'SAAS_COMMERCIAL_WEBHOOKS_ENABLED',
  'SAAS_COMMERCIAL_FINANCE_PORTAL_ENABLED',
  'SAAS_COMMERCIAL_SUBSCRIPTION_CHANGES_ENABLED',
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

function isCommercialPortalEnabled() {
  return isFlagOn('SAAS_COMMERCIAL_PORTAL_ENABLED');
}

function isCommercialDemoEnabled() {
  return isFlagOn('SAAS_COMMERCIAL_DEMO_ENABLED');
}

function isCommercialOutboxEnabled() {
  return isFlagOn('SAAS_COMMERCIAL_OUTBOX_ENABLED');
}

function isCommercialBillingEnabled() {
  return isFlagOn('SAAS_COMMERCIAL_BILLING_ENABLED');
}

function isCommercialCheckoutEnabled() {
  return isFlagOn('SAAS_COMMERCIAL_CHECKOUT_ENABLED');
}

function isNewSalesPaused() {
  return isFlagOn('SAAS_COMMERCIAL_NEW_SALES_PAUSED');
}

function isPilotAllowlistEnabled() {
  return isFlagOn('SAAS_COMMERCIAL_PILOT_ALLOWLIST_ENABLED');
}

function pilotAllowlist() {
  return String(process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function assertPilotEmail(email) {
  if (!isPilotAllowlistEnabled()) return;
  const normalized = String(email || '').trim().toLowerCase();
  if (!pilotAllowlist().includes(normalized)) {
    const error = new Error('email_fora_da_allowlist');
    error.status = 403;
    throw error;
  }
}

function isCommercialMockGatewayEnabled() {
  return isFlagOn('SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED');
}

function isMercadoPagoSandboxEnabled() {
  return isFlagOn('SAAS_COMMERCIAL_MP_SANDBOX_ENABLED');
}

function localDevMockGateway(env = process.env) {
  return env.SAAS_COMMERCIAL_MP_SANDBOX_ENABLED === 'on' ? 'off' : 'on';
}

function isMercadoPagoSaasEnabled() {
  return isFlagOn('MERCADO_PAGO_SAAS_ENABLED');
}

function isMercadoPagoSandboxAuthorized() {
  return isFlagOn('MERCADO_PAGO_SAAS_SANDBOX_ENABLED');
}

function isMercadoPagoProductionEnabled() {
  return isFlagOn('MERCADO_PAGO_SAAS_PRODUCTION_ENABLED');
}

function isMercadoPagoProductionLive() {
  return isMercadoPagoSaasEnabled() && isMercadoPagoProductionEnabled() && isFlagOn('MERCADO_PAGO_SAAS_LIVE');
}

function isMercadoPagoActive() {
  return isMercadoPagoSandboxEnabled() || isMercadoPagoProductionLive();
}

function isCommercialWebhooksEnabled() {
  return isFlagOn('SAAS_COMMERCIAL_WEBHOOKS_ENABLED');
}

function isFinancePortalEnabled() {
  return isFlagOn('SAAS_COMMERCIAL_FINANCE_PORTAL_ENABLED');
}

function isSubscriptionChangesEnabled() {
  return isFlagOn('SAAS_COMMERCIAL_SUBSCRIPTION_CHANGES_ENABLED');
}

function isSelfServiceOnboardingEnabled() {
  return isFlagOn('SAAS_SELF_SERVICE_ONBOARDING_ENABLED');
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
  isCommercialPortalEnabled,
  isCommercialDemoEnabled,
  isCommercialOutboxEnabled,
  isCommercialBillingEnabled,
  isCommercialCheckoutEnabled,
  isNewSalesPaused,
  isPilotAllowlistEnabled,
  assertPilotEmail,
  isCommercialMockGatewayEnabled,
  isMercadoPagoSandboxEnabled,
  localDevMockGateway,
  isMercadoPagoSaasEnabled,
  isMercadoPagoSandboxAuthorized,
  isMercadoPagoProductionEnabled,
  isMercadoPagoProductionLive,
  isMercadoPagoActive,
  isCommercialWebhooksEnabled,
  isFinancePortalEnabled,
  isSubscriptionChangesEnabled,
  isSelfServiceOnboardingEnabled,
  selfServiceProductFlags,
};
