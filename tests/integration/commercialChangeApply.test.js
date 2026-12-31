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
const { runProvisioning } = require('../../commercial/provisioningOrchestrator');
const { openNextCycle, requestChange, cancelPendingChange, cancelSubscription } = require('../../commercial/billingCore');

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

async function applyMigrations(pool) {
  const files = [
    '027_commercial_journey.sql', '028_commercial_session_version.sql', '029_commercial_billing.sql',
    '030_commercial_provision_status.sql', '031_commercial_checkout_draft_unique.sql',
    '032_commercial_checkout_init_point.sql', '033_commercial_provisioning.sql',
    '034_commercial_onboarding.sql', '037_operational_identity.sql',
    '038_commercial_versioned_checkout.sql', '039_commercial_superadmin_ops.sql',
    '040_restore_onboarding_legacy_unique.sql',
  ];
  for (const file of files) {
    const full = path.join(__dirname, '../../migrations/saas', file);
    if (!fs.existsSync(full)) continue;
    await pool.query(fs.readFileSync(full, 'utf8'));
  }
  await pool.query(fs.readFileSync(path.join(__dirname, '../../migrations/2026-12-30_commercial_offer_versions.sql'), 'utf8'));
}

async function readyAccount(server, email) {
  const draft = await request(server, { method: 'POST', path: '/api/commercial/drafts' });
  const headers = { 'x-draft-id': draft.json.public_id, 'x-draft-secret': draft.json.secret };
  await request(server, {
    method: 'PUT', path: `/api/commercial/drafts/${draft.json.public_id}/selection`, headers,
    body: { establishments: [{ reference: 'Casa Ciclo', packageKey: 'essencial' }], totalCents: 1 },
  });
  await request(server, {
    method: 'POST', path: '/api/commercial/signup', headers,
    body: {
      fullName: 'Ciclo Casa', email, phone: '11933332222',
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
    body: { legalName: 'Ciclo Casa Ltda', establishmentName: 'Casa Ciclo', segment: 'bar', postalCode: '01310100' },
  });
  await request(server, {
    method: 'POST', path: `/api/commercial/drafts/${draft.json.public_id}/review`,
    headers, token: verified.json.token, body: { totalCents: 1 },
  });
  return { draft, headers, token: verified.json.token };
}

test('mudança versionada aplica no próximo ciclo e preserva histórico', async (t) => {
  if (!TEST_URL) {
    t.skip('SAAS_TEST_DATABASE_URL ausente');
    return;
  }
  assertIsolatedDatabase(TEST_URL, { DATABASE_URL: TEST_URL });
  const keys = [
    'JWT_SECRET', 'SAAS_COMMERCIAL_PORTAL_ENABLED', 'SAAS_COMMERCIAL_DEMO_ENABLED', 'SAAS_COMMERCIAL_OUTBOX_ENABLED',
    'SAAS_COMMERCIAL_BILLING_ENABLED', 'SAAS_COMMERCIAL_CHECKOUT_ENABLED', 'SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED',
    'SAAS_COMMERCIAL_MP_SANDBOX_ENABLED', 'SAAS_COMMERCIAL_WEBHOOKS_ENABLED', 'SAAS_COMMERCIAL_FINANCE_PORTAL_ENABLED',
    'SAAS_COMMERCIAL_SUBSCRIPTION_CHANGES_ENABLED', 'SAAS_SELF_SERVICE_PROVISIONING_ENABLED',
    'SAAS_SELF_SERVICE_ONBOARDING_ENABLED', 'COMMERCIAL_PRICING_PREVIEW_ENABLED', 'SAAS_COMMERCIAL_DATABASE_MODE',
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
  process.env.SAAS_COMMERCIAL_SUBSCRIPTION_CHANGES_ENABLED = 'on';
  process.env.SAAS_SELF_SERVICE_PROVISIONING_ENABLED = 'on';
  process.env.SAAS_SELF_SERVICE_ONBOARDING_ENABLED = 'on';
  process.env.COMMERCIAL_PRICING_PREVIEW_ENABLED = 'true';
  process.env.SAAS_COMMERCIAL_DATABASE_MODE = 'isolated';

  const pool = new Pool({ connectionString: TEST_URL, max: 3 });
  let server;
  try {
    await applyMigrations(pool);
    const app = express();
    app.use(express.json());
    app.use('/api/commercial', commercialPortal(pool));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    const stamp = Date.now();
    const account = await readyAccount(server, `ciclo-${stamp}@example.test`);
    const checkout = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${account.draft.json.public_id}/checkout`,
      headers: { ...account.headers, 'idempotency-key': `ciclo-${stamp}` }, token: account.token,
      body: { totalCents: 1 },
    });
    assert.equal(checkout.json.checkout.amount_cents, 15000);
    await request(server, {
      method: 'POST', path: '/api/commercial/billing/mock/confirm', token: account.token,
      body: { outcome: 'approved' },
    });
    const finance = await request(server, { path: '/api/commercial/me/finance', token: account.token });
    const provisioned = await runProvisioning(pool, { subscriptionPublicId: finance.json.subscription.public_id });
    assert.equal(provisioned.status, 'completed');

    const accountId = (await pool.query(
      `SELECT id FROM meu_backup_db.commercial_accounts WHERE email = $1`,
      [`ciclo-${stamp}@example.test`],
    )).rows[0].id;
    const invoicesBefore = await pool.query(
      `SELECT COUNT(*)::int AS n FROM meu_backup_db.commercial_invoices i
         JOIN meu_backup_db.commercial_subscriptions s ON s.id = i.subscription_id
        WHERE s.account_id = $1`,
      [accountId],
    );

    const pending = await requestChange(pool, accountId, {
      establishments: [{ reference: 'Casa Ciclo', packageKey: 'gestao' }],
      totalCents: 1,
    }, 'contract');
    assert.equal(Number(pending.amount_cents), 55000);
    const stillCurrent = await pool.query(
      `SELECT amount_cents FROM meu_backup_db.commercial_subscriptions WHERE account_id = $1`,
      [accountId],
    );
    assert.equal(Number(stillCurrent.rows[0].amount_cents), 15000);

    const cycle = await openNextCycle(pool, accountId);
    assert.equal(cycle.status, 'open');
    const after = await pool.query(
      `SELECT s.amount_cents AS amount_cents, h.package_key, r.status AS status
         FROM meu_backup_db.commercial_subscriptions s
         JOIN meu_backup_db.commercial_subscription_houses h ON h.subscription_id = s.id
         JOIN meu_backup_db.commercial_change_requests r ON r.subscription_id = s.id
        WHERE s.account_id = $1
        ORDER BY r.id DESC LIMIT 1`,
      [accountId],
    );
    assert.equal(Number(after.rows[0].amount_cents), 55000);
    assert.equal(after.rows[0].package_key, 'gestao');
    assert.equal(after.rows[0].status, 'applied');
    const invoicesAfter = await pool.query(
      `SELECT i.cycle, i.amount_cents, i.status FROM meu_backup_db.commercial_invoices i
         JOIN meu_backup_db.commercial_subscriptions s ON s.id = i.subscription_id
        WHERE s.account_id = $1 ORDER BY i.cycle`,
      [accountId],
    );
    assert.equal(invoicesAfter.rows.length, invoicesBefore.rows[0].n + 1);
    assert.equal(Number(invoicesAfter.rows[0].amount_cents), 15000);
    assert.equal(Number(invoicesAfter.rows[invoicesAfter.rows.length - 1].amount_cents), 55000);
    const quotes = await pool.query(
      `SELECT COUNT(*)::int AS n FROM meu_backup_db.commercial_quotes q
         JOIN meu_backup_db.commercial_drafts d ON d.id = q.draft_id
        WHERE d.public_id = $1`,
      [account.draft.json.public_id],
    );
    assert.ok(quotes.rows[0].n >= 1);

    const other = await readyAccount(server, `ciclo-b-${stamp}@example.test`);
    await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${other.draft.json.public_id}/checkout`,
      headers: { ...other.headers, 'idempotency-key': `ciclo-b-${stamp}` }, token: other.token, body: {},
    });
    await request(server, {
      method: 'POST', path: '/api/commercial/billing/mock/confirm', token: other.token,
      body: { outcome: 'approved' },
    });
    const otherFinance = await request(server, { path: '/api/commercial/me/finance', token: other.token });
    await runProvisioning(pool, { subscriptionPublicId: otherFinance.json.subscription.public_id });
    const otherId = (await pool.query(
      `SELECT id FROM meu_backup_db.commercial_accounts WHERE email = $1`,
      [`ciclo-b-${stamp}@example.test`],
    )).rows[0].id;
    await requestChange(pool, otherId, {
      establishments: [{ reference: 'Casa Ciclo', packageKey: 'completo' }],
      totalCents: 9,
    }, 'contract');
    const canceled = await cancelPendingChange(pool, otherId);
    assert.equal(canceled.status, 'canceled');
    assert.equal(canceled.subscriptionAmountCents, 15000);
    await openNextCycle(pool, otherId);
    const kept = await pool.query(
      `SELECT amount_cents FROM meu_backup_db.commercial_subscriptions WHERE account_id = $1`,
      [otherId],
    );
    assert.equal(Number(kept.rows[0].amount_cents), 15000);

    const invoicesKept = await pool.query(
      `SELECT COUNT(*)::int AS n FROM meu_backup_db.commercial_invoices i
         JOIN meu_backup_db.commercial_subscriptions s ON s.id = i.subscription_id
        WHERE s.account_id = $1`,
      [otherId],
    );
    await request(server, {
      method: 'POST', path: '/api/commercial/billing/mock/confirm', token: other.token,
      body: { outcome: 'approved' },
    });
    await requestChange(pool, otherId, {
      establishments: [{ reference: 'Casa Ciclo', modules: ['cardapio', 'reservas'] }],
      totalCents: 1,
    }, 'contract');
    await openNextCycle(pool, otherId);
    const modules = await pool.query(
      `SELECT h.module_keys, h.package_key, s.amount_cents
         FROM meu_backup_db.commercial_subscription_houses h
         JOIN meu_backup_db.commercial_subscriptions s ON s.id = h.subscription_id
        WHERE s.account_id = $1`,
      [otherId],
    );
    assert.equal(modules.rows[0].package_key, null);
    assert.deepEqual(modules.rows[0].module_keys, ['cardapio', 'reservas']);
    assert.equal(Number(modules.rows[0].amount_cents), 60000);

    await request(server, {
      method: 'POST', path: '/api/commercial/billing/mock/confirm', token: other.token,
      body: { outcome: 'approved' },
    });
    await requestChange(pool, otherId, {
      establishments: [{ reference: 'Casa Ciclo', packageKey: 'essencial' }],
      totalCents: 1,
    }, 'contract');
    await openNextCycle(pool, otherId);
    const downgraded = await pool.query(
      `SELECT h.package_key, s.amount_cents
         FROM meu_backup_db.commercial_subscription_houses h
         JOIN meu_backup_db.commercial_subscriptions s ON s.id = h.subscription_id
        WHERE s.account_id = $1`,
      [otherId],
    );
    assert.equal(downgraded.rows[0].package_key, 'essencial');
    assert.equal(Number(downgraded.rows[0].amount_cents), 15000);

    const canceledSub = await cancelSubscription(pool, otherId);
    assert.equal(canceledSub.status, 'canceled');
    const invoicesAfterCancel = await pool.query(
      `SELECT COUNT(*)::int AS n FROM meu_backup_db.commercial_invoices i
         JOIN meu_backup_db.commercial_subscriptions s ON s.id = i.subscription_id
        WHERE s.account_id = $1`,
      [otherId],
    );
    assert.equal(invoicesAfterCancel.rows[0].n >= invoicesKept.rows[0].n, true);
    const paymentsAfterCancel = await pool.query(
      `SELECT COUNT(*)::int AS n FROM meu_backup_db.commercial_payments p
         JOIN meu_backup_db.commercial_invoices i ON i.id = p.invoice_id
         JOIN meu_backup_db.commercial_subscriptions s ON s.id = i.subscription_id
        WHERE s.account_id = $1`,
      [otherId],
    );
    assert.equal(paymentsAfterCancel.rows[0].n >= 1, true);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.end();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
