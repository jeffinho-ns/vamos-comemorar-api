'use strict';

const {
  isCommercialBillingEnabled,
  isCommercialCheckoutEnabled,
  isCommercialMockGatewayEnabled,
  isMercadoPagoProductionEnabled,
  isMercadoPagoProductionLive,
  isMercadoPagoSandboxAuthorized,
  isMercadoPagoSandboxEnabled,
  isMercadoPagoSaasEnabled,
} = require('./flags');

function isVersionedJourneyEnabled() {
  return String(process.env.COMMERCIAL_PRICING_PREVIEW_ENABLED || '').trim() === 'true';
}

function commercialDatabaseMode() {
  return String(process.env.SAAS_COMMERCIAL_DATABASE_MODE || 'isolated').trim().toLowerCase();
}

function isolatedDatabaseMode() {
  return commercialDatabaseMode() === 'isolated';
}

function commercialProductionAuthorized() {
  return String(process.env.SAAS_COMMERCIAL_PRODUCTION_ENABLED || '').trim().toLowerCase() === 'on';
}

function isolatedSandboxCheckoutEnabled() {
  return isMercadoPagoSandboxEnabled()
    && isMercadoPagoSandboxAuthorized()
    && isMercadoPagoSaasEnabled()
    && !isMercadoPagoProductionEnabled()
    && !isMercadoPagoProductionLive();
}

function productionVersionedCheckoutEnabled() {
  return commercialDatabaseMode() === 'production'
    && commercialProductionAuthorized()
    && isMercadoPagoProductionLive()
    && !isCommercialMockGatewayEnabled()
    && !isMercadoPagoSandboxEnabled()
    && !isMercadoPagoSandboxAuthorized();
}

/**
 * Checkout versionado continua desligado por padrão.
 * Isolado: mock ou sandbox explícito, sem produção/LIVE.
 * Produção: só com modo production, opt-in comercial, Mercado Pago LIVE e sem mock/sandbox.
 */
function versionedCheckoutEnabled() {
  if (!isVersionedJourneyEnabled()) return false;
  if (!isCommercialBillingEnabled() || !isCommercialCheckoutEnabled()) return false;
  if (isolatedDatabaseMode()) {
    if (isMercadoPagoProductionLive() || isMercadoPagoProductionEnabled()) return false;
    if (isCommercialMockGatewayEnabled()) return true;
    return isolatedSandboxCheckoutEnabled();
  }
  return productionVersionedCheckoutEnabled();
}

module.exports = {
  isVersionedJourneyEnabled,
  isolatedDatabaseMode,
  isolatedSandboxCheckoutEnabled,
  productionVersionedCheckoutEnabled,
  versionedCheckoutEnabled,
};
