'use strict';

const { parseUsagePolicyPatch } = require('./usagePolicy');
const { recordCommercialAudit } = require('./commercialAudit');

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

function presentPolicy(row) {
  return {
    id: row.id,
    organization_id: row.organization_id,
    establishment_id: row.establishment_id,
    module_key: row.module_key,
    period: row.period,
    included_quantity: row.included_quantity,
    overage_amount_cents: row.overage_amount_cents,
    alert_threshold: row.alert_threshold,
    hard_limit: row.hard_limit,
    unlimited: false,
    overage_billing_enabled: false,
  };
}

async function listUsagePolicies(pool) {
  const { rows } = await pool.query(
    `SELECT id, organization_id, establishment_id, module_key, period,
            included_quantity, overage_amount_cents, alert_threshold, hard_limit,
            unlimited, overage_billing_enabled
       FROM meu_backup_db.commercial_usage_policies
      ORDER BY organization_id, establishment_id, module_key`,
  );
  return rows.map(presentPolicy);
}

async function patchUsagePolicy(pool, id, body, actor, meta = {}) {
  const policyId = Number(id);
  if (!Number.isInteger(policyId) || policyId <= 0) refuse(400, 'politica_invalida');
  const patch = parseUsagePolicyPatch(body);
  const current = await pool.query(
    `SELECT id, included_quantity, overage_amount_cents, alert_threshold, hard_limit
       FROM meu_backup_db.commercial_usage_policies WHERE id = $1`,
    [policyId],
  );
  if (!current.rows[0]) refuse(404, 'politica_ausente');
  const next = {
    includedQuantity: patch.includedQuantity === undefined
      ? current.rows[0].included_quantity : patch.includedQuantity,
    overageAmountCents: patch.overageAmountCents === undefined
      ? current.rows[0].overage_amount_cents : patch.overageAmountCents,
    alertThreshold: patch.alertThreshold === undefined
      ? current.rows[0].alert_threshold : patch.alertThreshold,
    hardLimit: patch.hardLimit === undefined
      ? current.rows[0].hard_limit : patch.hardLimit,
  };
  const updated = await pool.query(
    `UPDATE meu_backup_db.commercial_usage_policies
        SET included_quantity = $2,
            overage_amount_cents = $3,
            alert_threshold = $4,
            hard_limit = $5,
            unlimited = FALSE,
            overage_billing_enabled = FALSE
      WHERE id = $1
      RETURNING id, organization_id, establishment_id, module_key, period,
                included_quantity, overage_amount_cents, alert_threshold, hard_limit,
                unlimited, overage_billing_enabled`,
    [policyId, next.includedQuantity, next.overageAmountCents, next.alertThreshold, next.hardLimit],
  );
  await recordCommercialAudit(pool, {
    actionType: 'commercial_usage_policy',
    resourceId: policyId,
    reason: String((body && body.reason) || 'atualizacao_franquia'),
    extra: next,
    actor,
    method: meta.method,
    url: meta.url,
  });
  return presentPolicy(updated.rows[0]);
}

module.exports = { listUsagePolicies, patchUsagePolicy };
