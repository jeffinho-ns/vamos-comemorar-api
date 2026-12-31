'use strict';

const { MercadoPagoSubscriptionProvider } = require('./mercadoPagoSubscriptionProvider');
const { applyEvent } = require('./billingLedger');

const BLOCKED = new Set([
  'sandbox_nao_autorizado',
  'producao_proibida',
  'credencial_saas_invalida',
  'credencial_de_outro_produto',
]);

async function remember(pool, eventId, topic, outcome) {
  await pool.query(
    `INSERT INTO meu_backup_db.commercial_webhook_events
       (provider, external_event_id, topic, outcome, payload)
     VALUES ('mercadopago', $1, $2, $3, '{"product":"agilizaiapp"}'::jsonb)
     ON CONFLICT (provider, external_event_id) DO NOTHING`,
    [eventId, String(topic || 'desconhecido').slice(0, 40), outcome],
  );
}

const PAYMENT_RANK = { pending: 1, approved: 2, refused: 2, refunded: 3, chargeback: 3 };

async function reconcileMercadoPago(pool, { topic, dataId, provider }) {
  const blockedId = `mp:${topic}:${dataId}`;
  const adapter = provider || new MercadoPagoSubscriptionProvider();
  let consulted;
  try {
    consulted = await adapter.consultNotification({ topic, dataId });
  } catch (error) {
    if (BLOCKED.has(error.message)) {
      await remember(pool, blockedId, topic, 'consulta_bloqueada');
      return { accepted: true, confirmed: false, reason: 'consulta_bloqueada' };
    }
    throw error;
  }
  const eventId = consulted && consulted.kind === 'payment'
    ? `mp:${topic}:${dataId}:${consulted.paymentStatus}`
    : blockedId;
  if (!consulted || consulted.kind === 'ignored') {
    await remember(pool, eventId, topic, 'produto_ignorado');
    return { accepted: true, confirmed: false, ignored: true };
  }
  if (consulted.kind !== 'payment') {
    await remember(pool, eventId, topic, 'assinatura_sem_pagamento');
    return { accepted: true, confirmed: false, reason: 'assinatura_sem_pagamento' };
  }
  if (!consulted.currency) {
    await remember(pool, `${eventId}:moeda_ausente`, topic, 'moeda_ausente');
    return { accepted: true, confirmed: false, reason: 'moeda_ausente' };
  }
  const applied = await applyEvent(pool, {
    provider: 'mercadopago',
    externalEventId: eventId,
    externalPaymentId: consulted.externalPaymentId,
    topic: String(topic || 'payment').slice(0, 40),
    externalReference: consulted.externalReference,
    paymentStatus: consulted.paymentStatus,
    amountCents: consulted.amountCents,
    currency: consulted.currency,
    sequence: PAYMENT_RANK[consulted.paymentStatus] || 1,
    providerSubscriptionId: consulted.providerSubscriptionId || null,
  });
  return {
    ...applied,
    confirmed: applied.paymentStatus === 'approved',
    consulted: true,
    externalReference: consulted.externalReference,
  };
}

async function reconcileKnownPayment(pool, externalReference, provider) {
  const adapter = provider || new MercadoPagoSubscriptionProvider();
  const found = await adapter.findApprovedPayment(externalReference);
  if (!found) return { confirmed: false, consulted: true };
  const applied = await reconcileMercadoPago(pool, {
    topic: 'payment',
    dataId: found.id,
    provider: adapter,
  });
  if (!applied.duplicate) {
    return { confirmed: applied.confirmed === true, consulted: true };
  }
  const local = await pool.query(
    `SELECT p.status
       FROM meu_backup_db.commercial_payments p
       JOIN meu_backup_db.commercial_invoices inv ON inv.id = p.invoice_id
       JOIN meu_backup_db.commercial_subscriptions s ON s.id = inv.subscription_id
       JOIN meu_backup_db.commercial_checkouts c ON c.id = s.checkout_id
      WHERE c.external_reference = $1 AND p.provider = 'mercadopago'
      ORDER BY p.id DESC
      LIMIT 1`,
    [externalReference],
  );
  return {
    confirmed: Boolean(local.rows[0] && local.rows[0].status === 'approved'),
    consulted: true,
    duplicate: true,
  };
}

module.exports = { reconcileMercadoPago, reconcileKnownPayment };
