'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { createHmac } = require('crypto');
const express = require('express');
const { Pool } = require('pg');
const { assertIsolatedDatabase } = require('../../scripts/saas/assert_isolated_database');
const commercialPortal = require('../../routes/commercialPortal');
const { MOCK_WEBHOOK_SECRET } = require('../../routes/commercialBilling');
const { setClock, resetClock } = require('../../commercial/billingClock');

const TEST_URL = process.env.SAAS_TEST_DATABASE_URL;
const SECRET = 'Phase2-Portal-Secret-With-Entropy-32!';
const PASSWORD = 'SenhaFase2-10';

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

function signMock(dataId) {
  const ts = String(Math.floor(Date.now() / 1000));
  const v1 = createHmac('sha256', MOCK_WEBHOOK_SECRET).update(`id:${dataId};request-id:req-${dataId};ts:${ts};`).digest('hex');
  return { ts, signature: `ts=${ts},v1=${v1}`, requestId: `req-${dataId}` };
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
    body: { fullName: 'Bia Billing', email, phone: '11933332222', password: PASSWORD, passwordConfirmation: PASSWORD, acceptTerms: true },
  });
  const mail = await request(server, { path: `/api/commercial/dev/outbox?email=${encodeURIComponent(email)}` });
  const verified = await request(server, {
    method: 'POST', path: '/api/commercial/email/verify',
    body: { token: mail.json.messages.find((item) => item.purpose === 'verify').token },
  });
  await request(server, {
    method: 'PUT', path: '/api/commercial/business', token: verified.json.token,
    body: { legalName: 'Bia Billing Ltda', establishmentName: 'Casa Billing', segment: 'bar', postalCode: '01310100' },
  });
  await request(server, {
    method: 'POST', path: `/api/commercial/drafts/${draft.json.public_id}/review`,
    headers, token: verified.json.token, body: { totalCents: 1 },
  });
  return { draft, headers, token: verified.json.token };
}

test('billing simulado confirma só por evento e não provisiona', async (t) => {
  if (!TEST_URL) {
    t.skip('SAAS_TEST_DATABASE_URL ausente');
    return;
  }
  assertIsolatedDatabase(TEST_URL, { DATABASE_URL: TEST_URL });
  const keys = [
    'JWT_SECRET', 'SAAS_COMMERCIAL_PORTAL_ENABLED', 'SAAS_COMMERCIAL_DEMO_ENABLED', 'SAAS_COMMERCIAL_OUTBOX_ENABLED',
    'SAAS_COMMERCIAL_BILLING_ENABLED', 'SAAS_COMMERCIAL_CHECKOUT_ENABLED', 'SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED',
    'SAAS_COMMERCIAL_MP_SANDBOX_ENABLED', 'SAAS_COMMERCIAL_WEBHOOKS_ENABLED', 'SAAS_COMMERCIAL_FINANCE_PORTAL_ENABLED',
    'SAAS_COMMERCIAL_SUBSCRIPTION_CHANGES_ENABLED',
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const pausedBefore = process.env.SAAS_COMMERCIAL_NEW_SALES_PAUSED;
  const pilotFlagBefore = process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST_ENABLED;
  const pilotListBefore = process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST;
  delete process.env.SAAS_COMMERCIAL_NEW_SALES_PAUSED;
  delete process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST_ENABLED;
  delete process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST;
  delete process.env.COMMERCIAL_PRICING_PREVIEW_ENABLED;
  process.env.JWT_SECRET = SECRET;
  for (const key of keys.slice(1)) process.env[key] = 'on';
  process.env.SAAS_COMMERCIAL_MP_SANDBOX_ENABLED = 'off';
  const pool = new Pool({ connectionString: TEST_URL, max: 4 });
  let server;
  try {
    for (const file of ['027_commercial_journey.sql', '028_commercial_session_version.sql', '029_commercial_billing.sql', '030_commercial_provision_status.sql', '031_commercial_checkout_draft_unique.sql', '032_commercial_checkout_init_point.sql']) {
      await pool.query(fs.readFileSync(path.join(__dirname, '../../migrations/saas', file), 'utf8'));
    }
    const beforeOrgs = await pool.query('SELECT count(*)::int AS n FROM meu_backup_db.organizations');
    const beforeItems = await pool.query('SELECT count(*)::int AS n FROM meu_backup_db.subscription_items');
    const app = express();
    app.use(express.json());
    app.use('/api/commercial', commercialPortal(pool));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const stamp = Date.now();

    process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST_ENABLED = 'on';
    process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST = 'fase3-piloto@example.test';
    const outside = await request(server, {
      method: 'POST', path: '/api/commercial/signup',
      body: {
        fullName: 'Fora da Lista', email: 'fase3-fora@example.test', phone: '11933332222',
        password: PASSWORD, passwordConfirmation: PASSWORD, acceptTerms: true,
      },
    });
    assert.equal(outside.status, 403);
    assert.equal(outside.json.error, 'email_fora_da_allowlist');
    delete process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST_ENABLED;
    delete process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST;

    const main = await readyAccount(server, 'fase3-a@example.test');
    const checkout = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${main.draft.json.public_id}/checkout`,
      headers: { ...main.headers, 'idempotency-key': 'fase3-a' }, token: main.token,
      body: { totalCents: 1 },
    });
    assert.equal(checkout.status, 201);
    assert.equal(checkout.json.checkout.amount_cents, 60000);
    assert.equal(checkout.json.ignoredClientTotal, 1);
    assert.equal(checkout.json.grantsEntitlement, false);
    const again = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${main.draft.json.public_id}/checkout`,
      headers: main.headers, token: main.token, body: {},
    });
    assert.equal(again.json.reused, true);
    const subs = await pool.query(`SELECT count(*)::int AS n FROM meu_backup_db.commercial_subscriptions s
      JOIN meu_backup_db.commercial_accounts a ON a.id = s.account_id WHERE a.email = 'fase3-a@example.test'`);
    assert.equal(subs.rows[0].n, 1);

    process.env.SAAS_COMMERCIAL_NEW_SALES_PAUSED = 'on';
    const reusedWhilePaused = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${main.draft.json.public_id}/checkout`,
      headers: main.headers, token: main.token, body: {},
    });
    assert.equal(reusedWhilePaused.json.reused, true);
    const returnedWhilePaused = await request(server, {
      method: 'POST', path: `/api/commercial/checkouts/${checkout.json.checkout.public_id}/return`,
      token: main.token,
    });
    assert.equal(returnedWhilePaused.json.confirmed, false);
    delete process.env.SAAS_COMMERCIAL_NEW_SALES_PAUSED;

    const returned = await request(server, {
      method: 'POST', path: `/api/commercial/checkouts/${checkout.json.checkout.public_id}/return`,
      token: main.token,
    });
    assert.equal(returned.json.confirmed, false);
    const still = await pool.query(`SELECT status FROM meu_backup_db.commercial_drafts WHERE public_id = $1`, [main.draft.json.public_id]);
    assert.equal(still.rows[0].status, 'awaiting_checkout');

    const badSig = await request(server, {
      method: 'POST', path: '/api/commercial/webhooks/mock',
      headers: { 'x-signature': 'ts=1,v1=00', 'x-request-id': 'req-x' },
      body: { dataId: 'x', eventId: 'bad', paymentId: 'bad', externalReference: checkout.json.checkout.external_reference, paymentStatus: 'approved', amountCents: 60000 },
    });
    assert.equal(badSig.status, 401);

    const signed = signMock(`evt-ok-${stamp}`);
    const paid = await request(server, {
      method: 'POST', path: '/api/commercial/webhooks/mock',
      headers: { 'x-signature': signed.signature, 'x-request-id': signed.requestId },
      body: {
        dataId: `evt-ok-${stamp}`, eventId: `evt-ok-${stamp}`, paymentId: `pay-ok-${stamp}`, sequence: 2,
        externalReference: checkout.json.checkout.external_reference, paymentStatus: 'approved', amountCents: 60000, currency: 'BRL',
      },
    });
    assert.equal(paid.json.applied, true);
    const duplicate = await request(server, {
      method: 'POST', path: '/api/commercial/webhooks/mock',
      headers: { 'x-signature': signed.signature, 'x-request-id': signed.requestId },
      body: {
        dataId: `evt-ok-${stamp}`, eventId: `evt-ok-${stamp}`, paymentId: `pay-ok-${stamp}-2`, sequence: 2,
        externalReference: checkout.json.checkout.external_reference, paymentStatus: 'approved', amountCents: 60000,
      },
    });
    assert.equal(duplicate.json.duplicate, true);
    const late = signMock(`evt-late-${stamp}`);
    const outOfOrder = await request(server, {
      method: 'POST', path: '/api/commercial/webhooks/mock',
      headers: { 'x-signature': late.signature, 'x-request-id': late.requestId },
      body: {
        dataId: `evt-late-${stamp}`, eventId: `evt-late-${stamp}`, paymentId: `pay-late-${stamp}`, sequence: 1,
        externalReference: checkout.json.checkout.external_reference, paymentStatus: 'pending', amountCents: 60000,
      },
    });
    assert.equal(outOfOrder.json.outOfOrder, true);
    const draftStatus = await pool.query(`SELECT status FROM meu_backup_db.commercial_drafts WHERE public_id = $1`, [main.draft.json.public_id]);
    assert.equal(draftStatus.rows[0].status, 'awaiting_provisioning');
    const finance = await request(server, { path: '/api/commercial/me/finance', token: main.token });
    assert.equal(finance.json.subscription.status, 'active');
    assert.equal(finance.json.grantsEntitlement, false);
    assert.equal(finance.json.fiscalDocument, false);
    assert.equal(finance.json.items.length, 2);
    assert.equal(finance.json.invoices[0].amount_cents, 60000);

    process.env.SAAS_COMMERCIAL_NEW_SALES_PAUSED = 'on';
    const webhookWhilePaused = await request(server, {
      method: 'POST', path: '/api/commercial/webhooks/mock',
      headers: { 'x-signature': signed.signature, 'x-request-id': signed.requestId },
      body: {
        dataId: `evt-ok-${stamp}`, eventId: `evt-ok-${stamp}`, paymentId: `pay-ok-${stamp}-paused`, sequence: 2,
        externalReference: checkout.json.checkout.external_reference, paymentStatus: 'approved', amountCents: 60000,
      },
    });
    assert.equal(webhookWhilePaused.json.duplicate, true);
    delete process.env.SAAS_COMMERCIAL_NEW_SALES_PAUSED;

    const other = await readyAccount(server, 'fase3-b@example.test');
    const stolen = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${main.draft.json.public_id}/checkout`,
      headers: main.headers, token: other.token, body: {},
    });
    assert.equal(stolen.status, 404);
    const foreign = await request(server, { path: '/api/commercial/me/finance', token: other.token });
    assert.equal(foreign.json.subscription, null);
    process.env.SAAS_COMMERCIAL_NEW_SALES_PAUSED = 'on';
    const pausedCheckout = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${other.draft.json.public_id}/checkout`,
      headers: other.headers, token: other.token, body: {},
    });
    assert.equal(pausedCheckout.status, 409);
    assert.equal(pausedCheckout.json.error, 'contratacao_pausada');
    delete process.env.SAAS_COMMERCIAL_NEW_SALES_PAUSED;
    process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST_ENABLED = 'on';
    process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST = 'fase3-piloto@example.test';
    const outsideCheckout = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${other.draft.json.public_id}/checkout`,
      headers: other.headers, token: other.token, body: {},
    });
    assert.equal(outsideCheckout.status, 403);
    assert.equal(outsideCheckout.json.error, 'email_fora_da_allowlist');
    delete process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST_ENABLED;
    delete process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST;

    const pendingUser = await readyAccount(server, 'fase3-c@example.test');
    const pendingCheckout = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${pendingUser.draft.json.public_id}/checkout`,
      headers: pendingUser.headers, token: pendingUser.token, body: { totalCents: 999 },
    });
    const pendingSig = signMock(`evt-pending-${stamp}`);
    await request(server, {
      method: 'POST', path: '/api/commercial/webhooks/mock',
      headers: { 'x-signature': pendingSig.signature, 'x-request-id': pendingSig.requestId },
      body: {
        dataId: `evt-pending-${stamp}`, eventId: `evt-pending-${stamp}`, paymentId: `pay-pending-${stamp}`, sequence: 1,
        externalReference: pendingCheckout.json.checkout.external_reference, paymentStatus: 'pending', amountCents: 60000,
      },
    });
    const pendingDraft = await pool.query(`SELECT status FROM meu_backup_db.commercial_drafts WHERE public_id = $1`, [pendingUser.draft.json.public_id]);
    assert.equal(pendingDraft.rows[0].status, 'awaiting_checkout');
    const upgradeSig = signMock(`evt-upgrade-${stamp}`);
    const upgraded = await request(server, {
      method: 'POST', path: '/api/commercial/webhooks/mock',
      headers: { 'x-signature': upgradeSig.signature, 'x-request-id': upgradeSig.requestId },
      body: {
        dataId: `evt-upgrade-${stamp}`, eventId: `evt-upgrade-${stamp}`, paymentId: `pay-pending-${stamp}`, sequence: 2,
        externalReference: pendingCheckout.json.checkout.external_reference, paymentStatus: 'approved', amountCents: 60000, currency: 'BRL',
      },
    });
    assert.equal(upgraded.json.applied, true);
    assert.equal(upgraded.json.paymentStatus, 'approved');
    const upgradedDraft = await pool.query(`SELECT status FROM meu_backup_db.commercial_drafts WHERE public_id = $1`, [pendingUser.draft.json.public_id]);
    assert.equal(upgradedDraft.rows[0].status, 'awaiting_provisioning');
    const replay = await request(server, {
      method: 'POST', path: '/api/commercial/webhooks/mock',
      headers: { 'x-signature': upgradeSig.signature, 'x-request-id': upgradeSig.requestId },
      body: {
        dataId: `evt-upgrade-${stamp}`, eventId: `evt-upgrade-${stamp}`, paymentId: `pay-pending-${stamp}`, sequence: 2,
        externalReference: pendingCheckout.json.checkout.external_reference, paymentStatus: 'approved', amountCents: 60000, currency: 'BRL',
      },
    });
    assert.equal(replay.json.duplicate, true);

    const divergeSig = signMock(`evt-div-${stamp}`);
    const diverged = await request(server, {
      method: 'POST', path: '/api/commercial/webhooks/mock',
      headers: { 'x-signature': divergeSig.signature, 'x-request-id': divergeSig.requestId },
      body: {
        dataId: `evt-div-${stamp}`, eventId: `evt-div-${stamp}`, paymentId: `pay-div-${stamp}`, sequence: 2,
        externalReference: pendingCheckout.json.checkout.external_reference, paymentStatus: 'approved', amountCents: 1,
      },
    });
    assert.equal(diverged.json.diverged, true);
    const ticketSig = signMock(`evt-ticket-${stamp}`);
    const ignored = await request(server, {
      method: 'POST', path: '/api/commercial/webhooks/mock',
      headers: { 'x-signature': ticketSig.signature, 'x-request-id': ticketSig.requestId },
      body: {
        dataId: `evt-ticket-${stamp}`, eventId: `evt-ticket-${stamp}`, paymentId: `pay-ticket-${stamp}`,
        externalReference: 'order:99', paymentStatus: 'approved', amountCents: 60000,
      },
    });
    assert.equal(ignored.json.ignored, true);

    const refusedUser = await readyAccount(server, 'fase3-d@example.test');
    await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${refusedUser.draft.json.public_id}/checkout`,
      headers: refusedUser.headers, token: refusedUser.token, body: {},
    });
    const refused = await request(server, {
      method: 'POST', path: '/api/commercial/billing/mock/confirm', token: refusedUser.token,
      body: { outcome: 'refused', eventId: 'refused-1' },
    });
    assert.equal(refused.json.paymentStatus, 'refused');
    const past = await request(server, { method: 'POST', path: '/api/commercial/billing/cycle', token: refusedUser.token });
    assert.equal(past.json.status, 'past_due');

    const renew = await readyAccount(server, 'fase3-e@example.test');
    await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${renew.draft.json.public_id}/checkout`,
      headers: renew.headers, token: renew.token, body: {},
    });
    await request(server, {
      method: 'POST', path: '/api/commercial/billing/mock/confirm', token: renew.token,
      body: { outcome: 'approved', eventId: 'renew-1', sequence: 1 },
    });
    setClock(() => new Date(Date.now() + 32 * 86400000));
    const cycle = await request(server, { method: 'POST', path: '/api/commercial/billing/cycle', token: renew.token });
    assert.equal(cycle.json.cycle, 2);
    await request(server, {
      method: 'POST', path: '/api/commercial/billing/mock/confirm', token: renew.token,
      body: { outcome: 'approved', eventId: 'renew-2', sequence: 1 },
    });
    const renewFinance = await request(server, { path: '/api/commercial/me/finance', token: renew.token });
    assert.equal(renewFinance.json.invoices.length, 2);
    assert.equal(renewFinance.json.invoices[1].status, 'paid');

    resetClock();
    const refunded = await request(server, { method: 'POST', path: '/api/commercial/billing/refund', token: main.token });
    assert.equal(refunded.json.simulated, true);
    const disputeUser = await readyAccount(server, 'fase3-f@example.test');
    await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${disputeUser.draft.json.public_id}/checkout`,
      headers: disputeUser.headers, token: disputeUser.token, body: {},
    });
    const confirmed = await request(server, {
      method: 'POST', path: '/api/commercial/billing/mock/confirm', token: disputeUser.token,
      body: { outcome: 'approved', eventId: 'cb-1', sequence: 1 },
    });
    const dispute = await request(server, { method: 'POST', path: '/api/commercial/billing/dispute', token: disputeUser.token });
    assert.equal(confirmed.json.paymentStatus, 'approved');
    assert.equal(dispute.json.status, 'opened');
    await request(server, { method: 'POST', path: '/api/commercial/billing/cancel', token: other.token });
    const change = await request(server, {
      method: 'POST', path: '/api/commercial/billing/changes', token: renew.token,
      body: { keys: ['cardapio'], totalCents: 1 },
    });
    assert.equal(change.status, 201);
    assert.equal(change.json.proportional, false);
    assert.equal(change.json.amount_cents, 15000);
    assert.equal(change.json.immediate, false);
    const beforeCancel = await request(server, { path: '/api/commercial/me', token: renew.token });
    assert.equal(beforeCancel.json.billing.pendingChange.status, 'pending');
    assert.equal(beforeCancel.json.billing.pendingChange.amount_cents, 15000);
    assert.deepEqual(beforeCancel.json.billing.pendingChange.requested_keys, ['cardapio']);
    const foreignCancel = await request(server, {
      method: 'POST', path: '/api/commercial/billing/changes/cancel', token: disputeUser.token,
    });
    assert.equal(foreignCancel.status, 404);
    const canceled = await request(server, {
      method: 'POST', path: '/api/commercial/billing/changes/cancel', token: renew.token,
    });
    assert.equal(canceled.status, 200);
    assert.equal(canceled.json.status, 'canceled');
    assert.equal(canceled.json.immediate, false);
    assert.equal(canceled.json.subscriptionAmountCents, 60000);
    const secondCancel = await request(server, {
      method: 'POST', path: '/api/commercial/billing/changes/cancel', token: renew.token,
    });
    assert.equal(secondCancel.status, 404);
    const kept = await pool.query(
      `SELECT s.amount_cents, r.status
         FROM meu_backup_db.commercial_subscriptions s
         JOIN meu_backup_db.commercial_accounts a ON a.id = s.account_id
         JOIN meu_backup_db.commercial_change_requests r ON r.subscription_id = s.id
        WHERE a.email = 'fase3-e@example.test'`,
    );
    assert.equal(Number(kept.rows[0].amount_cents), 60000);
    assert.equal(kept.rows[0].status, 'canceled');
    const afterCancel = await request(server, { path: '/api/commercial/me', token: renew.token });
    assert.equal(afterCancel.json.billing.pendingChange, null);

    const timeoutUser = await readyAccount(server, 'fase3-g@example.test');
    const timed = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${timeoutUser.draft.json.public_id}/checkout`,
      headers: { ...timeoutUser.headers, 'idempotency-key': 'fase3-timeout' }, token: timeoutUser.token,
      body: { simulateTimeout: true },
    });
    assert.equal(timed.status, 504);
    const retried = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${timeoutUser.draft.json.public_id}/checkout`,
      headers: timeoutUser.headers, token: timeoutUser.token, body: {},
    });
    assert.equal(retried.json.reused, true);

    const expiredUser = await readyAccount(server, 'fase3-h@example.test');
    await pool.query(
      `UPDATE meu_backup_db.commercial_quotes SET valid_until = now() - interval '1 hour'
        WHERE draft_id = (SELECT id FROM meu_backup_db.commercial_drafts WHERE public_id = $1)`,
      [expiredUser.draft.json.public_id],
    );
    const expired = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${expiredUser.draft.json.public_id}/checkout`,
      headers: expiredUser.headers, token: expiredUser.token, body: {},
    });
    assert.equal(expired.status, 409);
    assert.equal(expired.json.error, 'cotacao_expirada');

    process.env.SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED = 'on';
    process.env.SAAS_COMMERCIAL_MP_SANDBOX_ENABLED = 'on';
    const ambiguous = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${pendingUser.draft.json.public_id}/checkout`,
      headers: pendingUser.headers, token: pendingUser.token, body: {},
    });
    assert.equal(ambiguous.status, 409);
    process.env.SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED = 'off';
    await pool.query(
      `UPDATE meu_backup_db.commercial_quotes SET valid_until = now() + interval '1 day'
        WHERE draft_id = (SELECT id FROM meu_backup_db.commercial_drafts WHERE public_id = $1)`,
      [expiredUser.draft.json.public_id],
    );
    const blocked = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${expiredUser.draft.json.public_id}/checkout`,
      headers: expiredUser.headers, token: expiredUser.token, body: {},
    });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.error, 'sandbox_nao_autorizado');

    const afterOrgs = await pool.query('SELECT count(*)::int AS n FROM meu_backup_db.organizations');
    const afterItems = await pool.query('SELECT count(*)::int AS n FROM meu_backup_db.subscription_items');
    const grants = await pool.query(`SELECT count(*)::int AS n FROM meu_backup_db.commercial_subscriptions WHERE grants_entitlement = true OR provisions_operations = true`);
    assert.equal(afterOrgs.rows[0].n, beforeOrgs.rows[0].n);
    assert.equal(afterItems.rows[0].n, beforeItems.rows[0].n);
    assert.equal(grants.rows[0].n, 0);
  } finally {
    resetClock();
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.query(`DELETE FROM meu_backup_db.commercial_disputes WHERE payment_id IN (
      SELECT p.id FROM meu_backup_db.commercial_payments p
      JOIN meu_backup_db.commercial_invoices i ON i.id = p.invoice_id
      JOIN meu_backup_db.commercial_subscriptions s ON s.id = i.subscription_id
      JOIN meu_backup_db.commercial_accounts a ON a.id = s.account_id
      WHERE a.email LIKE 'fase3-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_refunds WHERE payment_id IN (
      SELECT p.id FROM meu_backup_db.commercial_payments p
      JOIN meu_backup_db.commercial_invoices i ON i.id = p.invoice_id
      JOIN meu_backup_db.commercial_subscriptions s ON s.id = i.subscription_id
      JOIN meu_backup_db.commercial_accounts a ON a.id = s.account_id
      WHERE a.email LIKE 'fase3-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_payments WHERE invoice_id IN (
      SELECT i.id FROM meu_backup_db.commercial_invoices i
      JOIN meu_backup_db.commercial_subscriptions s ON s.id = i.subscription_id
      JOIN meu_backup_db.commercial_accounts a ON a.id = s.account_id
      WHERE a.email LIKE 'fase3-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_invoices WHERE subscription_id IN (
      SELECT s.id FROM meu_backup_db.commercial_subscriptions s
      JOIN meu_backup_db.commercial_accounts a ON a.id = s.account_id WHERE a.email LIKE 'fase3-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_change_requests WHERE subscription_id IN (
      SELECT s.id FROM meu_backup_db.commercial_subscriptions s
      JOIN meu_backup_db.commercial_accounts a ON a.id = s.account_id WHERE a.email LIKE 'fase3-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_subscription_items WHERE subscription_id IN (
      SELECT s.id FROM meu_backup_db.commercial_subscriptions s
      JOIN meu_backup_db.commercial_accounts a ON a.id = s.account_id WHERE a.email LIKE 'fase3-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_subscriptions WHERE account_id IN (
      SELECT id FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase3-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_checkouts WHERE account_id IN (
      SELECT id FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase3-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_webhook_events WHERE external_event_id LIKE 'evt-%' OR external_event_id LIKE 'mock:%'`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_quote_lines WHERE quote_id IN (
      SELECT q.id FROM meu_backup_db.commercial_quotes q
      JOIN meu_backup_db.commercial_drafts d ON d.id = q.draft_id
      JOIN meu_backup_db.commercial_accounts a ON a.id = d.account_id
      WHERE a.email LIKE 'fase3-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_quotes WHERE draft_id IN (
      SELECT d.id FROM meu_backup_db.commercial_drafts d
      JOIN meu_backup_db.commercial_accounts a ON a.id = d.account_id
      WHERE a.email LIKE 'fase3-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_drafts WHERE account_id IN (
      SELECT id FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase3-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_businesses WHERE account_id IN (
      SELECT id FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase3-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_email_tokens WHERE account_id IN (
      SELECT id FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase3-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase3-%@example.test'`).catch(() => {});
    await pool.end();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (pausedBefore === undefined) delete process.env.SAAS_COMMERCIAL_NEW_SALES_PAUSED;
    else process.env.SAAS_COMMERCIAL_NEW_SALES_PAUSED = pausedBefore;
    if (pilotFlagBefore === undefined) delete process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST_ENABLED;
    else process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST_ENABLED = pilotFlagBefore;
    if (pilotListBefore === undefined) delete process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST;
    else process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST = pilotListBefore;
  }
});
