'use strict';

const { assertTransition } = require('./journeyState');
const { priceSelection } = require('./quoteBuilder');
const { now } = require('./billingClock');

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

async function applyEvent(pool, event) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const stored = await client.query(
      `INSERT INTO meu_backup_db.commercial_webhook_events
         (provider, external_event_id, topic, outcome, payload)
       VALUES ($1,$2,$3,'received',$4::jsonb)
       ON CONFLICT (provider, external_event_id) DO NOTHING
       RETURNING id`,
      [event.provider, event.externalEventId, event.topic, JSON.stringify({ sequence: event.sequence || 0 })],
    );
    if (!stored.rows[0]) {
      await client.query('COMMIT');
      return { duplicate: true };
    }
    const reference = String(event.externalReference || '');
    if (!reference.startsWith('saas:')) {
      await client.query(`UPDATE meu_backup_db.commercial_webhook_events SET outcome = 'produto_ignorado' WHERE id = $1`, [stored.rows[0].id]);
      await client.query('COMMIT');
      return { ignored: true };
    }
    const checkout = await client.query(
      `SELECT id, account_id, draft_id, amount_cents, currency, status
         FROM meu_backup_db.commercial_checkouts WHERE external_reference = $1 FOR UPDATE`,
      [reference],
    );
    if (!checkout.rows[0]) {
      await client.query(`UPDATE meu_backup_db.commercial_webhook_events SET outcome = 'desconhecido' WHERE id = $1`, [stored.rows[0].id]);
      await client.query('COMMIT');
      return { unknown: true };
    }
    if (event.amountCents != null && Number(event.amountCents) !== Number(checkout.rows[0].amount_cents)) {
      await client.query(
        `INSERT INTO meu_backup_db.commercial_billing_jobs (kind, payload) VALUES ('reconcile', $1::jsonb)`,
        [JSON.stringify({ externalReference: reference })],
      );
      await client.query(`UPDATE meu_backup_db.commercial_webhook_events SET outcome = 'divergencia' WHERE id = $1`, [stored.rows[0].id]);
      await client.query('COMMIT');
      return { diverged: true };
    }
    const currency = String(event.currency || checkout.rows[0].currency || '').trim();
    if (event.currency && currency !== String(checkout.rows[0].currency || '').trim()) refuse(409, 'moeda_divergente');
    if (event.provider === 'mercadopago' && !String(event.currency || '').trim()) {
      await client.query(`UPDATE meu_backup_db.commercial_webhook_events SET outcome = 'moeda_ausente' WHERE id = $1`, [stored.rows[0].id]);
      await client.query('COMMIT');
      return { diverged: true, reason: 'moeda_ausente' };
    }
    const subscription = await client.query(
      `SELECT id, status, provider_subscription_id FROM meu_backup_db.commercial_subscriptions WHERE checkout_id = $1 FOR UPDATE`,
      [checkout.rows[0].id],
    );
    if (
      event.providerSubscriptionId
      && subscription.rows[0].provider_subscription_id
      && String(subscription.rows[0].provider_subscription_id) !== String(event.providerSubscriptionId)
    ) {
      await client.query(`UPDATE meu_backup_db.commercial_webhook_events SET outcome = 'associacao_divergente' WHERE id = $1`, [stored.rows[0].id]);
      await client.query('COMMIT');
      return { diverged: true, reason: 'associacao_divergente' };
    }
    const invoice = await client.query(
      `SELECT id, cycle, status FROM meu_backup_db.commercial_invoices
        WHERE subscription_id = $1 ORDER BY cycle DESC LIMIT 1 FOR UPDATE`,
      [subscription.rows[0].id],
    );
    const previous = await client.query(
      `SELECT sequence, status FROM meu_backup_db.commercial_payments
        WHERE invoice_id = $1 ORDER BY sequence DESC, id DESC LIMIT 1`,
      [invoice.rows[0].id],
    );
    const sequence = Number(event.sequence || 0);
    if (previous.rows[0] && sequence < Number(previous.rows[0].sequence) && previous.rows[0].status === 'approved') {
      await client.query(`UPDATE meu_backup_db.commercial_webhook_events SET outcome = 'fora_de_ordem' WHERE id = $1`, [stored.rows[0].id]);
      await client.query('COMMIT');
      return { outOfOrder: true, status: previous.rows[0].status };
    }
    const payment = await client.query(
      `INSERT INTO meu_backup_db.commercial_payments
         (invoice_id, provider, external_id, status, amount_cents, currency, sequence)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (provider, external_id) DO NOTHING
       RETURNING id`,
      [invoice.rows[0].id, event.provider, event.externalPaymentId, event.paymentStatus, checkout.rows[0].amount_cents, checkout.rows[0].currency, sequence],
    );
    const forward = { pending: ['approved', 'refused'], approved: ['refunded', 'chargeback'] };
    if (!payment.rows[0]) {
      const currentPayment = await client.query(
        `SELECT id, status FROM meu_backup_db.commercial_payments
          WHERE provider = $1 AND external_id = $2 FOR UPDATE`,
        [event.provider, event.externalPaymentId],
      );
      const currentStatus = currentPayment.rows[0] && currentPayment.rows[0].status;
      if (!currentStatus || !(forward[currentStatus] || []).includes(event.paymentStatus)) {
        await client.query(`UPDATE meu_backup_db.commercial_webhook_events SET outcome = 'pagamento_duplicado' WHERE id = $1`, [stored.rows[0].id]);
        await client.query('COMMIT');
        return { duplicatePayment: true, paymentStatus: currentStatus };
      }
      await client.query(
        `UPDATE meu_backup_db.commercial_payments SET status = $2, sequence = $3 WHERE id = $1`,
        [currentPayment.rows[0].id, event.paymentStatus, sequence],
      );
    }
    if (event.paymentStatus === 'approved') {
      await client.query(`UPDATE meu_backup_db.commercial_invoices SET status = 'paid' WHERE id = $1`, [invoice.rows[0].id]);
      await client.query(
        `UPDATE meu_backup_db.commercial_subscriptions SET status = 'active' WHERE id = $1`,
        [subscription.rows[0].id],
      );
      await client.query(
        `UPDATE meu_backup_db.commercial_subscription_items SET status = 'active' WHERE subscription_id = $1`,
        [subscription.rows[0].id],
      );
      await client.query(`UPDATE meu_backup_db.commercial_checkouts SET status = 'completed' WHERE id = $1`, [checkout.rows[0].id]);
      const draft = await client.query(`SELECT status FROM meu_backup_db.commercial_drafts WHERE id = $1`, [checkout.rows[0].draft_id]);
      if (draft.rows[0] && draft.rows[0].status === 'awaiting_checkout') {
        assertTransition('awaiting_checkout', 'awaiting_provisioning');
        await client.query(
          `UPDATE meu_backup_db.commercial_drafts SET status = 'awaiting_provisioning', updated_at = now() WHERE id = $1`,
          [checkout.rows[0].draft_id],
        );
      }
    } else if (event.paymentStatus === 'refused' && invoice.rows[0].cycle > 1) {
      await client.query(`UPDATE meu_backup_db.commercial_subscriptions SET status = 'past_due' WHERE id = $1`, [subscription.rows[0].id]);
    }
    await client.query(
      `UPDATE meu_backup_db.commercial_webhook_events SET outcome = $2 WHERE id = $1`,
      [stored.rows[0].id, event.paymentStatus],
    );
    await client.query('COMMIT');
    return { applied: true, paymentStatus: event.paymentStatus };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* já encerrada */ }
    throw error;
  } finally {
    client.release();
  }
}

async function markReturned(pool, accountId, checkoutPublicId) {
  const updated = await pool.query(
    `UPDATE meu_backup_db.commercial_checkouts
        SET status = 'returned'
      WHERE public_id = $1 AND account_id = $2 AND status = 'open'
      RETURNING status, provider, external_reference`,
    [checkoutPublicId, accountId],
  );
  const row = updated.rows[0] || (await pool.query(
    `SELECT status, provider, external_reference
       FROM meu_backup_db.commercial_checkouts
      WHERE public_id = $1 AND account_id = $2`,
    [checkoutPublicId, accountId],
  )).rows[0];
  if (!row) refuse(404, 'checkout_nao_encontrado');
  return {
    status: row.status,
    confirmed: false,
    provider: row.provider,
    externalReference: row.external_reference,
  };
}

async function financeForAccount(pool, accountId) {
  const subscription = await pool.query(
    `SELECT public_id, status, amount_cents, currency, current_period_end, grants_entitlement, provisions_operations
       FROM meu_backup_db.commercial_subscriptions WHERE account_id = $1 ORDER BY id DESC LIMIT 1`,
    [accountId],
  );
  const sub = subscription.rows[0];
  if (!sub) return { subscription: null, items: [], invoices: [], payments: [], pendingChange: null };
  let items;
  try {
    items = await pool.query(
      `SELECT i.item_key, i.unit_cents, i.quantity, i.status, i.establishment_ref, i.package_key, i.offer_version, i.discount_cents
         FROM meu_backup_db.commercial_subscription_items i
         JOIN meu_backup_db.commercial_subscriptions s ON s.id = i.subscription_id
        WHERE s.public_id = $1`,
      [sub.public_id],
    );
  } catch (error) {
    if (!error || error.code !== '42703') throw error;
    items = await pool.query(
      `SELECT i.item_key, i.unit_cents, i.quantity, i.status
         FROM meu_backup_db.commercial_subscription_items i
         JOIN meu_backup_db.commercial_subscriptions s ON s.id = i.subscription_id
        WHERE s.public_id = $1`,
      [sub.public_id],
    );
  }
  const invoices = await pool.query(
    `SELECT inv.cycle, inv.status, inv.amount_cents, inv.currency, inv.fiscal_document
       FROM meu_backup_db.commercial_invoices inv
       JOIN meu_backup_db.commercial_subscriptions s ON s.id = inv.subscription_id
      WHERE s.public_id = $1 ORDER BY inv.cycle`,
    [sub.public_id],
  );
  const payments = await pool.query(
    `SELECT p.status, p.amount_cents, p.currency
       FROM meu_backup_db.commercial_payments p
       JOIN meu_backup_db.commercial_invoices inv ON inv.id = p.invoice_id
       JOIN meu_backup_db.commercial_subscriptions s ON s.id = inv.subscription_id
      WHERE s.public_id = $1 ORDER BY p.id`,
    [sub.public_id],
  );
  const pending = await pool.query(
    `SELECT r.status, r.requested_keys, r.amount_cents, r.apply_at
       FROM meu_backup_db.commercial_change_requests r
       JOIN meu_backup_db.commercial_subscriptions s ON s.id = r.subscription_id
      WHERE s.public_id = $1 AND r.status = 'pending'
      ORDER BY r.id DESC
      LIMIT 1`,
    [sub.public_id],
  );
  return {
    subscription: sub,
    items: items.rows,
    invoices: invoices.rows,
    payments: payments.rows,
    pendingChange: pending.rows[0] || null,
  };
}

async function openNextCycle(pool, accountId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const sub = await client.query(
      `SELECT id, account_id, status, amount_cents, currency FROM meu_backup_db.commercial_subscriptions
        WHERE account_id = $1 ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [accountId],
    );
    if (!sub.rows[0]) refuse(404, 'assinatura_ausente');
    const invoice = await client.query(
      `SELECT cycle, status FROM meu_backup_db.commercial_invoices
        WHERE subscription_id = $1 ORDER BY cycle DESC LIMIT 1`,
      [sub.rows[0].id],
    );
    if (invoice.rows[0] && invoice.rows[0].status === 'open' && Number(invoice.rows[0].cycle) > 1) {
      await client.query('COMMIT');
      return { status: 'open', cycle: invoice.rows[0].cycle, reused: true };
    }
    if (sub.rows[0].status !== 'active' || invoice.rows[0].status !== 'paid') {
      await client.query(`UPDATE meu_backup_db.commercial_subscriptions SET status = 'past_due' WHERE id = $1`, [sub.rows[0].id]);
      await client.query('COMMIT');
      return { status: 'past_due' };
    }
    const { applyPendingChange } = require('./applyPendingChange');
    const applied = await applyPendingChange(client, sub.rows[0]);
    await client.query(
      `INSERT INTO meu_backup_db.commercial_invoices
         (subscription_id, cycle, status, amount_cents, currency, due_at)
       VALUES ($1,$2,'open',$3,$4,$5)`,
      [sub.rows[0].id, invoice.rows[0].cycle + 1, applied.amountCents, sub.rows[0].currency, now()],
    );
    await client.query('COMMIT');
    return { status: 'open', cycle: invoice.rows[0].cycle + 1 };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* já encerrada */ }
    if (error.code === '23505') {
      const again = await pool.query(
        `SELECT i.cycle, i.status
           FROM meu_backup_db.commercial_invoices i
           JOIN meu_backup_db.commercial_subscriptions s ON s.id = i.subscription_id
          WHERE s.account_id = $1
          ORDER BY i.cycle DESC LIMIT 1`,
        [accountId],
      );
      return { status: again.rows[0].status, cycle: again.rows[0].cycle, reused: true };
    }
    throw error;
  } finally {
    client.release();
  }
}

async function cancelSubscription(pool, accountId, options = {}) {
  const current = await pool.query(
    `SELECT s.id, s.public_id, s.status, s.provider_subscription_id, c.provider
       FROM meu_backup_db.commercial_subscriptions s
       LEFT JOIN meu_backup_db.commercial_checkouts c ON c.id = s.checkout_id
      WHERE s.account_id = $1 AND s.status <> 'canceled'
      ORDER BY s.id DESC LIMIT 1`,
    [accountId],
  );
  const sub = current.rows[0];
  if (!sub) refuse(404, 'assinatura_ausente');

  let remoteResult = null;
  if (sub.provider === 'mercadopago' && sub.provider_subscription_id) {
    const { MercadoPagoSubscriptionProvider } = require('./mercadoPagoSubscriptionProvider');
    const mp = options.provider || new MercadoPagoSubscriptionProvider();
    remoteResult = await mp.cancelSubscription(sub.provider_subscription_id);
    if (remoteResult.retryRequired) {
      console.warn(
        `[billing] cancelamento remoto MP pendente de reconciliação accountId=${accountId} providerSubId=${sub.provider_subscription_id} reason=${remoteResult.reason || 'unknown'} remoteStatus=${remoteResult.remoteStatus}`,
      );
    }
  }

  const updated = await pool.query(
    `UPDATE meu_backup_db.commercial_subscriptions SET status = 'canceled'
      WHERE id = $1 AND status <> 'canceled'
      RETURNING public_id, status`,
    [sub.id],
  );
  if (!updated.rows[0]) refuse(404, 'assinatura_ausente');
  await pool.query(
    `UPDATE meu_backup_db.commercial_change_requests
        SET status = 'canceled'
      WHERE subscription_id = $1 AND status = 'pending'`,
    [sub.id],
  );

  if (remoteResult) {
    return {
      ...updated.rows[0],
      remoteCanceled: Boolean(remoteResult.remoteCanceled),
      retryRequired: Boolean(remoteResult.retryRequired),
      remoteStatus: remoteResult.remoteStatus || null,
      ...(remoteResult.reason ? { remoteReason: remoteResult.reason } : {}),
    };
  }
  return updated.rows[0];
}

async function refundLatest(pool, accountId) {
  const payment = await pool.query(
    `SELECT p.id, p.amount_cents FROM meu_backup_db.commercial_payments p
      JOIN meu_backup_db.commercial_invoices inv ON inv.id = p.invoice_id
      JOIN meu_backup_db.commercial_subscriptions s ON s.id = inv.subscription_id
     WHERE s.account_id = $1 AND p.status = 'approved'
     ORDER BY p.id DESC LIMIT 1`,
    [accountId],
  );
  if (!payment.rows[0]) refuse(409, 'pagamento_ausente');
  await pool.query(
    `INSERT INTO meu_backup_db.commercial_refunds (payment_id, amount_cents, status, simulated) VALUES ($1,$2,'refunded',true)`,
    [payment.rows[0].id, payment.rows[0].amount_cents],
  );
  await pool.query(`UPDATE meu_backup_db.commercial_payments SET status = 'refunded' WHERE id = $1`, [payment.rows[0].id]);
  await pool.query(
    `UPDATE meu_backup_db.commercial_invoices SET status = 'void'
      WHERE id = (SELECT invoice_id FROM meu_backup_db.commercial_payments WHERE id = $1)`,
    [payment.rows[0].id],
  );
  await pool.query(
    `UPDATE meu_backup_db.commercial_subscriptions SET status = 'canceled' WHERE account_id = $1`,
    [accountId],
  );
  return { status: 'refunded', simulated: true };
}

async function openDispute(pool, accountId) {
  const payment = await pool.query(
    `SELECT p.id, p.amount_cents FROM meu_backup_db.commercial_payments p
      JOIN meu_backup_db.commercial_invoices inv ON inv.id = p.invoice_id
      JOIN meu_backup_db.commercial_subscriptions s ON s.id = inv.subscription_id
     WHERE s.account_id = $1 AND p.status = 'approved' ORDER BY p.id DESC LIMIT 1`,
    [accountId],
  );
  if (!payment.rows[0]) refuse(409, 'pagamento_ausente');
  const externalId = `mock_cb_${payment.rows[0].id}`;
  await pool.query(
    `INSERT INTO meu_backup_db.commercial_disputes (payment_id, external_id, status, amount_cents) VALUES ($1,$2,'opened',$3)`,
    [payment.rows[0].id, externalId, payment.rows[0].amount_cents],
  );
  await pool.query(`UPDATE meu_backup_db.commercial_payments SET status = 'chargeback' WHERE id = $1`, [payment.rows[0].id]);
  await pool.query(`UPDATE meu_backup_db.commercial_subscriptions SET status = 'past_due' WHERE account_id = $1`, [accountId]);
  return { status: 'opened', externalId };
}

async function requestChange(pool, accountId, input, mode) {
  const { isVersionedJourneyEnabled } = require('./versionedJourneyFlags');
  const { ignoreClientTotal } = require('./applyPendingChange');
  const body = ignoreClientTotal(Array.isArray(input) ? { keys: input } : (input || {}));
  let priced;
  let requested;
  if (isVersionedJourneyEnabled() && Array.isArray(body.establishments)) {
    const { normalizeDraftSelection } = require('./draftSelection');
    const { priceDraftSelection } = require('./versionedQuote');
    requested = normalizeDraftSelection({ establishments: body.establishments }, { versioned: true });
    priced = await priceDraftSelection(pool, requested);
  } else {
    requested = Array.isArray(body.keys) ? body.keys.map(String) : [];
    priced = await priceSelection(pool, requested, mode);
  }
  const sub = await pool.query(
    `SELECT id, amount_cents FROM meu_backup_db.commercial_subscriptions WHERE account_id = $1 ORDER BY id DESC LIMIT 1`,
    [accountId],
  );
  if (!sub.rows[0]) refuse(404, 'assinatura_ausente');
  await pool.query(
    `UPDATE meu_backup_db.commercial_change_requests
        SET status = 'canceled'
      WHERE subscription_id = $1 AND status = 'pending'`,
    [sub.rows[0].id],
  );
  const created = await pool.query(
    `INSERT INTO meu_backup_db.commercial_change_requests
       (subscription_id, status, requested_keys, amount_cents, apply_at, proportional)
     VALUES ($1,'pending',$2::jsonb,$3,'next_cycle',false)
     RETURNING id, amount_cents, apply_at, proportional`,
    [sub.rows[0].id, JSON.stringify(requested), priced.totalCents],
  );
  return created.rows[0];
}

async function cancelPendingChange(pool, accountId) {
  const pending = await pool.query(
    `SELECT r.id
       FROM meu_backup_db.commercial_change_requests r
       JOIN meu_backup_db.commercial_subscriptions s ON s.id = r.subscription_id
      WHERE s.account_id = $1 AND r.status = 'pending'
      ORDER BY r.id DESC
      LIMIT 1`,
    [accountId],
  );
  if (!pending.rows[0]) refuse(404, 'alteracao_ausente');
  const updated = await pool.query(
    `UPDATE meu_backup_db.commercial_change_requests
        SET status = 'canceled'
      WHERE id = $1 AND status = 'pending'
      RETURNING id`,
    [pending.rows[0].id],
  );
  if (!updated.rows[0]) refuse(409, 'alteracao_ausente');
  const subscription = await pool.query(
    `SELECT amount_cents
       FROM meu_backup_db.commercial_subscriptions
      WHERE account_id = $1
      ORDER BY id DESC
      LIMIT 1`,
    [accountId],
  );
  return {
    status: 'canceled',
    immediate: false,
    subscriptionAmountCents: Number(subscription.rows[0].amount_cents),
  };
}

module.exports = {
  applyEvent,
  markReturned,
  financeForAccount,
  openNextCycle,
  cancelSubscription,
  refundLatest,
  openDispute,
  requestChange,
  cancelPendingChange,
};
