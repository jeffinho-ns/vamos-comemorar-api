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
const authenticateToken = require('../../middleware/auth');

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
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function verifiedAccount(server, pool, email) {
  const draft = await request(server, { method: 'POST', path: '/api/commercial/drafts' });
  const headers = { 'x-draft-id': draft.json.public_id, 'x-draft-secret': draft.json.secret };
  await request(server, {
    method: 'PUT',
    path: `/api/commercial/drafts/${draft.json.public_id}/selection`,
    headers,
    body: { keys: ['cardapio', 'reservas'], totalCents: 1 },
  });
  const signup = await request(server, {
    method: 'POST',
    path: '/api/commercial/signup',
    headers,
    body: {
      fullName: 'Revisao Fase', email, phone: '11966665555',
      password: PASSWORD, passwordConfirmation: PASSWORD, acceptTerms: true,
    },
  });
  assert.equal(signup.status, 200);
  const mail = await request(server, { path: `/api/commercial/dev/outbox?email=${encodeURIComponent(email)}` });
  const verified = await request(server, {
    method: 'POST',
    path: '/api/commercial/email/verify',
    body: { token: mail.json.messages.find((item) => item.purpose === 'verify').token },
  });
  assert.equal(verified.status, 200);
  const business = await request(server, {
    method: 'PUT',
    path: '/api/commercial/business',
    token: verified.json.token,
    body: {
      legalName: 'Revisao Eventos', establishmentName: 'Casa Revisao', segment: 'bar', postalCode: '01310100',
    },
  });
  assert.equal(business.status, 200);
  return { draft, headers, token: verified.json.token };
}

test('revisão comercial bloqueia cotação vencida, sessão antiga e catálogo demonstrativo forçado', async (t) => {
  if (!TEST_URL) {
    t.skip('SAAS_TEST_DATABASE_URL ausente');
    return;
  }
  assertIsolatedDatabase(TEST_URL, { DATABASE_URL: TEST_URL });
  const previous = {
    secret: process.env.JWT_SECRET,
    portal: process.env.SAAS_COMMERCIAL_PORTAL_ENABLED,
    demo: process.env.SAAS_COMMERCIAL_DEMO_ENABLED,
    outbox: process.env.SAAS_COMMERCIAL_OUTBOX_ENABLED,
  };
  process.env.JWT_SECRET = SECRET;
  process.env.SAAS_COMMERCIAL_PORTAL_ENABLED = 'on';
  process.env.SAAS_COMMERCIAL_DEMO_ENABLED = 'on';
  process.env.SAAS_COMMERCIAL_OUTBOX_ENABLED = 'on';
  const pool = new Pool({ connectionString: TEST_URL, max: 4 });
  let server;
  try {
    await pool.query(fs.readFileSync(path.join(__dirname, '../../migrations/saas/027_commercial_journey.sql'), 'utf8'));
    await pool.query(fs.readFileSync(path.join(__dirname, '../../migrations/saas/028_commercial_session_version.sql'), 'utf8'));
    const beforeOrgs = await pool.query('SELECT count(*)::int AS n FROM meu_backup_db.organizations');
    const beforeItems = await pool.query('SELECT count(*)::int AS n FROM meu_backup_db.subscription_items');
    const catalogRows = await pool.query(
      `SELECT key, availability FROM meu_backup_db.commercial_catalog_items ORDER BY key`,
    );
    assert.equal(catalogRows.rows.length, 14);
    assert.equal(catalogRows.rows.some((row) => row.availability === 'public'), false);

    const app = express();
    app.use(express.json());
    app.use('/api/commercial', commercialPortal(pool));
    app.get('/api/cardapio/probe', authenticateToken, (_req, res) => res.json({ ok: true }));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    const forced = await request(server, { path: '/api/commercial/catalog?demo=1' });
    assert.equal(forced.status, 200);
    assert.equal(forced.json.items.length, 0);
    process.env.SAAS_COMMERCIAL_DEMO_ENABLED = 'off';
    const hiddenDemo = await request(server, { path: '/api/commercial/demo/catalog?demo=1' });
    assert.equal(hiddenDemo.status, 404);
    const hiddenOutbox = await request(server, { path: '/api/commercial/dev/outbox?email=fase2-rev-a@example.test&demo=1' });
    assert.equal(hiddenOutbox.status, 404);
    process.env.SAAS_COMMERCIAL_DEMO_ENABLED = 'on';
    process.env.SAAS_COMMERCIAL_OUTBOX_ENABLED = 'off';
    const outboxOff = await request(server, { path: '/api/commercial/dev/outbox?email=fase2-rev-a@example.test' });
    assert.equal(outboxOff.status, 404);
    process.env.SAAS_COMMERCIAL_OUTBOX_ENABLED = 'on';

    const demo = await request(server, { path: '/api/commercial/demo/catalog' });
    for (const key of ['justino360', 'rh_ideia', 'bi_justino', 'platform', 'relatorios']) {
      assert.equal(demo.json.items.some((item) => item.key === key), false);
    }

    const main = await verifiedAccount(server, pool, 'fase2-rev-a@example.test');
    const preview = await request(server, {
      method: 'POST',
      path: `/api/commercial/drafts/${main.draft.json.public_id}/preview`,
      headers: main.headers,
      body: { totalCents: 1 },
    });
    assert.equal(preview.json.totalCents, 60000);
    assert.equal(preview.json.ignoredClientTotal, 1);
    const review = await request(server, {
      method: 'POST',
      path: `/api/commercial/drafts/${main.draft.json.public_id}/review`,
      headers: main.headers,
      token: main.token,
      body: { totalCents: 1 },
    });
    assert.equal(review.status, 200);
    assert.equal(review.json.status, 'awaiting_checkout');
    assert.equal(review.json.activatesModules, false);
    assert.equal(review.json.provisionsOperations, false);
    const portal = await request(server, { path: '/api/commercial/me', token: main.token });
    assert.equal(portal.json.operationalAccess, false);
    assert.equal(portal.json.billing.invoices.length, 0);
    const ops = await request(server, { path: '/api/cardapio/probe', token: main.token });
    assert.equal(ops.status, 403);

    await pool.query(
      `UPDATE meu_backup_db.commercial_quotes SET valid_until = now() - interval '1 hour'
        WHERE draft_id = (SELECT id FROM meu_backup_db.commercial_drafts WHERE public_id = $1)`,
      [main.draft.json.public_id],
    );
    const expired = await request(server, {
      method: 'POST',
      path: `/api/commercial/drafts/${main.draft.json.public_id}/review`,
      headers: main.headers,
      token: main.token,
    });
    assert.equal(expired.status, 409);
    assert.equal(expired.json.error, 'cotacao_expirada');
    const still = await pool.query(
      `SELECT status FROM meu_backup_db.commercial_drafts WHERE public_id = $1`,
      [main.draft.json.public_id],
    );
    assert.equal(still.rows[0].status, 'awaiting_checkout');

    const other = await verifiedAccount(server, pool, 'fase2-rev-b@example.test');
    const stolen = await request(server, {
      method: 'POST',
      path: `/api/commercial/drafts/${main.draft.json.public_id}/review`,
      headers: main.headers,
      token: other.token,
    });
    assert.equal(stolen.status, 404);
    await request(server, {
      method: 'PUT',
      path: `/api/commercial/drafts/${other.draft.json.public_id}/selection`,
      headers: other.headers,
      body: { keys: ['justino360'] },
    });
    const internal = await request(server, {
      method: 'POST',
      path: `/api/commercial/drafts/${other.draft.json.public_id}/review`,
      headers: other.headers,
      token: other.token,
    });
    assert.equal(internal.status, 403);
    const otherStatus = await pool.query(
      `SELECT status FROM meu_backup_db.commercial_drafts WHERE public_id = $1`,
      [other.draft.json.public_id],
    );
    assert.equal(otherStatus.rows[0].status, 'business_completed');

    const pending = await verifiedAccount(server, pool, 'fase2-rev-c@example.test');
    await pool.query(
      `INSERT INTO meu_backup_db.commercial_quotes (draft_id, version, purpose, total_cents, valid_until)
       SELECT id, 1, 'demonstration', 60000, now() - interval '2 hours'
         FROM meu_backup_db.commercial_drafts WHERE public_id = $1`,
      [pending.draft.json.public_id],
    );
    const blocked = await request(server, {
      method: 'POST',
      path: `/api/commercial/drafts/${pending.draft.json.public_id}/review`,
      headers: pending.headers,
      token: pending.token,
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.error, 'cotacao_expirada');
    const pendingStatus = await pool.query(
      `SELECT status FROM meu_backup_db.commercial_drafts WHERE public_id = $1`,
      [pending.draft.json.public_id],
    );
    assert.equal(pendingStatus.rows[0].status, 'business_completed');

    const raceEmail = 'fase2-rev-d@example.test';
    const raceSignup = await request(server, {
      method: 'POST',
      path: '/api/commercial/signup',
      body: {
        fullName: 'Corrida Token', email: raceEmail, phone: '11955554444',
        password: PASSWORD, passwordConfirmation: PASSWORD, acceptTerms: true,
      },
    });
    assert.equal(raceSignup.status, 200);
    const raceMail = await request(server, { path: `/api/commercial/dev/outbox?email=${encodeURIComponent(raceEmail)}` });
    const raceToken = raceMail.json.messages.find((item) => item.purpose === 'verify').token;
    const race = await Promise.all([
      request(server, { method: 'POST', path: '/api/commercial/email/verify', body: { token: raceToken } }),
      request(server, { method: 'POST', path: '/api/commercial/email/verify', body: { token: raceToken } }),
    ]);
    assert.equal(race.filter((item) => item.status === 200).length, 1);
    assert.equal(race.filter((item) => item.status === 401).length, 1);

    const wrong = await request(server, {
      method: 'POST', path: '/api/commercial/login',
      body: { email: 'fase2-rev-b@example.test', password: 'SenhaErrada-99' },
    });
    assert.equal(wrong.status, 401);
    const changed = await request(server, {
      method: 'PUT', path: '/api/commercial/me/password', token: other.token,
      body: { currentPassword: PASSWORD, nextPassword: 'SenhaNovaFase2-11' },
    });
    assert.equal(changed.status, 200);
    const oldSession = await request(server, { path: '/api/commercial/me', token: other.token });
    assert.equal(oldSession.status, 401);
    const newSession = await request(server, { path: '/api/commercial/me', token: changed.json.token });
    assert.equal(newSession.status, 200);

    const duplicate = await request(server, {
      method: 'POST', path: '/api/commercial/signup',
      body: {
        fullName: 'Revisao Fase', email: 'fase2-rev-a@example.test', phone: '11966665555',
        password: PASSWORD, passwordConfirmation: PASSWORD, acceptTerms: true,
      },
    });
    assert.equal(duplicate.status, 200);
    const rows = await pool.query(
      `SELECT count(*)::int AS n FROM meu_backup_db.commercial_accounts WHERE email = 'fase2-rev-a@example.test'`,
    );
    assert.equal(rows.rows[0].n, 1);
    const stale = await request(server, { method: 'POST', path: '/api/commercial/drafts' });
    await pool.query(
      `UPDATE meu_backup_db.commercial_drafts SET expires_at = now() - interval '1 minute' WHERE public_id = $1`,
      [stale.json.public_id],
    );
    const expiredDraft = await request(server, {
      path: `/api/commercial/drafts/${stale.json.public_id}`,
      headers: { 'x-draft-secret': stale.json.secret },
    });
    assert.equal(expiredDraft.status, 410);
    assert.equal(expiredDraft.json.error, 'rascunho_expirado');

    const afterOrgs = await pool.query('SELECT count(*)::int AS n FROM meu_backup_db.organizations');
    const afterItems = await pool.query('SELECT count(*)::int AS n FROM meu_backup_db.subscription_items');
    assert.equal(afterOrgs.rows[0].n, beforeOrgs.rows[0].n);
    assert.equal(afterItems.rows[0].n, beforeItems.rows[0].n);
    assert.equal(review.text.includes('password') , false);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.query(`DELETE FROM meu_backup_db.commercial_quote_lines WHERE quote_id IN (
      SELECT q.id FROM meu_backup_db.commercial_quotes q
      JOIN meu_backup_db.commercial_drafts d ON d.id = q.draft_id
      LEFT JOIN meu_backup_db.commercial_accounts a ON a.id = d.account_id
      WHERE a.email LIKE 'fase2-rev-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_quotes WHERE draft_id IN (
      SELECT d.id FROM meu_backup_db.commercial_drafts d
      LEFT JOIN meu_backup_db.commercial_accounts a ON a.id = d.account_id
      WHERE a.email LIKE 'fase2-rev-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_drafts WHERE account_id IN (
      SELECT id FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase2-rev-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_businesses WHERE account_id IN (
      SELECT id FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase2-rev-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_email_tokens WHERE account_id IN (
      SELECT id FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase2-rev-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase2-rev-%@example.test'`).catch(() => {});
    await pool.end();
    if (previous.secret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous.secret;
    if (previous.portal === undefined) delete process.env.SAAS_COMMERCIAL_PORTAL_ENABLED;
    else process.env.SAAS_COMMERCIAL_PORTAL_ENABLED = previous.portal;
    if (previous.demo === undefined) delete process.env.SAAS_COMMERCIAL_DEMO_ENABLED;
    else process.env.SAAS_COMMERCIAL_DEMO_ENABLED = previous.demo;
    if (previous.outbox === undefined) delete process.env.SAAS_COMMERCIAL_OUTBOX_ENABLED;
    else process.env.SAAS_COMMERCIAL_OUTBOX_ENABLED = previous.outbox;
  }
});
