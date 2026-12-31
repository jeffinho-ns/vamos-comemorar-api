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

function isolatedDatabaseMode() {
  return String(process.env.SAAS_COMMERCIAL_DATABASE_MODE || 'isolated').trim().toLowerCase() === 'isolated';
}

function isolatedSandboxCheckoutEnabled() {
  return isMercadoPagoSandboxEnabled()
    && isMercadoPagoSandboxAuthorized()
    && isMercadoPagoSaasEnabled()
    && !isMercadoPagoProductionEnabled()
    && !isMercadoPagoProductionLive();
}

/**
 * Checkout da jornada nova só no Postgres isolado.
 * Mock continua o caminho padrão. Sandbox só entra com flags explícitas.
 * Produção e LIVE permanecem bloqueados.
 */
function versionedCheckoutEnabled() {
  if (!isVersionedJourneyEnabled()) return false;
  if (!isolatedDatabaseMode()) return false;
  if (isMercadoPagoProductionLive() || isMercadoPagoProductionEnabled()) return false;
  if (!isCommercialBillingEnabled() || !isCommercialCheckoutEnabled()) return false;
  if (isCommercialMockGatewayEnabled()) return true;
  return isolatedSandboxCheckoutEnabled();
}

module.exports = {
  isVersionedJourneyEnabled,
  isolatedDatabaseMode,
  isolatedSandboxCheckoutEnabled,
  versionedCheckoutEnabled,
};
