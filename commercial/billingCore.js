'use strict';

const crypto = require('crypto');
const { assertPilotEmail, isNewSalesPaused } = require('./flags');
const { priceDraft } = require('./draftPricing');
const { readStoredSelection, isVersionedSelection } = require('./draftSelection');
const { persistSubscriptionHouses } = require('./persistVersionedQuote');
const { versionedCheckoutEnabled } = require('./versionedJourneyFlags');
const { now } = require('./billingClock');
const MockPaymentProvider = require('./mockPaymentProvider');
const { MercadoPagoSubscriptionProvider, assertCheckoutReady } = require('./mercadoPagoSubscriptionProvider');

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

function providerFor(name) {
  if (name === 'mock') return new MockPaymentProvider();
  if (name === 'mercadopago') return new MercadoPagoSubscriptionProvider();
  refuse(409, 'provedor_ambiguo');
}

async function latestQuote(client, draftId) {
  const found = await client.query(
    `SELECT id, total_cents, currency, valid_until, purpose
       FROM meu_backup_db.commercial_quotes
      WHERE draft_id = $1 ORDER BY version DESC LIMIT 1`,
    [draftId],
  );
  return found.rows[0] || null;
}

async function repairProviderLink(pool, checkout, providerName) {
  const current = await pool.query(
    `SELECT s.id, s.provider_subscription_id
       FROM meu_backup_db.commercial_subscriptions s
       JOIN meu_backup_db.commercial_checkouts c ON c.id = s.checkout_id
      WHERE c.external_reference = $1`,
    [checkout.external_reference],
  );
  if (!current.rows[0] || current.rows[0].provider_subscription_id) return false;
  let remoteId = null;
  if (providerName === 'mock') remoteId = `mock_sub_${checkout.external_reference}`;
  if (providerName === 'mercadopago') {
    try {
      remoteId = await new MercadoPagoSubscriptionProvider().searchByExternalReference(checkout.external_reference);
    } catch (error) {
      if (['sandbox_nao_autorizado', 'producao_proibida', 'credencial_saas_invalida', 'credencial_de_outro_produto', 'referencia_ambigua'].includes(error.message)) {
        return false;
      }
      throw error;
    }
  }
  if (!remoteId) return false;
  await pool.query(
    `UPDATE meu_backup_db.commercial_subscriptions
        SET provider_subscription_id = $2
      WHERE id = $1 AND provider_subscription_id IS NULL`,
    [current.rows[0].id, remoteId],
  );
  return true;
}

async function openCheckout(pool, input) {
  const { draft, accountId, providerName, idempotencyKey, simulateTimeout, payerEmail, backUrl, failPersistRemote } = input;
  if (Number(draft.account_id) !== Number(accountId)) refuse(404, 'rascunho_nao_encontrado');
  if (providerName === 'mercadopago') assertCheckoutReady();
  const client = await pool.connect();
  let checkoutRow = null;
  let subscriptionPublicId = null;
  let amountCents = null;
  let currency = 'BRL';
  try {
    await client.query('BEGIN');
    const locked = await client.query(
      `SELECT id, account_id, status, selection FROM meu_backup_db.commercial_drafts WHERE id = $1 FOR UPDATE`,
      [draft.id],
    );
    const current = locked.rows[0];
    if (!current || current.status !== 'awaiting_checkout') refuse(409, 'checkout_indisponivel');
    const existing = await client.query(
      `SELECT public_id, status, amount_cents, provider, external_reference, draft_id, init_point
         FROM meu_backup_db.commercial_checkouts WHERE draft_id = $1 ORDER BY id DESC LIMIT 1`,
      [draft.id],
    );
    if (existing.rows[0]) {
      if (existing.rows[0].provider !== providerName) refuse(409, 'provedor_divergente');
      const quote = await latestQuote(client, draft.id);
      if (!quote || Number(quote.total_cents) !== Number(existing.rows[0].amount_cents)) refuse(409, 'cotacao_desatualizada');
      await client.query('COMMIT');
      checkoutRow = existing.rows[0];
    } else {
      if (idempotencyKey) {
        const same = await client.query(
          `SELECT public_id, status, amount_cents, provider, external_reference, draft_id, init_point
             FROM meu_backup_db.commercial_checkouts
            WHERE account_id = $1 AND idempotency_key = $2`,
          [accountId, String(idempotencyKey).slice(0, 80)],
        );
        if (same.rows[0]) {
          if (Number(same.rows[0].draft_id) !== Number(draft.id) || same.rows[0].provider !== providerName) {
            refuse(409, 'idempotencia_divergente');
          }
          const quote = await latestQuote(client, draft.id);
          if (!quote || Number(quote.total_cents) !== Number(same.rows[0].amount_cents)) refuse(409, 'idempotencia_divergente');
          await client.query('COMMIT');
          checkoutRow = same.rows[0];
        }
      }
      if (checkoutRow) {
        /* chave já persistida por outra tentativa */
      } else {
      if (isNewSalesPaused()) refuse(409, 'contratacao_pausada');
      assertPilotEmail(payerEmail);
      const quote = await latestQuote(client, draft.id);
      if (!quote) refuse(409, 'cotacao_ausente');
      if (new Date(quote.valid_until).getTime() < now().getTime()) refuse(409, 'cotacao_expirada');
      const selection = readStoredSelection(current.selection);
      if (isVersionedSelection(selection) && !versionedCheckoutEnabled()) refuse(409, 'checkout_versionado_indisponivel');
      const priced = await priceDraft(client, selection, quote.purpose === 'demonstration' ? 'demonstration' : 'contract');
      if (priced.totalCents !== Number(quote.total_cents)) refuse(409, 'cotacao_desatualizada');
      const publicId = crypto.randomUUID();
      const externalReference = `saas:${publicId}`;
      amountCents = priced.totalCents;
      currency = quote.currency || 'BRL';
      const checkout = await client.query(
        `INSERT INTO meu_backup_db.commercial_checkouts
           (public_id, account_id, draft_id, quote_id, provider, status, amount_cents, currency, idempotency_key, external_reference)
         VALUES ($1,$2,$3,$4,$5,'open',$6,$7,$8,$9)
         RETURNING id, public_id, status, amount_cents, provider, external_reference`,
        [publicId, accountId, draft.id, quote.id, providerName, priced.totalCents, currency, idempotencyKey || null, externalReference],
      );
      const subscription = await client.query(
        `INSERT INTO meu_backup_db.commercial_subscriptions
           (public_id, account_id, checkout_id, status, amount_cents, currency, current_period_end)
         VALUES ($1,$2,$3,'incomplete',$4,$5,$6)
         RETURNING id, public_id`,
        [crypto.randomUUID(), accountId, checkout.rows[0].id, priced.totalCents, currency, new Date(now().getTime() + 30 * 86400000)],
      );
      if (isVersionedSelection(selection)) {
        await persistSubscriptionHouses(client, subscription.rows[0].id, priced);
      } else {
        for (const line of priced.lines) {
          await client.query(
            `INSERT INTO meu_backup_db.commercial_subscription_items
               (subscription_id, item_key, unit_cents, quantity, status)
             VALUES ($1,$2,$3,$4,'pending')`,
            [subscription.rows[0].id, line.itemKey, line.unitCents, line.quantity || 1],
          );
        }
      }
      await client.query(
        `INSERT INTO meu_backup_db.commercial_invoices
           (subscription_id, cycle, status, amount_cents, currency, due_at)
         VALUES ($1,1,'open',$2,$3,$4)`,
        [subscription.rows[0].id, priced.totalCents, currency, now()],
      );
      await client.query('COMMIT');
      checkoutRow = checkout.rows[0];
      subscriptionPublicId = subscription.rows[0].public_id;
      }
    }
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* já encerrada */ }
    if (error.code === '23505') {
      const winner = await pool.query(
        `SELECT public_id, status, amount_cents, provider, external_reference, init_point
           FROM meu_backup_db.commercial_checkouts WHERE draft_id = $1 ORDER BY id DESC LIMIT 1`,
        [draft.id],
      );
      if (winner.rows[0]) {
        if (winner.rows[0].provider !== providerName) refuse(409, 'provedor_divergente');
        await repairProviderLink(pool, winner.rows[0], providerName);
        return { checkout: winner.rows[0], reused: true, simulated: providerName === 'mock', initPoint: winner.rows[0].init_point || null };
      }
    }
    throw error;
  } finally {
    client.release();
  }
  if (!subscriptionPublicId) {
    const linked = await pool.query(
      `SELECT s.public_id, s.provider_subscription_id, s.amount_cents, trim(s.currency) AS currency
         FROM meu_backup_db.commercial_subscriptions s
         JOIN meu_backup_db.commercial_checkouts c ON c.id = s.checkout_id
        WHERE c.external_reference = $1`,
      [checkoutRow.external_reference],
    );
    if (providerName === 'mercadopago' && linked.rows[0] && !linked.rows[0].provider_subscription_id && !checkoutRow.init_point) {
      subscriptionPublicId = linked.rows[0].public_id;
      amountCents = Number(linked.rows[0].amount_cents);
      currency = linked.rows[0].currency || 'BRL';
    } else {
      await repairProviderLink(pool, checkoutRow, providerName);
      return { checkout: checkoutRow, reused: true, simulated: checkoutRow.provider === 'mock', initPoint: checkoutRow.init_point || null };
    }
  }
  let remote = null;
  try {
    remote = await providerFor(providerName).createSubscription({
      externalReference: checkoutRow.external_reference,
      amountCents,
      currency,
      payerEmail,
      backUrl,
      simulateTimeout,
    });
    if (failPersistRemote) {
      const error = new Error('persistencia_interrompida');
      error.status = 500;
      error.maybeCreated = true;
      error.checkout = checkoutRow;
      throw error;
    }
    if (remote && remote.providerSubscriptionId) {
      await pool.query(
        `UPDATE meu_backup_db.commercial_subscriptions
            SET provider_subscription_id = $2
          WHERE public_id = $1 AND provider_subscription_id IS NULL`,
        [subscriptionPublicId, remote.providerSubscriptionId],
      );
    }
    if (remote && remote.initPoint) {
      await pool.query(
        `UPDATE meu_backup_db.commercial_checkouts SET init_point = $2 WHERE public_id = $1 AND init_point IS NULL`,
        [checkoutRow.public_id, remote.initPoint],
      );
    }
  } catch (error) {
    error.checkout = checkoutRow;
    throw error;
  }
  return {
    checkout: checkoutRow,
    subscriptionId: subscriptionPublicId,
    simulated: providerName === 'mock',
    initPoint: remote ? remote.initPoint : null,
    reused: false,
  };
}

const ledger = require('./billingLedger');

module.exports = {
  openCheckout,
  applyEvent: ledger.applyEvent,
  markReturned: ledger.markReturned,
  financeForAccount: ledger.financeForAccount,
  openNextCycle: ledger.openNextCycle,
  cancelSubscription: ledger.cancelSubscription,
  refundLatest: ledger.refundLatest,
  openDispute: ledger.openDispute,
  requestChange: ledger.requestChange,
  cancelPendingChange: ledger.cancelPendingChange,
};
