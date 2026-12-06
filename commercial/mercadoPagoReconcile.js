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

async function reconcileMercadoPago(pool, { topic, dataId, provider }) {
  const eventId = `mp:${topic}:${dataId}`;
  const adapter = provider || new MercadoPagoSubscriptionProvider();
  let consulted;
  try {
    consulted = await adapter.consultNotification({ topic, dataId });
  } catch (error) {
    if (BLOCKED.has(error.message)) {
      await remember(pool, eventId, topic, 'consulta_bloqueada');
      return { accepted: true, confirmed: false, reason: 'consulta_bloqueada' };
    }
    throw error;
  }
  if (!consulted || consulted.kind === 'ignored') {
    await remember(pool, eventId, topic, 'produto_ignorado');
    return { accepted: true, confirmed: false, ignored: true };
  }
  if (consulted.kind !== 'payment') {
    await remember(pool, eventId, topic, 'assinatura_sem_pagamento');
    return { accepted: true, confirmed: false, reason: 'assinatura_sem_pagamento' };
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
    sequence: 1,
  });
  return {
    ...applied,
    confirmed: applied.paymentStatus === 'approved',
    consulted: true,
  };
}

module.exports = { reconcileMercadoPago };
