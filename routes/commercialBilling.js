'use strict';

const {
  isCommercialBillingEnabled,
  isCommercialCheckoutEnabled,
  isCommercialMockGatewayEnabled,
  isMercadoPagoSandboxEnabled,
  isMercadoPagoActive,
  isCommercialWebhooksEnabled,
  isFinancePortalEnabled,
  isSubscriptionChangesEnabled,
  isCommercialDemoEnabled,
} = require('../commercial/flags');
const billing = require('../commercial/billingCore');
const { verifyWebhookSignature, assertCheckoutReady } = require('../commercial/mercadoPagoSubscriptionProvider');
const { reconcileMercadoPago, reconcileKnownPayment } = require('../commercial/mercadoPagoReconcile');
const { financeForAccount } = require('../commercial/billingCore');
const { provisionAfterPayment } = require('../commercial/provisionAfterPayment');

const MOCK_WEBHOOK_SECRET = 'saas-mock-webhook-not-a-secret';
const webhookHits = new Map();

function allowWebhook(req, res) {
  const now = Date.now();
  const key = String((req.socket && req.socket.remoteAddress) || 'local');
  const recent = (webhookHits.get(key) || []).filter((at) => now - at < 60000);
  if (recent.length >= 60) {
    res.status(429).json({ error: 'limite_webhook' });
    return false;
  }
  recent.push(now);
  webhookHits.set(key, recent);
  return true;
}

function billingEnabled(res) {
  if (!isCommercialBillingEnabled() || !isCommercialCheckoutEnabled()) {
    res.status(404).json({ error: 'not_found' });
    return false;
  }
  return true;
}

function resolvePortalReturnUrl() {
  const configured = String(process.env.SAAS_COMMERCIAL_PORTAL_RETURN_URL || '').trim();
  const raw = configured || (process.env.NODE_ENV === 'production' ? '' : 'http://127.0.0.1:3020/comercial/portal');
  if (!raw) {
    const error = new Error('url_retorno_comercial_nao_configurada');
    error.status = 503;
    throw error;
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    const error = new Error('url_retorno_comercial_invalida');
    error.status = 503;
    throw error;
  }

  const localHost = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  if (!['http:', 'https:'].includes(parsed.protocol)
      || (process.env.NODE_ENV === 'production' && parsed.protocol !== 'https:')
      || (!localHost && parsed.protocol !== 'https:')
      || parsed.username || parsed.password) {
    const error = new Error('url_retorno_comercial_insegura');
    error.status = 503;
    throw error;
  }
  return parsed.toString();
}

function providerName() {
  const mock = isCommercialMockGatewayEnabled();
  const mercadoPago = isMercadoPagoActive();
  if (mock && mercadoPago) {
    const error = new Error('provedor_ambiguo');
    error.status = 409;
    throw error;
  }
  if (mercadoPago) return 'mercadopago';
  if (mock) return 'mock';
  const error = new Error('not_found');
  error.status = 404;
  throw error;
}

function isLoopback(req) {
  const address = (req.socket && req.socket.remoteAddress) || '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function mountBilling(router, { pool, account }) {
  router.post('/drafts/:publicId/checkout', account, async (req, res, next) => {
    try {
      if (!billingEnabled(res)) return undefined;
      const name = providerName();
      const draft = await require('../commercial/commercialJourney').loadDraft(
        pool, req.params.publicId, req.headers['x-draft-secret'],
      );
      const payer = await pool.query(
        `SELECT email FROM meu_backup_db.commercial_accounts WHERE id = $1`,
        [req.commercialAccountId],
      );
      const opened = await billing.openCheckout(pool, {
        draft,
        accountId: req.commercialAccountId,
        providerName: name,
        idempotencyKey: req.headers['idempotency-key'],
        simulateTimeout: req.body && req.body.simulateTimeout === true && name === 'mock',
        failPersistRemote: req.body && req.body.failPersistRemote === true && name === 'mock' && isLoopback(req),
        payerEmail: payer.rows[0] && payer.rows[0].email,
        backUrl: resolvePortalReturnUrl(),
      });
      return res.status(opened.reused ? 200 : 201).json({
        ...opened,
        ignoredClientTotal: req.body && req.body.totalCents,
        grantsEntitlement: false,
        provisionsOperations: false,
      });
    } catch (error) {
      if (error.checkout) {
        return res.status(error.status || 504).json({
          error: error.message,
          checkout: error.checkout,
          retry: true,
        });
      }
      return next(error);
    }
  });

  router.post('/checkouts/:publicId/return', account, async (req, res, next) => {
    try {
      if (!billingEnabled(res)) return undefined;
      const result = await billing.markReturned(pool, req.commercialAccountId, req.params.publicId);
      if (result.provider !== 'mercadopago') return res.json(result);
      try {
        assertCheckoutReady();
      } catch (_error) {
        return res.json({ status: result.status, confirmed: false });
      }
      const synced = await reconcileKnownPayment(pool, result.externalReference);
      const provisioning = synced.confirmed === true
        ? await provisionAfterPayment(pool, { applied: { applied: true, paymentStatus: 'approved' }, externalReference: result.externalReference })
        : null;
      return res.json({ status: result.status, confirmed: synced.confirmed === true, consulted: true, provisioning });
    } catch (error) { return next(error); }
  });

  router.post('/billing/mock/confirm', account, async (req, res, next) => {
    try {
      if (!billingEnabled(res) || !isCommercialMockGatewayEnabled() || !isLoopback(req)) {
        return res.status(404).json({ error: 'not_found' });
      }
      const finance = await financeForAccount(pool, req.commercialAccountId);
      if (!finance.subscription) return res.status(404).json({ error: 'assinatura_ausente' });
      const checkout = await pool.query(
        `SELECT c.public_id, c.external_reference, c.amount_cents, c.currency FROM meu_backup_db.commercial_checkouts c
          JOIN meu_backup_db.commercial_subscriptions s ON s.checkout_id = c.id
         WHERE s.public_id = $1 AND c.account_id = $2`,
        [finance.subscription.public_id, req.commercialAccountId],
      );
      const status = ['approved', 'pending', 'refused'].includes(req.body && req.body.outcome)
        ? req.body.outcome
        : 'approved';
      const applied = await billing.applyEvent(pool, {
        provider: 'mock',
        externalEventId: `mock:${checkout.rows[0].public_id}:${req.body.eventId || status}:${finance.invoices.length}`,
        externalPaymentId: `mock_pay_${checkout.rows[0].public_id}_${req.body.eventId || status}_${finance.invoices.length}`,
        topic: 'payment',
        externalReference: checkout.rows[0].external_reference,
        paymentStatus: status,
        amountCents: checkout.rows[0].amount_cents,
        currency: checkout.rows[0].currency,
        sequence: Number(req.body && req.body.sequence) || finance.payments.length + 1,
      });
      if (!applied.applied || applied.paymentStatus !== status) {
        return res.status(409).json({ error: 'pagamento_nao_aplicado', ...applied, simulated: true });
      }
      let provisioning = null;
      if (status === 'approved' && require('../commercial/flags').isFlagOn('SAAS_SELF_SERVICE_PROVISIONING_ENABLED')) {
        provisioning = await require('../commercial/provisioningOrchestrator').runProvisioning(pool, {
          subscriptionPublicId: finance.subscription.public_id,
        });
      }
      return res.json({ ...applied, simulated: true, provisioning });
    } catch (error) { return next(error); }
  });

  router.post('/webhooks/mock', async (req, res, next) => {
    try {
      if (!isCommercialWebhooksEnabled() || !isCommercialMockGatewayEnabled() || !isLoopback(req)) {
        return res.status(404).json({ error: 'not_found' });
      }
      const sig = verifyWebhookSignature({
        xSignature: req.headers['x-signature'],
        xRequestId: req.headers['x-request-id'],
        dataId: req.body && req.body.dataId,
        secret: MOCK_WEBHOOK_SECRET,
      });
      if (!sig.ok) return res.status(401).json({ error: 'webhook_invalido' });
      const applied = await billing.applyEvent(pool, {
        provider: 'mock',
        externalEventId: String(req.body.eventId),
        externalPaymentId: String(req.body.paymentId),
        topic: 'payment',
        externalReference: req.body.externalReference,
        paymentStatus: req.body.paymentStatus,
        amountCents: req.body.amountCents,
        currency: req.body.currency || 'BRL',
        sequence: Number(req.body.sequence || 1),
      });
      const provisioning = await provisionAfterPayment(pool, {
        applied,
        externalReference: req.body.externalReference,
      });
      return res.json(provisioning ? { ...applied, provisioning } : applied);
    } catch (error) { return next(error); }
  });

  router.post('/webhooks/mercadopago', async (req, res, next) => {
    try {
      if (!isCommercialWebhooksEnabled() || !isMercadoPagoActive()) {
        return res.status(404).json({ error: 'not_found' });
      }
      if (!allowWebhook(req, res)) return undefined;
      const secret = process.env.MERCADO_PAGO_SAAS_WEBHOOK_SECRET || '';
      const dataId = req.body && req.body.data && req.body.data.id;
      const sig = verifyWebhookSignature({
        xSignature: req.headers['x-signature'],
        xRequestId: req.headers['x-request-id'],
        dataId,
        secret,
      });
      if (!sig.ok) return res.status(401).json({ error: 'webhook_invalido' });
      const reconciled = await reconcileMercadoPago(pool, {
        topic: (req.body && (req.body.type || req.body.topic)) || 'payment',
        dataId: String(dataId),
      });
      const provisioning = await provisionAfterPayment(pool, {
        applied: reconciled,
        externalReference: reconciled && reconciled.externalReference,
      });
      return res.status(200).json(provisioning ? { ...reconciled, provisioning } : reconciled);
    } catch (error) { return next(error); }
  });

  router.post('/billing/cycle', account, async (req, res, next) => {
    try {
      if (!billingEnabled(res)) return undefined;
      if (!isCommercialMockGatewayEnabled()) return res.status(404).json({ error: 'not_found' });
      return res.json(await billing.openNextCycle(pool, req.commercialAccountId));
    } catch (error) { return next(error); }
  });

  router.post('/billing/cancel', account, async (req, res, next) => {
    try {
      if (!billingEnabled(res)) return undefined;
      return res.json(await billing.cancelSubscription(pool, req.commercialAccountId));
    } catch (error) { return next(error); }
  });

  router.post('/billing/refund', account, async (req, res, next) => {
    try {
      if (!billingEnabled(res)) return undefined;
      if (!isCommercialMockGatewayEnabled()) return res.status(404).json({ error: 'not_found' });
      return res.json(await billing.refundLatest(pool, req.commercialAccountId));
    } catch (error) { return next(error); }
  });

  router.post('/billing/dispute', account, async (req, res, next) => {
    try {
      if (!billingEnabled(res)) return undefined;
      if (!isCommercialMockGatewayEnabled()) return res.status(404).json({ error: 'not_found' });
      return res.json(await billing.openDispute(pool, req.commercialAccountId));
    } catch (error) { return next(error); }
  });

  router.post('/billing/changes', account, async (req, res, next) => {
    try {
      if (!isSubscriptionChangesEnabled()) return res.status(404).json({ error: 'not_found' });
      const mode = isCommercialDemoEnabled() ? 'demonstration' : 'contract';
      const change = await billing.requestChange(
        pool, req.commercialAccountId, req.body || {}, mode,
      );
      return res.status(201).json({ ...change, immediate: false, proportional: false });
    } catch (error) { return next(error); }
  });

  router.post('/billing/changes/cancel', account, async (req, res, next) => {
    try {
      if (!isSubscriptionChangesEnabled()) return res.status(404).json({ error: 'not_found' });
      return res.json(await billing.cancelPendingChange(pool, req.commercialAccountId));
    } catch (error) { return next(error); }
  });

  router.get('/me/finance', account, async (req, res, next) => {
    try {
      if (!isFinancePortalEnabled()) return res.status(404).json({ error: 'not_found' });
      const finance = await financeForAccount(pool, req.commercialAccountId);
      return res.json({
        ...finance,
        fiscalDocument: false,
        simulated: isCommercialMockGatewayEnabled(),
        grantsEntitlement: false,
      });
    } catch (error) { return next(error); }
  });
}

module.exports = { mountBilling, MOCK_WEBHOOK_SECRET, resolvePortalReturnUrl };
