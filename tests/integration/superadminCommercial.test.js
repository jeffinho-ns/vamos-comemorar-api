'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const { assertIsolatedDatabase } = require('../../scripts/saas/assert_isolated_database');
const superadminCommercial = require('../../routes/superadminCommercial');

const TEST_URL = process.env.SAAS_TEST_DATABASE_URL;
const SECRET = 'Phase2-Portal-Secret-With-Entropy-32!';

function request(server, { method = 'GET', path: reqPath, token, body }) {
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
  const files = ['038_commercial_versioned_checkout.sql', '039_commercial_superadmin_ops.sql', '040_restore_onboarding_legacy_unique.sql'];
  for (const file of files) {
    const full = path.join(__dirname, '../../migrations/saas', file);
    if (!fs.existsSync(full)) continue;
    const sql = fs.readFileSync(full, 'utf8');
    await pool.query(sql);
  }
  await pool.query(fs.readFileSync(path.join(__dirname, '../../migrations/2026-12-30_commercial_offer_versions.sql'), 'utf8'));
}

test('superadmin comercial versiona oferta, audita e recusa franquia ilimitada', async (t) => {
  if (!TEST_URL) {
    t.skip('SAAS_TEST_DATABASE_URL ausente');
    return;
  }
  assertIsolatedDatabase(TEST_URL, { DATABASE_URL: TEST_URL });
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = SECRET;
  const pool = new Pool({ connectionString: TEST_URL, max: 2 });
  let server;
  try {
    await applyMigrations(pool);
    const admin = await pool.query(
      `INSERT INTO public.users (name, email, password, role, is_super_admin)
       VALUES ('Super Comercial', $1, 'x', 'admin', TRUE)
       RETURNING id, email, name, role`,
      [`super-comercial-${Date.now()}@example.test`],
    );
    const token = jwt.sign({
      id: admin.rows[0].id,
      email: admin.rows[0].email,
      name: admin.rows[0].name,
      role: 'admin',
      is_super_admin: true,
    }, SECRET);

    const app = express();
    app.use(express.json());
    app.set('pool', pool);
    app.use('/api/superadmin', superadminCommercial(pool));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    const anonymous = await request(server, { path: '/api/superadmin/commercial/offers' });
    assert.equal(anonymous.status, 403);

    const before = await pool.query(
      `SELECT version, amount_cents, checkout_enabled
         FROM meu_backup_db.commercial_offer_versions
        WHERE offer_key = 'essencial' ORDER BY version DESC LIMIT 1`,
    );
    const currentVersion = Number(before.rows[0].version);
    const currentAmount = Number(before.rows[0].amount_cents);
    const listed = await request(server, { path: '/api/superadmin/commercial/offers', token });
    assert.equal(listed.status, 200);
    assert.equal(listed.json.success, true);
    assert.ok(Array.isArray(listed.json.data.offers));
    const essencial = listed.json.data.offers.find((row) => row.offer_key === 'essencial');
    assert.equal(essencial.version, currentVersion);

    const subscriptionsBefore = await pool.query(
      `SELECT COALESCE(SUM(amount_cents),0)::int AS total FROM meu_backup_db.commercial_subscriptions`,
    );
    const created = await request(server, {
      method: 'POST', path: '/api/superadmin/commercial/offers', token,
      body: { offerKey: 'essencial', amountCents: currentAmount, reason: 'teste de versão sem efeito retroativo' },
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.data.version, currentVersion + 1);
    assert.equal(created.json.data.checkout_enabled, false);
    const old = await pool.query(
      `SELECT amount_cents FROM meu_backup_db.commercial_offer_versions
        WHERE offer_key = 'essencial' AND version = $1`,
      [currentVersion],
    );
    assert.equal(Number(old.rows[0].amount_cents), currentAmount);
    const subscriptionsAfterVersion = await pool.query(
      `SELECT COALESCE(SUM(amount_cents),0)::int AS total FROM meu_backup_db.commercial_subscriptions`,
    );
    assert.equal(subscriptionsAfterVersion.rows[0].total, subscriptionsBefore.rows[0].total);

    const policies = await request(server, { path: '/api/superadmin/commercial/usage-policies', token });
    assert.equal(policies.status, 200);
    if (policies.json.data[0]) {
      const refused = await request(server, {
        method: 'PATCH',
        path: `/api/superadmin/commercial/usage-policies/${policies.json.data[0].id}`,
        token,
        body: { unlimited: true },
      });
      assert.equal(refused.status, 409);
      const patched = await request(server, {
        method: 'PATCH',
        path: `/api/superadmin/commercial/usage-policies/${policies.json.data[0].id}`,
        token,
        body: { includedQuantity: null, overageAmountCents: null, alertThreshold: null, hardLimit: null },
      });
      assert.equal(patched.status, 200);
      assert.equal(patched.json.data.unlimited, false);
      assert.equal(patched.json.data.overage_billing_enabled, false);
    }

    const contracts = await request(server, { path: '/api/superadmin/commercial/contracts', token });
    assert.equal(contracts.status, 200);
    const org = await pool.query(
      `INSERT INTO meu_backup_db.organizations (slug, name, commercial_mode)
       VALUES ($1, 'Contrato Isolado', 'self_service')
       RETURNING id`,
      [`contrato-isolado-${Date.now()}`],
    );
    const beforeAmount = await pool.query(
      `SELECT COALESCE(SUM(amount_cents),0)::int AS total FROM meu_backup_db.commercial_subscriptions`,
    );
    const custom = await request(server, {
      method: 'POST', path: '/api/superadmin/commercial/contracts', token,
      body: {
        organizationId: org.rows[0].id,
        offerKey: 'gestao',
        amountCents: 50000,
        reason: 'contrato personalizado isolado sem alterar mensalidade vigente',
      },
    });
    assert.equal(custom.status, 201);
    assert.equal(custom.json.data.contracted_cents, 50000);
    const afterAmount = await pool.query(
      `SELECT COALESCE(SUM(amount_cents),0)::int AS total FROM meu_backup_db.commercial_subscriptions`,
    );
    assert.equal(afterAmount.rows[0].total, beforeAmount.rows[0].total);
    const audit = await request(server, { path: '/api/superadmin/commercial/audit', token });
    assert.equal(audit.status, 200);
    assert.ok(audit.json.data.some((row) => row.action_type === 'commercial_offer_version'));
    const subscriptions = await request(server, { path: '/api/superadmin/commercial/subscriptions', token });
    assert.equal(subscriptions.status, 200);
    assert.equal(typeof subscriptions.json.data.mrrCents, 'number');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.end();
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  }
});
