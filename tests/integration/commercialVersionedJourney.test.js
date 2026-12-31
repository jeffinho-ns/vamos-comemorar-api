'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const { Pool } = require('pg');
const { assertIsolatedDatabase } = require('../../scripts/saas/assert_isolated_database');
const { createHmac } = require('crypto');
const commercialPortal = require('../../routes/commercialPortal');
const { runProvisioning } = require('../../commercial/provisioningOrchestrator');
const { MOCK_WEBHOOK_SECRET } = require('../../routes/commercialBilling');

const TEST_URL = process.env.SAAS_TEST_DATABASE_URL;
const SECRET = 'Phase2-Portal-Secret-With-Entropy-32!';
const PASSWORD = 'SenhaFase2-10';

function signMock(dataId) {
  const ts = String(Math.floor(Date.now() / 1000));
  const v1 = createHmac('sha256', MOCK_WEBHOOK_SECRET).update(`id:${dataId};request-id:req-${dataId};ts:${ts};`).digest('hex');
  return { signature: `ts=${ts},v1=${v1}`, requestId: `req-${dataId}` };
}

function request(server, { method = 'GET', path: reqPath, token, body, headers = {} }) {
  const address = server.address();
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port: address.port,
      path: reqPath,
      method,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function applyMigrations(pool) {
  const files = [
    '027_commercial_journey.sql', '028_commercial_session_version.sql', '029_commercial_billing.sql',
    '030_commercial_provision_status.sql', '031_commercial_checkout_draft_unique.sql',
    '032_commercial_checkout_init_point.sql', '033_commercial_provisioning.sql',
    '034_commercial_onboarding.sql', '037_operational_identity.sql',
    '038_commercial_versioned_checkout.sql',
    '039_commercial_superadmin_ops.sql',
    '040_restore_onboarding_legacy_unique.sql',
  ];
  for (const file of files) {
    const sql = fs.readFileSync(path.join(__dirname, '../../migrations/saas', file), 'utf8');
    await pool.query(sql);
    await pool.query(sql);
  }
  await pool.query(fs.readFileSync(path.join(__dirname, '../../migrations/2026-12-30_commercial_offer_versions.sql'), 'utf8'));
}

async function readyVersionedAccount(server, email, establishments) {
  const draft = await request(server, { method: 'POST', path: '/api/commercial/drafts' });
  const headers = { 'x-draft-id': draft.json.public_id, 'x-draft-secret': draft.json.secret };
  const selected = await request(server, {
    method: 'PUT', path: `/api/commercial/drafts/${draft.json.public_id}/selection`, headers,
    body: { establishments, totalCents: 1 },
  });
  assert.equal(selected.status, 200);
  await request(server, {
    method: 'POST', path: '/api/commercial/signup', headers,
    body: {
      fullName: 'Lia Versionada', email, phone: '11933332222',
      password: PASSWORD, passwordConfirmation: PASSWORD, acceptTerms: true,
    },
  });
  const mail = await request(server, { path: `/api/commercial/dev/outbox?email=${encodeURIComponent(email)}` });
  const verified = await request(server, {
    method: 'POST', path: '/api/commercial/email/verify',
    body: { token: mail.json.messages.find((item) => item.purpose === 'verify').token },
  });
  await request(server, {
    method: 'PUT', path: '/api/commercial/business', token: verified.json.token,
    body: { legalName: 'Lia Versionada Ltda', establishmentName: establishments[0].reference, segment: 'bar', postalCode: '01310100' },
  });
  const preview = await request(server, {
    method: 'POST', path: `/api/commercial/drafts/${draft.json.public_id}/preview`,
    headers, body: { totalCents: 1 },
  });
  const review = await request(server, {
    method: 'POST', path: `/api/commercial/drafts/${draft.json.public_id}/review`,
    headers, token: verified.json.token, body: { totalCents: 1 },
  });
  return { draft, headers, token: verified.json.token, preview, review };
}

test('jornada versionada multi-casa: cotação, checkout mock, provisionamento e isolamento', async (t) => {
  if (!TEST_URL) {
    t.skip('SAAS_TEST_DATABASE_URL ausente');
    return;
  }
  assertIsolatedDatabase(TEST_URL, { DATABASE_URL: TEST_URL });
  const keys = [
    'JWT_SECRET', 'SAAS_COMMERCIAL_PORTAL_ENABLED', 'SAAS_COMMERCIAL_DEMO_ENABLED', 'SAAS_COMMERCIAL_OUTBOX_ENABLED',
    'SAAS_COMMERCIAL_BILLING_ENABLED', 'SAAS_COMMERCIAL_CHECKOUT_ENABLED', 'SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED',
    'SAAS_COMMERCIAL_MP_SANDBOX_ENABLED', 'SAAS_COMMERCIAL_WEBHOOKS_ENABLED', 'SAAS_COMMERCIAL_FINANCE_PORTAL_ENABLED',
    'SAAS_SELF_SERVICE_PROVISIONING_ENABLED', 'SAAS_SELF_SERVICE_ONBOARDING_ENABLED',
    'COMMERCIAL_PRICING_PREVIEW_ENABLED', 'SAAS_COMMERCIAL_DATABASE_MODE',
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.JWT_SECRET = SECRET;
  process.env.SAAS_COMMERCIAL_PORTAL_ENABLED = 'on';
  process.env.SAAS_COMMERCIAL_DEMO_ENABLED = 'on';
  process.env.SAAS_COMMERCIAL_OUTBOX_ENABLED = 'on';
  process.env.SAAS_COMMERCIAL_BILLING_ENABLED = 'on';
  process.env.SAAS_COMMERCIAL_CHECKOUT_ENABLED = 'on';
  process.env.SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED = 'on';
  process.env.SAAS_COMMERCIAL_MP_SANDBOX_ENABLED = 'off';
  process.env.SAAS_COMMERCIAL_WEBHOOKS_ENABLED = 'on';
  process.env.SAAS_COMMERCIAL_FINANCE_PORTAL_ENABLED = 'on';
  process.env.SAAS_SELF_SERVICE_PROVISIONING_ENABLED = 'on';
  process.env.SAAS_SELF_SERVICE_ONBOARDING_ENABLED = 'on';
  process.env.COMMERCIAL_PRICING_PREVIEW_ENABLED = 'true';
  process.env.SAAS_COMMERCIAL_DATABASE_MODE = 'isolated';

  const pool = new Pool({ connectionString: TEST_URL, max: 4 });
  let server;
  try {
    const identity = await pool.query('SELECT current_database() AS db, current_user AS db_user');
    assert.equal(identity.rows[0].db, 'agilizai_saas_test');
    await applyMigrations(pool);

    const app = express();
    app.use(express.json());
    app.use('/api/commercial', commercialPortal(pool));
    const operational = require('../../routes/operationalSession')(pool);
    app.use('/api', operational);
    const reservations = require('../../routes/operationalReservations')(pool);
    app.use('/api/restaurant-reservations', reservations.reservations);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    const offers = await request(server, { path: '/api/commercial/pricing/offers' });
    assert.equal(offers.status, 200);
    assert.equal(offers.json.checkoutEnabled, true);
    const pricingPreview = await request(server, {
      method: 'POST', path: '/api/commercial/pricing/preview',
      body: { establishments: [{ reference: 'Casa Unica', packageKey: 'essencial' }], totalCents: 1 },
    });
    assert.equal(pricingPreview.status, 200);
    assert.equal(pricingPreview.json.checkoutEnabled, true);
    assert.equal(pricingPreview.json.totalCents, 15000);

    const stamp = Date.now();
    const one = await readyVersionedAccount(server, `casa1-${stamp}@example.test`, [
      { reference: 'Casa Unica', packageKey: 'essencial' },
    ]);
    assert.equal(one.preview.json.totalCents, 15000);
    assert.equal(one.preview.json.ignoredClientTotal, 1);
    assert.equal(one.preview.json.checkoutEnabled, true);
    assert.equal(one.preview.json.pricingEngine, 'commercial_offer_versions');
    assert.equal(one.preview.json.offers, undefined);
    assert.equal(one.preview.json.quoteLines, undefined);
    assert.equal(one.review.status, 200);
    assert.equal(one.review.json.quote.total_cents, 15000);

    const checkout = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${one.draft.json.public_id}/checkout`,
      headers: { ...one.headers, 'idempotency-key': `one-${stamp}` }, token: one.token,
      body: { totalCents: 1 },
    });
    assert.equal(checkout.status, 201);
    assert.equal(checkout.json.checkout.amount_cents, 15000);
    const again = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${one.draft.json.public_id}/checkout`,
      headers: one.headers, token: one.token, body: {},
    });
    assert.equal(again.json.reused, true);

    const paid = await request(server, {
      method: 'POST', path: '/api/commercial/billing/mock/confirm', token: one.token,
      body: { outcome: 'approved' },
    });
    assert.equal(paid.json.applied, true);
    const finance = await request(server, { path: '/api/commercial/me/finance', token: one.token });
    const provisioned = await runProvisioning(pool, { subscriptionPublicId: finance.json.subscription.public_id });
    assert.equal(provisioned.status, 'completed');
    assert.equal(provisioned.establishments.length, 1);
    assert.deepEqual(provisioned.establishments[0].modules, ['cardapio']);

    const two = await readyVersionedAccount(server, `casa2-${stamp}@example.test`, [
      { reference: 'Casa Centro', packageKey: 'completo' },
      { reference: 'Casa Sul', packageKey: 'essencial' },
    ]);
    assert.equal(two.preview.json.totalCents, 135000);
    const checkoutTwo = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${two.draft.json.public_id}/checkout`,
      headers: { ...two.headers, 'idempotency-key': `two-${stamp}` }, token: two.token, body: { totalCents: 1 },
    });
    assert.equal(checkoutTwo.json.checkout.amount_cents, 135000);
    await request(server, {
      method: 'POST', path: '/api/commercial/billing/mock/confirm', token: two.token,
      body: { outcome: 'approved' },
    });
    const financeTwo = await request(server, { path: '/api/commercial/me/finance', token: two.token });
    const provisionedTwo = await runProvisioning(pool, { subscriptionPublicId: financeTwo.json.subscription.public_id });
    assert.equal(provisionedTwo.status, 'completed');
    assert.equal(provisionedTwo.establishments.length, 2);
    const centro = provisionedTwo.establishments.find((house) => house.reference === 'Casa Centro');
    const sul = provisionedTwo.establishments.find((house) => house.reference === 'Casa Sul');
    assert.ok(centro.modules.includes('whatsapp'));
    assert.deepEqual(sul.modules, ['cardapio']);
    const sulReservas = await pool.query(
      `SELECT is_enabled FROM meu_backup_db.commercial_grants
        WHERE establishment_id = $1 AND module_key = 'reservas'`,
      [sul.establishmentId],
    );
    assert.equal(sulReservas.rows.length, 0);
    const sessionTwo = await request(server, {
      method: 'POST', path: '/api/commercial/me/operational-session', token: two.token, body: {},
    });
    assert.equal(sessionTwo.status, 200);
    const centroHouse = sessionTwo.json.establishments.find((house) => house.name === 'Casa Centro');
    const sulHouse = sessionTwo.json.establishments.find((house) => house.name === 'Casa Sul');
    assert.ok(centroHouse.modules.includes('reservas'));
    assert.deepEqual(sulHouse.modules, ['cardapio']);
    const centroAccess = await request(server, {
      path: `/api/restaurant-reservations?establishment_id=${centroHouse.establishmentId}`,
      token: sessionTwo.json.token,
    });
    const sulAccess = await request(server, {
      path: `/api/restaurant-reservations?establishment_id=${sulHouse.establishmentId}`,
      token: sessionTwo.json.token,
    });
    const anonymous = await request(server, {
      path: `/api/restaurant-reservations?establishment_id=${centroHouse.establishmentId}`,
    });
    assert.equal(centroAccess.status, 200);
    assert.equal(sulAccess.status, 403);
    assert.equal(anonymous.status, 401);
    const reused = await runProvisioning(pool, { subscriptionPublicId: financeTwo.json.subscription.public_id });
    assert.equal(reused.reused, true);
    assert.equal(reused.organizationId, provisionedTwo.organizationId);

    const usage = await pool.query(
      `SELECT module_key, included_quantity, overage_amount_cents, unlimited, overage_billing_enabled
         FROM meu_backup_db.commercial_usage_policies
        WHERE organization_id = $1 AND establishment_id = $2
        ORDER BY module_key`,
      [provisionedTwo.organizationId, centro.establishmentId],
    );
    assert.equal(usage.rows.length, 3);
    for (const row of usage.rows) {
      assert.equal(row.included_quantity, null);
      assert.equal(row.overage_amount_cents, null);
      assert.equal(row.unlimited, false);
      assert.equal(row.overage_billing_enabled, false);
    }

    const persisted = await pool.query(
      `SELECT establishment_ref, package_key, offer_version, discount_cents
         FROM meu_backup_db.commercial_quote_houses h
         JOIN meu_backup_db.commercial_quotes q ON q.id = h.quote_id
         JOIN meu_backup_db.commercial_drafts d ON d.id = q.draft_id
        WHERE d.public_id = $1
        ORDER BY establishment_ref`,
      [two.draft.json.public_id],
    );
    assert.equal(persisted.rows.length, 2);
    assert.equal(persisted.rows[0].offer_version, 1);

    const webhookAccount = await readyVersionedAccount(server, `webhook-${stamp}@example.test`, [
      { reference: 'Casa Webhook', packageKey: 'essencial' },
    ]);
    const webhookCheckout = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${webhookAccount.draft.json.public_id}/checkout`,
      headers: { ...webhookAccount.headers, 'idempotency-key': `webhook-${stamp}` },
      token: webhookAccount.token, body: { totalCents: 1 },
    });
    assert.equal(webhookCheckout.json.checkout.amount_cents, 15000);
    const signed = signMock(`evt-webhook-${stamp}`);
    const webhookPaid = await request(server, {
      method: 'POST', path: '/api/commercial/webhooks/mock',
      headers: { 'x-signature': signed.signature, 'x-request-id': signed.requestId },
      body: {
        dataId: `evt-webhook-${stamp}`, eventId: `evt-webhook-${stamp}`, paymentId: `pay-webhook-${stamp}`,
        sequence: 1, externalReference: webhookCheckout.json.checkout.external_reference,
        paymentStatus: 'approved', amountCents: 15000, currency: 'BRL',
      },
    });
    assert.equal(webhookPaid.json.applied, true);
    assert.equal(webhookPaid.json.provisioning.status, 'completed');
    const webhookMe = await request(server, { path: '/api/commercial/me', token: webhookAccount.token });
    assert.equal(webhookMe.json.operationalAccess, true);
    const webhookReplay = await request(server, {
      method: 'POST', path: '/api/commercial/webhooks/mock',
      headers: { 'x-signature': signed.signature, 'x-request-id': signed.requestId },
      body: {
        dataId: `evt-webhook-${stamp}`, eventId: `evt-webhook-${stamp}`, paymentId: `pay-webhook-${stamp}`,
        sequence: 1, externalReference: webhookCheckout.json.checkout.external_reference,
        paymentStatus: 'approved', amountCents: 15000, currency: 'BRL',
      },
    });
    assert.equal(webhookReplay.json.duplicate, true);
    const webhookMeAgain = await request(server, { path: '/api/commercial/me', token: webhookAccount.token });
    assert.equal(webhookMeAgain.json.operationalAccess, true);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.end();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('flags novas desligadas preservam seleção legado por keys', async (t) => {
  if (!TEST_URL) {
    t.skip('SAAS_TEST_DATABASE_URL ausente');
    return;
  }
  const previousPreview = process.env.COMMERCIAL_PRICING_PREVIEW_ENABLED;
  const previousPortal = process.env.SAAS_COMMERCIAL_PORTAL_ENABLED;
  const previousDemo = process.env.SAAS_COMMERCIAL_DEMO_ENABLED;
  const previousSecret = process.env.JWT_SECRET;
  delete process.env.COMMERCIAL_PRICING_PREVIEW_ENABLED;
  process.env.SAAS_COMMERCIAL_PORTAL_ENABLED = 'on';
  process.env.SAAS_COMMERCIAL_DEMO_ENABLED = 'on';
  process.env.JWT_SECRET = SECRET;
  const pool = new Pool({ connectionString: TEST_URL, max: 2 });
  let server;
  try {
    const app = express();
    app.use(express.json());
    app.use('/api/commercial', commercialPortal(pool));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const draft = await request(server, { method: 'POST', path: '/api/commercial/drafts' });
    const headers = { 'x-draft-id': draft.json.public_id, 'x-draft-secret': draft.json.secret };
    const selected = await request(server, {
      method: 'PUT', path: `/api/commercial/drafts/${draft.json.public_id}/selection`, headers,
      body: { keys: ['cardapio', 'reservas'] },
    });
    assert.equal(selected.status, 200);
    assert.deepEqual(selected.json.selection, ['cardapio', 'reservas']);
    const blocked = await request(server, {
      method: 'PUT', path: `/api/commercial/drafts/${draft.json.public_id}/selection`, headers,
      body: { establishments: [{ reference: 'Casa', packageKey: 'essencial' }] },
    });
    assert.equal(blocked.status, 409);
    const offers = await request(server, { path: '/api/commercial/pricing/offers' });
    assert.equal(offers.status, 404);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.end();
    if (previousPreview === undefined) delete process.env.COMMERCIAL_PRICING_PREVIEW_ENABLED;
    else process.env.COMMERCIAL_PRICING_PREVIEW_ENABLED = previousPreview;
    if (previousPortal === undefined) delete process.env.SAAS_COMMERCIAL_PORTAL_ENABLED;
    else process.env.SAAS_COMMERCIAL_PORTAL_ENABLED = previousPortal;
    if (previousDemo === undefined) delete process.env.SAAS_COMMERCIAL_DEMO_ENABLED;
    else process.env.SAAS_COMMERCIAL_DEMO_ENABLED = previousDemo;
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  }
});
