'use strict';

const { isFlagOn } = require('./flags');
const { runProvisioning } = require('./provisioningOrchestrator');

function paymentConfirmed(applied) {
  if (!applied) return false;
  if (applied.diverged || applied.ignored || applied.unknown || applied.outOfOrder) return false;
  if (applied.applied === true && applied.paymentStatus === 'approved') return true;
  if (applied.confirmed === true) return true;
  if (applied.duplicate === true) return true;
  if (applied.duplicatePayment === true && applied.paymentStatus === 'approved') return true;
  return false;
}

async function subscriptionForReference(pool, externalReference) {
  const found = await pool.query(
    `SELECT s.public_id, s.status, d.status AS draft_status
       FROM meu_backup_db.commercial_subscriptions s
       JOIN meu_backup_db.commercial_checkouts c ON c.id = s.checkout_id
       JOIN meu_backup_db.commercial_drafts d ON d.id = c.draft_id
      WHERE c.external_reference = $1
      LIMIT 1`,
    [externalReference],
  );
  return found.rows[0] || null;
}

async function provisionAfterPayment(pool, { applied, externalReference }) {
  if (!isFlagOn('SAAS_SELF_SERVICE_PROVISIONING_ENABLED')) return null;
  if (!paymentConfirmed(applied)) return null;
  const subscription = await subscriptionForReference(pool, externalReference);
  if (!subscription || subscription.status !== 'active') return null;
  if (subscription.draft_status !== 'awaiting_provisioning') return null;
  try {
    return await runProvisioning(pool, { subscriptionPublicId: subscription.public_id });
  } catch (error) {
    console.error('[commercial] provisionamento após pagamento falhou', {
      externalReference,
      message: error && error.message,
    });
    return { status: 'failed', error: 'provisionamento_falhou' };
  }
}

module.exports = { provisionAfterPayment, paymentConfirmed };
