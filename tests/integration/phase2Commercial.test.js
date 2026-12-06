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
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('portal comercial persiste jornada sem ativar módulo nem organização', async (t) => {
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
    const identity = await pool.query('SELECT current_database() AS db, current_user AS db_user');
    assert.equal(identity.rows[0].db, 'agilizai_saas_test');
    assert.equal(identity.rows[0].db_user, 'saas_test');
    const migration = fs.readFileSync(path.join(__dirname, '../../migrations/saas/027_commercial_journey.sql'), 'utf8');
    await pool.query(migration);
    await pool.query(migration);
    const migration028 = fs.readFileSync(path.join(__dirname, '../../migrations/saas/028_commercial_session_version.sql'), 'utf8');
    await pool.query(migration028);
    const beforeOrgs = await pool.query('SELECT count(*)::int AS n FROM meu_backup_db.organizations');
    const beforeItems = await pool.query('SELECT count(*)::int AS n FROM meu_backup_db.subscription_items');

    const app = express();
    app.use(express.json());
    app.use('/api/commercial', commercialPortal(pool));
    app.get('/api/cardapio/probe', authenticateToken, (_req, res) => res.json({ ok: true }));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    const catalog = await request(server, { path: '/api/commercial/catalog' });
    assert.equal(catalog.status, 200);
    assert.equal(catalog.json.items.length, 0);
    const demo = await request(server, { path: '/api/commercial/demo/catalog' });
    assert.equal(demo.json.items.some((item) => item.key === 'justino360'), false);
    assert.equal(demo.json.items.some((item) => item.key === 'cardapio' && item.selectable), true);
    assert.equal(demo.json.items.find((item) => item.key === 'eventos').selectable, false);

    const draft = await request(server, { method: 'POST', path: '/api/commercial/drafts' });
    assert.equal(draft.status, 201);
    const headers = { 'x-draft-id': draft.json.public_id, 'x-draft-secret': draft.json.secret };
    const selected = await request(server, {
      method: 'PUT',
      path: `/api/commercial/drafts/${draft.json.public_id}/selection`,
      headers,
      body: { keys: ['cardapio', 'reservas'], totalCents: 1 },
    });
    assert.equal(selected.status, 200);
    const preview = await request(server, {
      method: 'POST',
      path: `/api/commercial/drafts/${draft.json.public_id}/preview`,
      headers,
      body: { totalCents: 1 },
    });
    assert.equal(preview.json.totalCents, 60000);
    assert.equal(preview.json.ignoredClientTotal, 1);
    assert.equal(preview.json.activatesModules, false);

    await pool.query(
      `UPDATE meu_backup_db.catalog_price_versions SET amount_cents = 16000
        WHERE label = 'referencia-inicial'
          AND catalog_item_id = (SELECT id FROM meu_backup_db.commercial_catalog_items WHERE key = 'cardapio')`,
    );
    const repriced = await request(server, {
      method: 'POST',
      path: `/api/commercial/drafts/${draft.json.public_id}/preview`,
      headers,
      body: { totalCents: 60000 },
    });
    assert.equal(repriced.json.totalCents, 61000);

    const internal = await request(server, {
      method: 'PUT',
      path: `/api/commercial/drafts/${draft.json.public_id}/selection`,
      headers,
      body: { keys: ['justino360'] },
    });
    assert.equal(internal.status, 200);
    const blocked = await request(server, {
      method: 'POST',
      path: `/api/commercial/drafts/${draft.json.public_id}/preview`,
      headers,
    });
    assert.equal(blocked.status, 403);
    await request(server, {
      method: 'PUT',
      path: `/api/commercial/drafts/${draft.json.public_id}/selection`,
      headers,
      body: { keys: ['cardapio', 'reservas'] },
    });

    const weak = await request(server, {
      method: 'POST',
      path: '/api/commercial/signup',
      headers,
      body: { fullName: 'Ana Fase', email: 'fase2-a@example.test', phone: '11999990000', password: '1234', passwordConfirmation: '1234', acceptTerms: true },
    });
    assert.equal(weak.status, 400);
    const signupBody = {
      fullName: 'Ana Fase', email: 'fase2-a@example.test', phone: '11999990000',
      password: PASSWORD, passwordConfirmation: PASSWORD, acceptTerms: true,
    };
    const created = await request(server, {
      method: 'POST', path: '/api/commercial/signup', headers: { ...headers, 'idempotency-key': 'fase2-signup-1' }, body: signupBody,
    });
    assert.equal(created.status, 200);
    const replay = await request(server, {
      method: 'POST', path: '/api/commercial/signup', headers: { ...headers, 'idempotency-key': 'fase2-signup-1' }, body: signupBody,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.message, created.json.message);
    const duplicate = await request(server, {
      method: 'POST', path: '/api/commercial/signup', headers, body: signupBody,
    });
    assert.equal(duplicate.status, 200);
    const accounts = await pool.query(`SELECT count(*)::int AS n FROM meu_backup_db.commercial_accounts WHERE email = 'fase2-a@example.test'`);
    assert.equal(accounts.rows[0].n, 1);

    const outbox = await request(server, { path: '/api/commercial/dev/outbox?email=fase2-a@example.test' });
    const verifyToken = outbox.json.messages.find((item) => item.purpose === 'verify').token;
    const verified = await request(server, { method: 'POST', path: '/api/commercial/email/verify', body: { token: verifyToken } });
    assert.equal(verified.status, 200);
    const reused = await request(server, { method: 'POST', path: '/api/commercial/email/verify', body: { token: verifyToken } });
    assert.equal(reused.status, 401);

    const other = await request(server, {
      method: 'POST', path: '/api/commercial/signup',
      body: {
        fullName: 'Bia Fase', email: 'fase2-b@example.test', phone: '21988887777',
        password: PASSWORD, passwordConfirmation: PASSWORD, acceptTerms: true,
      },
    });
    assert.equal(other.status, 200);
    const otherMail = await request(server, { path: '/api/commercial/dev/outbox?email=fase2-b@example.test' });
    const otherVerified = await request(server, {
      method: 'POST', path: '/api/commercial/email/verify',
      body: { token: otherMail.json.messages[0].token },
    });
    const mine = await request(server, { path: '/api/commercial/me', token: verified.json.token });
    const theirs = await request(server, { path: '/api/commercial/me', token: otherVerified.json.token });
    assert.equal(mine.json.account.email, 'fase2-a@example.test');
    assert.equal(theirs.json.account.email, 'fase2-b@example.test');
    assert.equal(mine.json.operationalAccess, false);

    const business = await request(server, {
      method: 'PUT', path: '/api/commercial/business', token: verified.json.token,
      body: {
        legalName: 'Ana Fase Eventos', tradeName: 'Casa Ana', documentKind: 'cpf', documentNumber: '12345678901',
        segment: 'restaurante', postalCode: '01310-100', establishmentName: 'Casa Ana',
      },
    });
    assert.equal(business.status, 200);
    assert.equal(business.json.officialIdentityCheck, false);
    assert.equal(business.json.cepMock, true);

    const review = await request(server, {
      method: 'POST', path: `/api/commercial/drafts/${draft.json.public_id}/review`,
      headers, token: verified.json.token, body: { totalCents: 1 },
    });
    assert.equal(review.status, 200);
    assert.equal(review.json.quote.total_cents, 61000);
    assert.equal(review.json.quote.purpose, 'demonstration');
    assert.equal(review.json.activatesModules, false);
    assert.equal(review.json.provisionsOperations, false);
    assert.equal(review.json.status, 'awaiting_checkout');

    const commercialOnOps = await request(server, { path: '/api/cardapio/probe', token: verified.json.token });
    assert.equal(commercialOnOps.status, 403);
    const forged = jwt.sign({ id: 1, email: 'fase2-a@example.test', role: 'admin' }, 'Outra-Chave-Com-Entropia-Suficiente-99');
    const forgedOps = await request(server, { path: '/api/cardapio/probe', token: forged });
    assert.equal(forgedOps.status, 403);

    const afterOrgs = await pool.query('SELECT count(*)::int AS n FROM meu_backup_db.organizations');
    const afterItems = await pool.query('SELECT count(*)::int AS n FROM meu_backup_db.subscription_items');
    assert.equal(afterOrgs.rows[0].n, beforeOrgs.rows[0].n);
    assert.equal(afterItems.rows[0].n, beforeItems.rows[0].n);

    process.env.SAAS_COMMERCIAL_PORTAL_ENABLED = 'off';
    const hidden = await request(server, { path: '/api/commercial/catalog' });
    assert.equal(hidden.status, 404);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.query(
      `UPDATE meu_backup_db.catalog_price_versions SET amount_cents = 15000
        WHERE label = 'referencia-inicial'
          AND catalog_item_id = (SELECT id FROM meu_backup_db.commercial_catalog_items WHERE key = 'cardapio')`,
    ).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_quote_lines WHERE quote_id IN (
      SELECT q.id FROM meu_backup_db.commercial_quotes q
      JOIN meu_backup_db.commercial_drafts d ON d.id = q.draft_id
      JOIN meu_backup_db.commercial_accounts a ON a.id = d.account_id
      WHERE a.email LIKE 'fase2-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_quotes WHERE draft_id IN (
      SELECT d.id FROM meu_backup_db.commercial_drafts d
      JOIN meu_backup_db.commercial_accounts a ON a.id = d.account_id
      WHERE a.email LIKE 'fase2-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_drafts WHERE account_id IN (
      SELECT id FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase2-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_businesses WHERE account_id IN (
      SELECT id FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase2-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_email_tokens WHERE account_id IN (
      SELECT id FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase2-%@example.test')`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_accounts WHERE email LIKE 'fase2-%@example.test'`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.commercial_idempotency_keys WHERE idempotency_key LIKE 'fase2-%'`).catch(() => {});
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

test('recuperação de senha é de uso único e o limite recusa abuso', async (t) => {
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
  const pool = new Pool({ connectionString: TEST_URL, max: 2 });
  let server;
  const email = 'fase2-reset@example.test';
  try {
    const migration028 = fs.readFileSync(path.join(__dirname, '../../migrations/saas/028_commercial_session_version.sql'), 'utf8');
    await pool.query(migration028);
    const app = express();
    app.use(express.json());
    app.use('/api/commercial', commercialPortal(pool));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    const signup = await request(server, {
      method: 'POST',
      path: '/api/commercial/signup',
      body: {
        fullName: 'Rita Reset', email, phone: '11977776666',
        password: PASSWORD, passwordConfirmation: PASSWORD, acceptTerms: true,
      },
    });
    assert.equal(signup.status, 200);
    const mail = await request(server, { path: `/api/commercial/dev/outbox?email=${email}` });
    const verified = await request(server, {
      method: 'POST', path: '/api/commercial/email/verify',
      body: { token: mail.json.messages.find((item) => item.purpose === 'verify').token },
    });
    assert.equal(verified.status, 200);

    const unknown = await request(server, {
      method: 'POST', path: '/api/commercial/password/forgot',
      body: { email: 'fase2-ninguem@example.test' },
    });
    assert.equal(unknown.status, 200);
    assert.equal(unknown.json.message, 'Se a conta existir, enviamos as instruções.');
    const known = await request(server, {
      method: 'POST', path: '/api/commercial/password/forgot',
      body: { email },
    });
    assert.equal(known.status, 200);
    assert.equal(known.json.message, unknown.json.message);
    const resetMail = await request(server, { path: `/api/commercial/dev/outbox?email=${email}` });
    const resetToken = resetMail.json.messages.find((item) => item.purpose === 'reset').token;
    const nextPassword = 'SenhaNovaFase2-11';
    const reset = await request(server, {
      method: 'POST', path: '/api/commercial/password/reset',
      body: { token: resetToken, password: nextPassword },
    });
    assert.equal(reset.status, 200);
    const reused = await request(server, {
      method: 'POST', path: '/api/commercial/password/reset',
      body: { token: resetToken, password: 'OutraSenhaFase2-12' },
    });
    assert.equal(reused.status, 401);
    const oldLogin = await request(server, {
      method: 'POST', path: '/api/commercial/login',
      body: { email, password: PASSWORD },
    });
    assert.equal(oldLogin.status, 401);
    const newLogin = await request(server, {
      method: 'POST', path: '/api/commercial/login',
      body: { email, password: nextPassword },
    });
    assert.equal(newLogin.status, 200);

    let limited = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      limited = await request(server, {
        method: 'POST', path: '/api/commercial/password/forgot',
        body: { email },
      });
      if (limited.status === 429) break;
    }
    assert.equal(limited.status, 429);
    assert.equal(limited.json.error, 'muitas_tentativas');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.query(`DELETE FROM meu_backup_db.commercial_email_tokens WHERE account_id IN (
      SELECT id FROM meu_backup_db.commercial_accounts WHERE email = $1)`, [email]).catch(() => {});
    await pool.query('DELETE FROM meu_backup_db.commercial_accounts WHERE email = $1', [email]).catch(() => {});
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
