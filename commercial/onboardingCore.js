'use strict';

const { assertCommercialTestPool } = require('./portalGuard');
const { isSelfServiceOnboardingEnabled } = require('./flags');
const {
  FLOW_VERSION,
  FLOW_STEPS,
  FLOW_TITLES,
  STEP_TITLES,
  normalizePayload,
} = require('./onboardingFlows');

const CLOSED = Object.freeze({
  available: false,
  note: 'O wizard operacional não faz parte desta fase.',
});

function refuse(status, message) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

async function loadOwner(pool, accountId) {
  const found = await pool.query(
    `SELECT r.organization_id, r.establishment_id, e.name, e.slug
       FROM meu_backup_db.commercial_identity_links l
       JOIN meu_backup_db.commercial_provisioning_runs r
         ON r.account_id = l.account_id
        AND r.organization_id = l.organization_id
        AND r.status = 'completed'
       JOIN meu_backup_db.establishments e ON e.id = r.establishment_id
      WHERE l.account_id = $1 AND l.link_kind = 'owner_explicit'
      ORDER BY r.id DESC
      LIMIT 1`,
    [accountId],
  );
  return found.rows[0] || null;
}

async function contractedKeys(pool, accountId, organizationId) {
  const found = await pool.query(
    `SELECT DISTINCT si.item_key
       FROM meu_backup_db.commercial_provisioning_runs r
       JOIN meu_backup_db.commercial_subscription_items si
         ON si.subscription_id = r.subscription_id AND si.status = 'active'
       JOIN meu_backup_db.commercial_grants g
         ON g.organization_id = r.organization_id AND g.module_key = si.item_key AND g.is_enabled = TRUE
        AND (g.establishment_id IS NULL OR g.establishment_id = r.establishment_id)
      WHERE r.account_id = $1 AND r.organization_id = $2 AND r.status = 'completed'`,
    [accountId, organizationId],
  );
  return found.rows.map((row) => row.item_key).filter((key) => FLOW_STEPS[key]);
}

async function ensureSteps(pool, accountId, owner, keys) {
  const flows = ['conta', ...keys];
  for (const flowKey of flows) {
    for (const stepKey of FLOW_STEPS[flowKey]) {
      await pool.query(
        `INSERT INTO meu_backup_db.commercial_onboarding_steps
           (organization_id, establishment_id, account_id, flow_key, flow_version, step_key, status)
         VALUES ($1,$2,$3,$4,$5,$6,'pending')
         ON CONFLICT DO NOTHING`,
        [owner.organization_id, owner.establishment_id, accountId, flowKey, FLOW_VERSION, stepKey],
      );
    }
  }
}

function present(rows, owner) {
  const flows = [];
  for (const row of rows) {
    let flow = flows.find((item) => item.flowKey === row.flow_key);
    if (!flow) {
      flow = { flowKey: row.flow_key, title: FLOW_TITLES[row.flow_key] || row.flow_key, steps: [] };
      flows.push(flow);
    }
    flow.steps.push({
      stepKey: row.step_key,
      title: STEP_TITLES[row.step_key] || row.step_key,
      status: row.status,
      payload: row.payload,
    });
  }
  return {
    available: true,
    note: 'Cada módulo contratado abre a página pública e o admin que o Agilizaiapp já usa.',
    establishment: owner ? { slug: owner.slug, name: owner.name } : null,
    flows,
  };
}

async function readOnboarding(pool, accountId) {
  if (!isSelfServiceOnboardingEnabled()) return CLOSED;
  await assertCommercialTestPool(pool);
  const owner = await loadOwner(pool, accountId);
  if (!owner) return { available: false, note: 'O onboarding abre depois do provisionamento.' };
  const keys = await contractedKeys(pool, accountId, owner.organization_id);
  await ensureSteps(pool, accountId, owner, keys);
  const rows = await pool.query(
    `SELECT flow_key, step_key, status, payload
       FROM meu_backup_db.commercial_onboarding_steps
      WHERE organization_id = $1 AND flow_version = $2
        AND (flow_key = 'conta' OR flow_key = ANY($3::varchar[]))
      ORDER BY id`,
    [owner.organization_id, FLOW_VERSION, keys],
  );
  return present(rows.rows, owner);
}

async function completeStep(pool, accountId, flowKey, stepKey, body) {
  if (!isSelfServiceOnboardingEnabled()) refuse(404, 'not_found');
  await assertCommercialTestPool(pool);
  const steps = FLOW_STEPS[flowKey];
  if (!steps || !steps.includes(stepKey)) refuse(400, 'passo_desconhecido');
  const owner = await loadOwner(pool, accountId);
  if (!owner) refuse(404, 'onboarding_indisponivel');
  const keys = await contractedKeys(pool, accountId, owner.organization_id);
  if (flowKey !== 'conta' && !keys.includes(flowKey)) refuse(404, 'onboarding_indisponivel');
  await ensureSteps(pool, accountId, owner, keys);
  const current = await pool.query(
    `SELECT step_key, status, payload
       FROM meu_backup_db.commercial_onboarding_steps
      WHERE organization_id = $1 AND flow_key = $2 AND flow_version = $3
      ORDER BY id`,
    [owner.organization_id, flowKey, FLOW_VERSION],
  );
  const index = steps.indexOf(stepKey);
  const previousPending = current.rows.some((row) => (
    steps.indexOf(row.step_key) < index && row.status !== 'done'
  ));
  if (previousPending) refuse(409, 'passo_anterior_pendente');
  const previousPayload = index === 0 ? {} : (current.rows.find((row) => row.step_key === steps[index - 1]) || {}).payload || {};
  const payload = normalizePayload(flowKey, stepKey, body, previousPayload);
  if (flowKey === 'conta' && stepKey === 'conferir_nome') {
    await pool.query(
      `UPDATE meu_backup_db.establishments
          SET name = $1, updated_at = now()
        WHERE id = $2 AND organization_id = $3`,
      [payload.tradeName, owner.establishment_id, owner.organization_id],
    );
  }
  await pool.query(
    `UPDATE meu_backup_db.commercial_onboarding_steps
        SET status = 'done', payload = $1::jsonb, completed_at = now(), updated_at = now()
      WHERE organization_id = $2 AND flow_key = $3 AND flow_version = $4 AND step_key = $5`,
    [JSON.stringify(payload), owner.organization_id, flowKey, FLOW_VERSION, stepKey],
  );
  return readOnboarding(pool, accountId);
}

module.exports = { readOnboarding, completeStep };
