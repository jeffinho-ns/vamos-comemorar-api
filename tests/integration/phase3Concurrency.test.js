'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const { Pool } = require('pg');
const { assertIsolatedDatabase } = require('../../scripts/saas/assert_isolated_database');
const commercialPortal = require('../../routes/commercialPortal');
const { openCheckout, applyEvent, openNextCycle } = require('../../commercial/billingCore');
const { reconcileMercadoPago } = require('../../commercial/mercadoPagoReconcile');
const MockPaymentProvider = require('../../commercial/mockPaymentProvider');

const TEST_URL = process.env.SAAS_TEST_DATABASE_URL;
const SECRET = 'Phase2-Portal-Secret-With-Entropy-32!';
const PASSWORD = 'SenhaFase2-10';

function request(server, { method = 'GET', path: reqPath, token, body, headers = {} }) {
  const address = server.address();
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1', port: address.port, path: reqPath, method,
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

async function readyAccount(server, email) {
  const draft = await request(server, { method: 'POST', path: '/api/commercial/drafts' });
  const headers = { 'x-draft-id': draft.json.public_id, 'x-draft-secret': draft.json.secret };
  await request(server, {
    method: 'PUT', path: `/api/commercial/drafts/${draft.json.public_id}/selection`, headers,
    body: { keys: ['cardapio', 'reservas'], totalCents: 1 },
  });
  await request(server, {
    method: 'POST', path: '/api/commercial/signup', headers,
    body: { fullName: 'Lia Concorrencia', email, phone: '11933332222', password: PASSWORD, passwordConfirmation: PASSWORD, acceptTerms: true },
  });
  const mail = await request(server, { path: `/api/commercial/dev/outbox?email=${encodeURIComponent(email)}` });
  const verified = await request(server, {
    method: 'POST', path: '/api/commercial/email/verify',
    body: { token: mail.json.messages.find((item) => item.purpose === 'verify').token },
  });
  await request(server, {
    method: 'PUT', path: '/api/commercial/business', token: verified.json.token,
    body: { legalName: 'Lia Ltda', establishmentName: 'Casa Lia', segment: 'bar', postalCode: '01310100' },
  });
  await request(server, {
    method: 'POST', path: `/api/commercial/drafts/${draft.json.public_id}/review`,
    headers, token: verified.json.token, body: { totalCents: 1 },
  });
  return draft.json.public_id;
}

async function loadDraft(pool, publicId) {
  const found = await pool.query(
    `SELECT id, account_id, status, public_id FROM meu_backup_db.commercial_drafts WHERE public_id = $1`,
    [publicId],
  );
  return found.rows[0];
}

async function countFor(pool, email, table) {
  const sql = {
    subscriptions: `SELECT count(*)::int AS n FROM meu_backup_db.commercial_subscriptions s
      JOIN meu_backup_db.commercial_accounts a ON a.id = s.account_id WHERE a.email = $1`,
    checkouts: `SELECT count(*)::int AS n FROM meu_backup_db.commercial_checkouts c
      JOIN meu_backup_db.commercial_accounts a ON a.id = c.account_id WHERE a.email = $1`,
    payments: `SELECT count(*)::int AS n FROM meu_backup_db.commercial_payments p
      JOIN meu_backup_db.commercial_invoices i ON i.id = p.invoice_id
      JOIN meu_backup_db.commercial_subscriptions s ON s.id = i.subscription_id
      JOIN meu_backup_db.commercial_accounts a ON a.id = s.account_id WHERE a.email = $1`,
    invoices: `SELECT count(*)::int AS n FROM meu_backup_db.commercial_invoices i
      JOIN meu_backup_db.commercial_subscriptions s ON s.id = i.subscription_id
      JOIN meu_backup_db.commercial_accounts a ON a.id = s.account_id WHERE a.email = $1`,
  };
  const found = await pool.query(sql[table], [email]);
  return found.rows[0].n;
}

test('concorrência real deixa uma operação financeira', async (t) => {
  if (!TEST_URL) {
    t.skip('SAAS_TEST_DATABASE_URL ausente');
    return;
  }
  assertIsolatedDatabase(TEST_URL, { DATABASE_URL: TEST_URL });
  const keys = [
    'JWT_SECRET', 'SAAS_COMMERCIAL_PORTAL_ENABLED', 'SAAS_COMMERCIAL_DEMO_ENABLED', 'SAAS_COMMERCIAL_OUTBOX_ENABLED',
    'SAAS_COMMERCIAL_BILLING_ENABLED', 'SAAS_COMMERCIAL_CHECKOUT_ENABLED', 'SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED',
    'SAAS_COMMERCIAL_MP_SANDBOX_ENABLED', 'SAAS_COMMERCIAL_WEBHOOKS_ENABLED', 'SAAS_COMMERCIAL_FINANCE_PORTAL_ENABLED',
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.JWT_SECRET = SECRET;
  for (const key of keys.slice(1)) process.env[key] = 'on';
  process.env.SAAS_COMMERCIAL_MP_SANDBOX_ENABLED = 'off';
  const pool = new Pool({ connectionString: TEST_URL, max: 2 });
  const left = new Pool({ connectionString: TEST_URL, max: 1 });
  const right = new Pool({ connectionString: TEST_URL, max: 1 });
  let server;
  try {
    for (const file of ['027_commercial_journey.sql', '028_commercial_session_version.sql', '029_commercial_billing.sql', '030_commercial_provision_status.sql', '031_commercial_checkout_draft_unique.sql', '032_commercial_checkout_init_point.sql']) {
      await pool.query(fs.readFileSync(path.join(__dirname, '../../migrations/saas', file), 'utf8'));
    }
    const beforeOrgs = await pool.query('SELECT count(*)::int AS n FROM meu_backup_db.organizations');
    const app = express();
    app.use(express.json());
    app.use('/api/commercial', commercialPortal(pool));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    const raceEmail = 'fase3c-race@example.test';
    const raceDraft = await loadDraft(pool, await readyAccount(server, raceEmail));
    MockPaymentProvider.resetCalls();
    const raced = await Promise.all([
      openCheckout(left, { draft: raceDraft, accountId: raceDraft.account_id, providerName: 'mock', payerEmail: raceEmail, backUrl: 'http://127.0.0.1:3020/comercial/portal' }),
      openCheckout(right, { draft: raceDraft, accountId: raceDraft.account_id, providerName: 'mock', payerEmail: raceEmail, backUrl: 'http://127.0.0.1:3020/comercial/portal' }),
    ]);
    assert.equal(raced.filter((item) => item.reused).length, 1);
    assert.equal(await countFor(pool, raceEmail, 'subscriptions'), 1);
    assert.equal(await countFor(pool, raceEmail, 'checkouts'), 1);
    assert.equal(MockPaymentProvider.callCount, 1);

    const timeoutEmail = 'fase3c-timeout@example.test';
    const timeoutDraft = await loadDraft(pool, await readyAccount(server, timeoutEmail));
    MockPaymentProvider.resetCalls();
    const timed = await Promise.allSettled([
      openCheckout(left, { draft: timeoutDraft, accountId: timeoutDraft.account_id, providerName: 'mock', simulateTimeout: true, payerEmail: timeoutEmail, backUrl: 'http://127.0.0.1:3020/comercial/portal' }),
      openCheckout(right, { draft: timeoutDraft, accountId: timeoutDraft.account_id, providerName: 'mock', payerEmail: timeoutEmail, backUrl: 'http://127.0.0.1:3020/comercial/portal' }),
    ]);
    assert.equal(timed.filter((item) => item.status === 'rejected' && item.reason && item.reason.maybeCreated).length <= 1, true);
    assert.equal(await countFor(pool, timeoutEmail, 'subscriptions'), 1);
    assert.equal(MockPaymentProvider.callCount, 1);

    const gapEmail = 'fase3c-gap@example.test';
    const gapDraft = await loadDraft(pool, await readyAccount(server, gapEmail));
    MockPaymentProvider.resetCalls();
    await assert.rejects(
      openCheckout(left, { draft: gapDraft, accountId: gapDraft.account_id, providerName: 'mock', failPersistRemote: true, payerEmail: gapEmail, backUrl: 'http://127.0.0.1:3020/comercial/portal' }),
      /persistencia_interrompida/,
    );
    const retried = await openCheckout(right, { draft: gapDraft, accountId: gapDraft.account_id, providerName: 'mock', payerEmail: gapEmail, backUrl: 'http://127.0.0.1:3020/comercial/portal' });
    assert.equal(retried.reused, true);
    assert.equal(MockPaymentProvider.callCount, 1);
    assert.equal(await countFor(pool, gapEmail, 'subscriptions'), 1);
    const linked = await pool.query(
      `SELECT provider_subscription_id FROM meu_backup_db.commercial_subscriptions s
        JOIN meu_backup_db.commercial_accounts a ON a.id = s.account_id WHERE a.email = $1`,
      [gapEmail],
    );
    assert.equal(String(linked.rows[0].provider_subscription_id).startsWith('mock_sub_saas:'), true);

    const payEmail = 'fase3c-pay@example.test';
    const payDraft = await loadDraft(pool, await readyAccount(server, payEmail));
    const opened = await openCheckout(pool, { draft: payDraft, accountId: payDraft.account_id, providerName: 'mock', payerEmail: payEmail, backUrl: 'http://127.0.0.1:3020/comercial/portal' });
    const reference = opened.checkout.external_reference;
    const authorized = await reconcileMercadoPago(pool, {
      topic: 'subscription_preapproval',
      dataId: 'pre-race',
      provider: { async consultNotification() { return { kind: 'subscription', subscriptionStatus: 'authorized', externalReference: reference, paymentConfirmed: false }; } },
    });
    assert.equal(authorized.confirmed, false);
    const still = await pool.query(`SELECT status FROM meu_backup_db.commercial_drafts WHERE id = $1`, [payDraft.id]);
    assert.equal(still.rows[0].status, 'awaiting_checkout');

    const parallelPay = await Promise.all([
      applyEvent(left, { provider: 'mock', externalEventId: 'evt-a', externalPaymentId: 'pay-same', topic: 'payment', externalReference: reference, paymentStatus: 'approved', amountCents: 60000, currency: 'BRL', sequence: 1 }),
      applyEvent(right, { provider: 'mock', externalEventId: 'evt-b', externalPaymentId: 'pay-same', topic: 'payment', externalReference: reference, paymentStatus: 'approved', amountCents: 60000, currency: 'BRL', sequence: 2 }),
    ]);
    const winners = parallelPay.filter((item) => item.applied);
    const blocked = parallelPay.filter((item) => item.duplicatePayment || item.duplicate || item.outOfOrder);
    assert.equal(winners.length, 1);
    assert.equal(blocked.length, 1);
    assert.equal(await countFor(pool, payEmail, 'payments'), 1);
    const replay = await Promise.all([
      applyEvent(left, { provider: 'mock', externalEventId: 'evt-a', externalPaymentId: 'pay-same', topic: 'payment', externalReference: reference, paymentStatus: 'approved', amountCents: 60000, currency: 'BRL', sequence: 1 }),
      applyEvent(right, { provider: 'mock', externalEventId: 'evt-a', externalPaymentId: 'pay-other', topic: 'payment', externalReference: reference, paymentStatus: 'pending', amountCents: 60000, currency: 'BRL', sequence: 9 }),
    ]);
    assert.equal(replay.every((item) => item.duplicate), true);
    assert.equal(await countFor(pool, payEmail, 'payments'), 1);
    const provisioned = await pool.query(`SELECT status FROM meu_backup_db.commercial_drafts WHERE id = $1`, [payDraft.id]);
    assert.equal(provisioned.rows[0].status, 'awaiting_provisioning');
    const latePending = await reconcileMercadoPago(pool, {
      topic: 'payment',
      dataId: 'pay-late-pending',
      provider: { async consultNotification() { return { kind: 'payment', externalReference: reference, paymentStatus: 'pending', amountCents: 60000, currency: 'BRL', externalPaymentId: 'pay-late-pending' }; } },
    });
    assert.equal(latePending.confirmed, false);

    const cycles = await Promise.all([
      openNextCycle(left, payDraft.account_id),
      openNextCycle(right, payDraft.account_id),
    ]);
    assert.equal(cycles.filter((item) => item.cycle === 2).length, 2);
    assert.equal(cycles.filter((item) => item.reused).length, 1);
    assert.equal(await countFor(pool, payEmail, 'invoices'), 2);

    const afterOrgs = await pool.query('SELECT count(*)::int AS n FROM meu_backup_db.organizations');
    assert.equal(afterOrgs.rows[0].n, beforeOrgs.rows[0].n);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.query(`DELETE FROM meu_backup_db.commercial_webhook_events WHERE external_event_id LIKE 'evt-%' OR external_event_id LIKE 'mp:%' OR external_event_id LIKE 'mock:%'`).catch(() => {});
    for (const sql of [
      `DELETE FROM meu_backup_db.commercial_payments WHERE invoice_id IN (
        SELECT i.id FROM meu_backup_db.commercial_invoices i
        JOIN meu_backup_db.commercial_subscriptions s ON s.id = i.subscription_id
        JOIN meu_backup_db.commercial_accounts a ON a.id = s.account_id
        WHERE a.email LIKE 'fase3c-%@example.test')`,
      `DELETE FROM meu_backup_db.commercial_invoices WHERE subscription_id IN (
        SELECT s.id FROM meu_backup_db.commercial_subscriptions s
        JOIN meu_backup_db.commercial_accounts a ON a.id = s.account_id WHERE a.email LIKE 'fase3c-%@example.test')`,
      `DELETE FROM meu_backup_db.commercial_subscription_items WHERE subscription_id IN (
        SELECT s.id FROM meu_backup_db.commercial_subscriptions s
        JOIN meu_backup_db.commercial_accounts a ON a.id = s.account_id WHERE a.email LIKE 'fase3c-%@example.test')`,
      `DELETE FROM meu_backup_db.commercial_subscriptions WHERE account_id IN (
        SELECT id FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase3c-%@example.test')`,
      `DELETE FROM meu_backup_db.commercial_checkouts WHERE account_id IN (
        SELECT id FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase3c-%@example.test')`,
      `DELETE FROM meu_backup_db.commercial_quote_lines WHERE quote_id IN (
        SELECT q.id FROM meu_backup_db.commercial_quotes q
        JOIN meu_backup_db.commercial_drafts d ON d.id = q.draft_id
        JOIN meu_backup_db.commercial_accounts a ON a.id = d.account_id
        WHERE a.email LIKE 'fase3c-%@example.test')`,
      `DELETE FROM meu_backup_db.commercial_quotes WHERE draft_id IN (
        SELECT d.id FROM meu_backup_db.commercial_drafts d
        JOIN meu_backup_db.commercial_accounts a ON a.id = d.account_id
        WHERE a.email LIKE 'fase3c-%@example.test')`,
      `DELETE FROM meu_backup_db.commercial_drafts WHERE account_id IN (
        SELECT id FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase3c-%@example.test')`,
      `DELETE FROM meu_backup_db.commercial_businesses WHERE account_id IN (
        SELECT id FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase3c-%@example.test')`,
      `DELETE FROM meu_backup_db.commercial_email_tokens WHERE account_id IN (
        SELECT id FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase3c-%@example.test')`,
      `DELETE FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase3c-%@example.test'`,
    ]) await pool.query(sql).catch(() => {});
    await Promise.all([pool.end(), left.end(), right.end()]);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
