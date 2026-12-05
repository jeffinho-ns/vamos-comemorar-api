'use strict';

/**
 * requireModule('reservas') — enforcement de RECEITA (módulo contratado).
 *
 * Com SAAS_MODE off, não bloqueia. Em observe, registra e segue.
 * Com SAAS_MODE on, responde 403 quando o módulo não está no contrato.
 * Anônimo continua na política pública da rota.
 */

const { isSaasEnforced, isSaasObserving } = require('./featureFlags');
const { resolveEntitlements, hasModule } = require('./entitlements');
const { applySelfServiceEnforcement, closureReadAllowed } = require('../commercial/enforceOnRequest');

function requireModule(moduleKey) {
  return async function moduleGate(req, res, next) {
    if (!isSaasEnforced() && !isSaasObserving()) return next();

    // Anônimo mantém política pública da rota (ex.: POST reserva sem token).
    if (!req.user) return next();

    const pool = req.app && req.app.get ? req.app.get('pool') : null;
    if (!pool) {
      if (!isSaasEnforced()) return next();
      return res.status(500).json({ success: false, error: 'Pool indisponível.' });
    }

    let entitlements = req.entitlements;
    try {
      if (!entitlements) {
        entitlements = await resolveEntitlements(pool, req.user);
        entitlements = await applySelfServiceEnforcement(pool, entitlements);
        req.entitlements = entitlements;
      }
    } catch (err) {
      console.error('[requireModule] erro:', err.message);
      if (!isSaasEnforced()) return next();
      return res.status(500).json({ success: false, error: 'Falha ao validar módulo.' });
    }

    const blockedStatus = req.tenant && req.tenant.organizationStatus;
    if ((blockedStatus === 'suspended' || blockedStatus === 'canceled') && !closureReadAllowed(req)) {
      return res.status(403).json({ success: false, error: 'organization_suspended' });
    }

    if (hasModule(entitlements, moduleKey)) return next();

    if (isSaasObserving()) {
      console.warn(
        `[module:observe] BLOQUEARIA modulo='${moduleKey}' user=${req.user.id} ` +
        `rota=${req.method} ${req.originalUrl}`,
      );
      return next();
    }
    return res.status(403).json({ success: false, error: `Módulo '${moduleKey}' não contratado.` });
  };
}

module.exports = requireModule;
