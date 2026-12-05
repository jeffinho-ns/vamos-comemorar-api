'use strict';

/**
 * Contratos de publicação. Não são consultados pelas rotas públicas atuais.
 * Cliente gerenciado permanece com a regra de URL que já está em produção.
 */

function evaluatePublicChannel(input) {
  if (input.commercialMode !== 'self_service') {
    return {
      applies: false,
      reason: 'managed_unchanged',
      allowPublicCreate: null,
    };
  }

  const reasons = [];
  if (input.moduleStatus !== 'active' && input.moduleStatus !== 'trialing') {
    reasons.push('module_not_active');
  }
  if (!input.provisioned) reasons.push('not_provisioned');
  if (!input.onboardingComplete) reasons.push('onboarding_incomplete');
  if (!input.published) reasons.push('not_published');
  if (input.channel === 'reservas' && !input.hasAreasAndHours) {
    reasons.push('reservation_setup_incomplete');
  }

  return {
    applies: true,
    allowPublicCreate: reasons.length === 0,
    reasons,
  };
}

function suspensionEffect(moduleKey) {
  return {
    moduleKey,
    deleteHistory: false,
    cancelExistingRecords: false,
    allowRead: true,
    allowPublicCreate: false,
  };
}

module.exports = {
  evaluatePublicChannel,
  suspensionEffect,
};
