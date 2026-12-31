'use strict';

const USAGE_MODULES = Object.freeze(['whatsapp', 'sol', 'campanhas']);

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

function emptyUsagePolicy({ organizationId, establishmentId, moduleKey, period = 'month' }) {
  if (!USAGE_MODULES.includes(moduleKey)) refuse(400, 'modulo_sem_franquia');
  return {
    organizationId,
    establishmentId,
    moduleKey,
    period,
    includedQuantity: null,
    overageAmountCents: null,
    alertThreshold: null,
    hardLimit: null,
    unlimited: false,
    overageBillingEnabled: false,
  };
}

function assertOverageDisabled(policy) {
  return policy
    && policy.unlimited === false
    && policy.overageBillingEnabled === false
    && policy.includedQuantity == null
    && policy.overageAmountCents == null;
}

function evaluateCommercialUsage(policy, usedQuantity = 0) {
  const used = Number(usedQuantity);
  const unlimited = Boolean(policy && policy.unlimited);
  const overageBillingEnabled = Boolean(policy && policy.overageBillingEnabled);
  const includedQuantity = policy && policy.includedQuantity != null
    ? Number(policy.includedQuantity)
    : null;
  if (unlimited) {
    return {
      allowed: false,
      unlimited: false,
      billedOverage: false,
      overageBillingEnabled: false,
      commerciallyDefined: false,
      reason: 'ilimitado_proibido',
    };
  }
  if (overageBillingEnabled) {
    return {
      allowed: false,
      unlimited: false,
      billedOverage: false,
      overageBillingEnabled: false,
      commerciallyDefined: includedQuantity != null,
      reason: 'excedente_proibido',
    };
  }
  if (includedQuantity == null) {
    return {
      allowed: false,
      unlimited: false,
      billedOverage: false,
      overageBillingEnabled: false,
      commerciallyDefined: false,
      reason: 'franquia_indefinida',
    };
  }
  const withinFranchise = Number.isFinite(used) && used < includedQuantity;
  return {
    allowed: withinFranchise,
    unlimited: false,
    billedOverage: false,
    overageBillingEnabled: false,
    commerciallyDefined: true,
    reason: withinFranchise ? null : 'franquia_esgotada',
  };
}

function nullableNonNegativeInt(value, code) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) refuse(400, code);
  return number;
}

function parseUsagePolicyPatch(body) {
  const input = body || {};
  if (input.unlimited === true || input.unlimited === 'true') refuse(409, 'ilimitado_proibido');
  if (
    input.overageBillingEnabled === true
    || input.overage_billing_enabled === true
    || input.overageBillingEnabled === 'true'
  ) {
    refuse(409, 'excedente_proibido');
  }
  return {
    includedQuantity: nullableNonNegativeInt(
      input.includedQuantity !== undefined ? input.includedQuantity : input.included_quantity,
      'quantidade_invalida',
    ),
    overageAmountCents: nullableNonNegativeInt(
      input.overageAmountCents !== undefined ? input.overageAmountCents : input.overage_amount_cents,
      'excedente_invalido',
    ),
    alertThreshold: nullableNonNegativeInt(
      input.alertThreshold !== undefined ? input.alertThreshold : input.alert_threshold,
      'alerta_invalido',
    ),
    hardLimit: nullableNonNegativeInt(
      input.hardLimit !== undefined ? input.hardLimit : input.hard_limit,
      'limite_invalido',
    ),
    unlimited: false,
    overageBillingEnabled: false,
  };
}

async function seedHouseUsagePolicies(client, { organizationId, establishmentId, moduleKeys }) {
  const keys = (moduleKeys || []).filter((key) => USAGE_MODULES.includes(key));
  for (const moduleKey of keys) {
    const policy = emptyUsagePolicy({ organizationId, establishmentId, moduleKey });
    await client.query(
      `INSERT INTO meu_backup_db.commercial_usage_policies
         (organization_id, establishment_id, module_key, period,
          included_quantity, overage_amount_cents, alert_threshold, hard_limit,
          unlimited, overage_billing_enabled)
       VALUES ($1,$2,$3,$4,NULL,NULL,NULL,NULL,FALSE,FALSE)
       ON CONFLICT (organization_id, establishment_id, module_key, period) DO NOTHING`,
      [policy.organizationId, policy.establishmentId, policy.moduleKey, policy.period],
    );
  }
}

module.exports = {
  USAGE_MODULES,
  emptyUsagePolicy,
  assertOverageDisabled,
  evaluateCommercialUsage,
  parseUsagePolicyPatch,
  seedHouseUsagePolicies,
};
