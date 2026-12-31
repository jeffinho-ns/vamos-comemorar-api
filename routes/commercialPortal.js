'use strict';

const crypto = require('crypto');
const express = require('express');
const { isCommercialPortalEnabled, isCommercialDemoEnabled, isCommercialOutboxEnabled } = require('../commercial/flags');
const { assertCommercialTestPool } = require('../commercial/portalGuard');
const { loadCatalog } = require('../commercial/catalogQuery');
const journey = require('../commercial/commercialJourney');
const { completeStep } = require('../commercial/onboardingCore');
const { setPublished } = require('../commercial/selfServicePublication');
const { issueOperationalSession } = require('../commercial/operationalIdentity');
const { mountBilling } = require('./commercialBilling');
const { setMailTransport } = require('../commercial/commercialMail');
const { deliverCommercialMail } = require('../services/commercialMailDelivery');
const {
  isCommercialMockGatewayEnabled,
  isMercadoPagoSandboxEnabled,
  isFinancePortalEnabled,
} = require('../commercial/flags');

const hits = new Map();

function limit(max) {
  return function rateLimit(req, res, next) {
    const now = Date.now();
    const key = `${req.ip}:${req.path}`;
    const recent = (hits.get(key) || []).filter((stamp) => now - stamp < 60000);
    if (recent.length >= max) return res.status(429).json({ error: 'muitas_tentativas' });
    recent.push(now);
    hits.set(key, recent);
    return next();
  };
}

const limitSignup = limit(10);
const limitLogin = limit(5);
const limitForgot = limit(5);
const limitReset = limit(8);
const limitVerify = limit(8);

function isLoopback(req) {
  const address = (req.socket && req.socket.remoteAddress) || '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function requireAccount(pool) {
  return async function accountGate(req, res, next) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const session = journey.readSession(token);
    if (!session) return res.status(401).json({ error: 'sessao_invalida' });
    try {
      const found = await pool.query(
        `SELECT session_version FROM meu_backup_db.commercial_accounts WHERE id = $1`,
        [session.accountId],
      );
      if (!found.rows[0] || Number(found.rows[0].session_version) !== Number(session.sv)) {
        return res.status(401).json({ error: 'sessao_invalida' });
      }
      req.commercialAccountId = session.accountId;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

function draftCredentials(req) {
  return {
    publicId: req.headers['x-draft-id'] || (req.body && req.body.draftId),
    secret: req.headers['x-draft-secret'] || (req.body && req.body.draftSecret),
  };
}

module.exports = function commercialPortal(pool) {
  const router = express.Router();
  const account = requireAccount(pool);
  setMailTransport(deliverCommercialMail);

  router.use((req, res, next) => {
    res.setHeader('x-correlation-id', req.headers['x-correlation-id'] || crypto.randomBytes(8).toString('hex'));
    if (!isCommercialPortalEnabled()) return res.status(404).json({ error: 'not_found' });
    return next();
  });

  router.use(async (_req, res, next) => {
    try {
      await assertCommercialTestPool(pool);
      return next();
    } catch (error) {
      console.error('[commercial] banco recusado');
      return res.status(503).json({ error: 'commercial_unavailable' });
    }
  });

  function fail(res, error) {
    const status = error.status || 500;
    if (status >= 500) console.error('[commercial]', error.message);
    return res.status(status).json({ error: status >= 500 ? 'erro_interno' : error.message });
  }

  async function replay(req, res, scope, status, body) {
    const key = req.headers['idempotency-key'];
    if (!key) return false;
    const found = await pool.query(
      `SELECT response_status, response_body
         FROM meu_backup_db.commercial_idempotency_keys
        WHERE scope = $1 AND idempotency_key = $2`,
      [scope, String(key).slice(0, 80)],
    );
    if (!found.rows[0]) return false;
    res.status(found.rows[0].response_status).json(found.rows[0].response_body);
    return true;
  }

  async function remember(req, scope, status, body) {
    const key = req.headers['idempotency-key'];
    if (!key) return;
    await pool.query(
      `INSERT INTO meu_backup_db.commercial_idempotency_keys (scope, idempotency_key, response_status, response_body)
       VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT DO NOTHING`,
      [scope, String(key).slice(0, 80), status, JSON.stringify(body)],
    );
  }

  router.get('/config', async (_req, res) => {
    const flags = require('../commercial/flags');
    res.json({
      portal: true,
      demo: isCommercialDemoEnabled(),
      checkout: flags.isCommercialCheckoutEnabled(),
      mockGateway: isCommercialMockGatewayEnabled(),
      mercadoPago: flags.isMercadoPagoActive(),
      financePortal: isFinancePortalEnabled(),
      provisioning: flags.isFlagOn('SAAS_SELF_SERVICE_PROVISIONING_ENABLED'),
      versionedJourney: require('../commercial/versionedJourneyFlags').isVersionedJourneyEnabled(),
      versionedCheckout: require('../commercial/versionedJourneyFlags').versionedCheckoutEnabled(),
    });
  });

  router.get('/catalog', async (_req, res, next) => {
    try {
      res.json({ items: await loadCatalog(pool, 'contract') });
    } catch (error) { next(error); }
  });

  router.get('/demo/catalog', async (_req, res, next) => {
    try {
      if (!isCommercialDemoEnabled()) return res.status(404).json({ error: 'not_found' });
      return res.json({ demonstration: true, items: await loadCatalog(pool, 'demonstration') });
    } catch (error) { return next(error); }
  });

  // Isolated preview; never creates drafts, subscriptions, grants or payments.
  router.get('/pricing/offers', async (_req, res, next) => {
    if (process.env.COMMERCIAL_PRICING_PREVIEW_ENABLED !== 'true') return res.sendStatus(404);
    try {
      const { rows } = await pool.query(`SELECT DISTINCT ON (offer_key) offer_key, version, amount_cents, module_keys
        FROM meu_backup_db.commercial_offer_versions ORDER BY offer_key, version DESC`);
      const checkoutEnabled = require('../commercial/versionedJourneyFlags').versionedCheckoutEnabled();
      return res.json({ offers: rows, checkoutEnabled, billingUnit: 'establishment', setupCents: 0 });
    } catch (error) { return next(error); }
  });

  router.post('/pricing/preview', limit(30), async (req, res, next) => {
    if (process.env.COMMERCIAL_PRICING_PREVIEW_ENABLED !== 'true') return res.sendStatus(404);
    try {
      const { rows } = await pool.query(`SELECT DISTINCT ON (offer_key) offer_key, version, amount_cents, module_keys
        FROM meu_backup_db.commercial_offer_versions ORDER BY offer_key, version DESC`);
      const { MODULE_PRICES, PACKAGES } = require('../commercial/approvedPricingPolicy');
      const modulePrices = Object.create(null);
      const packages = Object.create(null);
      for (const row of rows) {
        if (Object.hasOwn(MODULE_PRICES, row.offer_key)) modulePrices[row.offer_key] = row.amount_cents;
        if (Object.hasOwn(PACKAGES, row.offer_key)) packages[row.offer_key] = { amountCents: row.amount_cents, modules: row.module_keys };
      }
      if (Object.keys(modulePrices).length !== Object.keys(MODULE_PRICES).length || Object.keys(packages).length !== Object.keys(PACKAGES).length) return res.status(503).json({error:'pricing_unavailable'});
      try {
        const quoted = require('../commercial/pricingPreview').previewPricing(req.body || {}, {modulePrices, packages});
        const checkoutEnabled = require('../commercial/versionedJourneyFlags').versionedCheckoutEnabled();
        return res.json(require('../commercial/publicPreview').publicPricingPreview(quoted, checkoutEnabled));
      } catch (error) { return res.status(400).json({error:'invalid_pricing_selection'}); }
    } catch (error) { return next(error); }
  });

  router.get('/cep/:postalCode', (req, res) => {
    try {
      const found = journey.lookupCep(req.params.postalCode);
      res.json({ found: Boolean(found), address: found, source: 'mock' });
    } catch (error) { fail(res, error); }
  });

  router.post('/drafts', async (_req, res, next) => {
    try { res.status(201).json(await journey.createDraft(pool)); }
    catch (error) { next(error); }
  });

  router.get('/drafts/:publicId', async (req, res, next) => {
    try {
      const draft = await journey.loadDraft(pool, req.params.publicId, draftCredentials(req).secret);
      res.json({ publicId: draft.public_id, status: draft.status, selection: draft.selection, expiresAt: draft.expires_at });
    } catch (error) { next(error); }
  });

  router.put('/drafts/:publicId/selection', async (req, res, next) => {
    try {
      const creds = draftCredentials(req);
      const draft = await journey.loadDraft(pool, req.params.publicId, creds.secret);
      const { normalizeDraftSelection } = require('../commercial/draftSelection');
      const { isVersionedJourneyEnabled } = require('../commercial/versionedJourneyFlags');
      const selection = normalizeDraftSelection(req.body || {}, { versioned: isVersionedJourneyEnabled() });
      await journey.saveSelection(pool, draft, selection);
      res.json({ status: draft.status, selection });
    } catch (error) { next(error); }
  });

  router.post('/drafts/:publicId/preview', async (req, res, next) => {
    try {
      const draft = await journey.loadDraft(pool, req.params.publicId, draftCredentials(req).secret);
      const mode = isCommercialDemoEnabled() ? 'demonstration' : 'contract';
      const priced = await journey.priceDraft(pool, draft.selection, mode);
      const checkoutEnabled = require('../commercial/versionedJourneyFlags').versionedCheckoutEnabled();
      return res.json(require('../commercial/publicPreview').publicDraftPreview(priced, {
        checkoutEnabled,
        ignoredClientTotal: req.body && req.body.totalCents,
      }));
    } catch (error) { return next(error); }
  });

  router.post('/drafts/:publicId/review', account, async (req, res, next) => {
    try {
      if (await replay(req, res, 'review')) return undefined;
      const draft = await journey.loadDraft(pool, req.params.publicId, draftCredentials(req).secret);
      const mode = isCommercialDemoEnabled() ? 'demonstration' : 'contract';
      const result = await journey.reviewDraft(pool, draft, mode, req.commercialAccountId);
      const body = { ...result, ignoredClientTotal: req.body && req.body.totalCents };
      await remember(req, 'review', 200, body);
      return res.json(body);
    } catch (error) { return next(error); }
  });

  router.post('/signup', limitSignup, async (req, res, next) => {
    try {
      if (await replay(req, res, 'signup')) return undefined;
      const body = await journey.signup(pool, {
        ...req.body,
        draft: draftCredentials(req),
      });
      await remember(req, 'signup', 200, body);
      return res.json(body);
    } catch (error) { return next(error); }
  });

  router.post('/email/verify', limitVerify, async (req, res, next) => {
    try { res.json(await journey.verifyEmail(pool, req.body.token)); }
    catch (error) { next(error); }
  });

  router.post('/login', limitLogin, async (req, res, next) => {
    try { res.json(await journey.login(pool, req.body.email, req.body.password)); }
    catch (error) { next(error); }
  });

  router.post('/password/forgot', limitForgot, async (req, res, next) => {
    try { res.json(await journey.requestReset(pool, req.body.email)); }
    catch (error) { next(error); }
  });

  router.post('/password/reset', limitReset, async (req, res, next) => {
    try { res.json(await journey.resetPassword(pool, req.body.token, req.body.password)); }
    catch (error) { next(error); }
  });

  router.get('/dev/outbox', (req, res) => {
    if (!isCommercialDemoEnabled() || !isCommercialOutboxEnabled() || !isLoopback(req)) {
      return res.status(404).json({ error: 'not_found' });
    }
    if (req.query.demo != null) return res.status(404).json({ error: 'not_found' });
    return res.json({ messages: journey.readOutbox(req.query.email).map((item) => ({
      to: item.to, purpose: item.purpose, token: item.token, at: item.at,
    })) });
  });

  router.get('/me', account, async (req, res, next) => {
    try { res.json(await journey.portalSnapshot(pool, req.commercialAccountId)); }
    catch (error) { next(error); }
  });

  router.get('/me/usage', account, async (req, res, next) => {
    try {
      const policies = await pool.query(
        `SELECT p.establishment_id, p.module_key, p.period, p.included_quantity, p.overage_amount_cents,
                p.alert_threshold, p.hard_limit, p.unlimited, p.overage_billing_enabled
           FROM meu_backup_db.commercial_usage_policies p
           JOIN meu_backup_db.commercial_identity_links l ON l.organization_id = p.organization_id
          WHERE l.account_id = $1
          ORDER BY p.establishment_id, p.module_key`,
        [req.commercialAccountId],
      );
      res.json({
        policies: policies.rows,
        overageBillingEnabled: false,
        unlimited: false,
        note: 'Franquias ainda sem quantidade definida. Cobrança de excedente desligada.',
      });
    } catch (error) {
      if (error && error.code === '42P01') return res.json({ policies: [], overageBillingEnabled: false, unlimited: false });
      return next(error);
    }
  });

  router.post('/me/operational-session', account, async (req, res, next) => {
    try { res.json(await issueOperationalSession(pool, req.commercialAccountId)); }
    catch (error) { next(error); }
  });

  router.put('/me/password', account, async (req, res, next) => {
    try {
      res.json(await journey.changePassword(
        pool, req.commercialAccountId, req.body.currentPassword, req.body.nextPassword,
      ));
    } catch (error) { next(error); }
  });

  router.put('/business', account, async (req, res, next) => {
    try { res.json(await journey.saveBusiness(pool, req.commercialAccountId, req.body)); }
    catch (error) { next(error); }
  });

  mountBilling(router, { pool, account });

  router.post('/onboarding/:flowKey/publication', account, async (req, res, next) => {
    try {
      res.json(await setPublished(pool, req.commercialAccountId, req.params.flowKey, req.body.published === true));
    } catch (error) { next(error); }
  });

  router.post('/onboarding/:flowKey/:stepKey', account, async (req, res, next) => {
    try {
      res.json(await completeStep(pool, req.commercialAccountId, req.params.flowKey, req.params.stepKey, req.body));
    } catch (error) { next(error); }
  });

  router.use((error, _req, res, _next) => fail(res, error));
  return router;
};
