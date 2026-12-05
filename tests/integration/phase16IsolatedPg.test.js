'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const { assertIsolatedDatabase } = require('../../scripts/saas/assert_isolated_database');
const tenantMiddleware = require('../../tenancy/tenantMiddleware');
const requireModule = require('../../tenancy/requireModule');
const auth = require('../../middleware/auth');
const { verifySocketUser, joinInboxRooms } = require('../../security/inboxRealtime');

const TEST_URL = process.env.SAAS_TEST_DATABASE_URL;
const SECRET = 'Phase16-Isolated-Secret-32chars!';

function request(server, { method = 'GET', path, token, headers = {} }) {
  const address = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: address.port,
        path,
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...headers,
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('fundação comercial e endpoints no Postgres isolado', async (t) => {
  if (!TEST_URL) {
    t.skip('SAAS_TEST_DATABASE_URL ausente');
    return;
  }
  assertIsolatedDatabase(TEST_URL, { DATABASE_URL: TEST_URL });
  const parsed = new URL(TEST_URL);
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.equal(parsed.port, '54329');
  assert.equal(parsed.pathname, '/agilizai_saas_test');

  const previousSecret = process.env.JWT_SECRET;
  const previousMode = process.env.SAAS_MODE;
  const previousEnforce = process.env.SAAS_COMMERCIAL_ENTITLEMENTS_ENABLED;
  process.env.JWT_SECRET = SECRET;
  process.env.SAAS_MODE = 'on';
  process.env.SAAS_COMMERCIAL_ENTITLEMENTS_ENABLED = 'on';

  const pool = new Pool({ connectionString: TEST_URL, max: 4 });
  const ids = {};
  let server;

  try {
    const identity = await pool.query('SELECT current_database() AS db, current_user AS db_user');
    assert.equal(identity.rows[0].db, 'agilizai_saas_test');
    assert.equal(identity.rows[0].db_user, 'saas_test');

    const catalog = await pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE availability = 'public')::int AS public_items
         FROM meu_backup_db.commercial_catalog_items`,
    );
    assert.equal(catalog.rows[0].total, 14);
    assert.equal(catalog.rows[0].public_items, 0);

    const prices = await pool.query(
      `SELECT c.key, p.amount_cents
         FROM meu_backup_db.commercial_catalog_items c
         JOIN meu_backup_db.catalog_price_versions p ON p.catalog_item_id = c.id
        WHERE c.key IN ('cardapio', 'reservas')
        ORDER BY c.key`,
    );
    assert.deepEqual(
      prices.rows.map((row) => [row.key, Number(row.amount_cents)]),
      [['cardapio', 15000], ['reservas', 45000]],
    );

    await assert.rejects(
      () => pool.query(
        `INSERT INTO meu_backup_db.commercial_catalog_items
           (key, commercial_name, category, availability)
         VALUES ('phase16-bad', 'Inválido', 'A', 'published')`,
      ),
      (err) => err.code === '23514',
    );

    const rls = await pool.query(
      `SELECT c.relrowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'meu_backup_db' AND c.relname = 'subscription_items'`,
    );
    assert.equal(rls.rows[0].relrowsecurity, false);

    const moduleRes = await pool.query(
      `INSERT INTO meu_backup_db.modules (key, name)
       VALUES ('cardapio', 'Cardápio')
       ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
    );
    ids.moduleId = moduleRes.rows[0].id;

    const managed = await pool.query(
      `INSERT INTO meu_backup_db.organizations (slug, name, status, commercial_mode)
       VALUES ('phase16-managed', 'Casa Gerenciada Fictícia', 'active', 'managed')
       RETURNING id`,
    );
    const selfServe = await pool.query(
      `INSERT INTO meu_backup_db.organizations (slug, name, status, commercial_mode)
       VALUES ('phase16-self', 'Casa Self Fictícia', 'active', 'self_service')
       RETURNING id`,
    );
    const selfEmpty = await pool.query(
      `INSERT INTO meu_backup_db.organizations (slug, name, status, commercial_mode)
       VALUES ('phase16-self-empty', 'Casa Self Sem Item', 'active', 'self_service')
       RETURNING id`,
    );
    ids.managed = managed.rows[0].id;
    ids.self = selfServe.rows[0].id;
    ids.selfEmpty = selfEmpty.rows[0].id;

    const est = await pool.query(
      `INSERT INTO meu_backup_db.establishments (organization_id, slug, name, legacy_place_id)
       VALUES ($1, 'phase16-managed-house', 'Casa G', 8701),
              ($2, 'phase16-self-house', 'Casa S', 8702)
       RETURNING id, organization_id, legacy_place_id`,
      [ids.managed, ids.self],
    );
    ids.placeManaged = 8701;
    ids.placeSelf = 8702;

    const users = await pool.query(
      `INSERT INTO public.users (email, organization_id)
       VALUES ('managed@phase16.test', $1), ('self@phase16.test', $2), ('empty@phase16.test', $3)
       RETURNING id, email`,
      [ids.managed, ids.self, ids.selfEmpty],
    );
    ids.users = Object.fromEntries(users.rows.map((row) => [row.email, row.id]));

    await pool.query(
      `INSERT INTO meu_backup_db.memberships (user_id, organization_id, establishment_id, is_active)
       SELECT u.id, o.id, NULL, TRUE
         FROM public.users u
         JOIN meu_backup_db.organizations o ON o.id = u.organization_id
        WHERE u.email LIKE '%@phase16.test'`,
    );
    await pool.query(
      `INSERT INTO meu_backup_db.subscriptions (organization_id, status)
       SELECT id, 'active' FROM meu_backup_db.organizations WHERE slug LIKE 'phase16-%'`,
    );
    await pool.query(
      `INSERT INTO meu_backup_db.organization_modules (organization_id, module_id, is_enabled)
       SELECT id, $1, TRUE FROM meu_backup_db.organizations WHERE slug LIKE 'phase16-%'`,
      [ids.moduleId],
    );
    await pool.query(
      `INSERT INTO meu_backup_db.subscription_items (organization_id, catalog_item_id, status)
       SELECT $1, id, 'active' FROM meu_backup_db.commercial_catalog_items WHERE key = 'cardapio'`,
      [ids.self],
    );

    const leak = await pool.query(
      `SELECT COUNT(*)::int AS n FROM meu_backup_db.subscription_items WHERE organization_id = $1`,
      [ids.managed],
    );
    assert.equal(leak.rows[0].n, 0);

    const app = express();
    app.set('pool', pool);
    app.use((req, res, next) => {
      const header = req.headers.authorization || '';
      if (!header.startsWith('Bearer ')) return next();
      try {
        req.user = jwt.verify(header.slice(7), require('../../security/jwtSecret').getJwtSecret());
      } catch (_) {
        return res.status(403).json({ error: 'INVALID_TOKEN' });
      }
      return next();
    });
    app.use(tenantMiddleware());
    app.get('/api/cardapio/probe', requireModule('cardapio'), (_req, res) => {
      res.json({ success: true });
    });
    app.get('/api/me/export', requireModule('cardapio'), (_req, res) => {
      res.json({ success: true, export: true });
    });
    app.post('/api/cardapio/probe', requireModule('cardapio'), (_req, res) => {
      res.json({ success: true });
    });

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    function tokenFor(email, organizationId) {
      return jwt.sign(
        { id: ids.users[email], email, role: 'admin', organization_id: organizationId },
        SECRET,
        { expiresIn: '5m' },
      );
    }

    const managedOk = await request(server, {
      path: '/api/cardapio/probe',
      token: tokenFor('managed@phase16.test', ids.managed),
    });
    assert.equal(managedOk.status, 200);

    const selfOk = await request(server, {
      path: '/api/cardapio/probe',
      token: tokenFor('self@phase16.test', ids.self),
    });
    assert.equal(selfOk.status, 200);

    const selfDenied = await request(server, {
      path: '/api/cardapio/probe',
      token: tokenFor('empty@phase16.test', ids.selfEmpty),
    });
    assert.equal(selfDenied.status, 403);

    const crossed = await request(server, {
      path: `/api/cardapio/probe?establishment_id=${ids.placeSelf}`,
      token: tokenFor('managed@phase16.test', ids.managed),
    });
    assert.equal(crossed.status, 403);

    const expired = jwt.sign(
      { id: ids.users['managed@phase16.test'], email: 'managed@phase16.test', organization_id: ids.managed },
      SECRET,
      { expiresIn: '-1s' },
    );
    const expiredRes = await request(server, { path: '/api/cardapio/probe', token: expired });
    assert.equal(expiredRes.status, 403);

    const otherKey = jwt.sign(
      { id: ids.users['managed@phase16.test'], email: 'managed@phase16.test', organization_id: ids.managed },
      'Another-Key-Not-The-Server-Secret-99',
    );
    const otherRes = await request(server, { path: '/api/cardapio/probe', token: otherKey });
    assert.equal(otherRes.status, 403);

    await pool.query(
      `UPDATE meu_backup_db.organizations SET status = 'suspended' WHERE id = $1`,
      [ids.managed],
    );
    const suspendedRead = await request(server, {
      path: '/api/cardapio/probe',
      token: tokenFor('managed@phase16.test', ids.managed),
    });
    assert.equal(suspendedRead.status, 403);
    const closure = await request(server, {
      path: '/api/me/export',
      token: tokenFor('managed@phase16.test', ids.managed),
    });
    assert.equal(closure.status, 200);

    const anonymousSocket = { handshake: { auth: {}, headers: {} }, data: {}, rooms: [], join(room) { this.rooms.push(room); } };
    assert.equal(verifySocketUser(anonymousSocket), null);
    const authedSocket = {
      handshake: { auth: { token: tokenFor('self@phase16.test', ids.self) }, headers: {} },
      data: {},
      rooms: [],
      join(room) { this.rooms.push(room); },
    };
    authedSocket.data.user = verifySocketUser(authedSocket);
    const rooms = await joinInboxRooms(authedSocket, pool);
    assert.ok(rooms.includes('whatsapp_inbox_est_8702'), JSON.stringify(rooms));
    assert.equal(rooms.includes('whatsapp_inbox_est_8701'), false);
    assert.equal(est.rowCount, 2);

    const missing = await new Promise((resolve) => {
      const req = { headers: {}, method: 'GET', path: '/x' };
      const res = { statusCode: 0, status(code) { this.statusCode = code; return this; }, json() { resolve(this.statusCode); } };
      auth(req, res, () => resolve(0));
    });
    assert.equal(missing, 403);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.query(`DELETE FROM meu_backup_db.subscription_items WHERE organization_id = ANY($1::int[])`, [[ids.self, ids.selfEmpty, ids.managed].filter(Boolean)]);
    await pool.query(`DELETE FROM meu_backup_db.organization_modules WHERE organization_id = ANY($1::int[])`, [[ids.self, ids.selfEmpty, ids.managed].filter(Boolean)]);
    await pool.query(`DELETE FROM meu_backup_db.subscriptions WHERE organization_id = ANY($1::int[])`, [[ids.self, ids.selfEmpty, ids.managed].filter(Boolean)]);
    await pool.query(`DELETE FROM meu_backup_db.memberships WHERE organization_id = ANY($1::int[])`, [[ids.self, ids.selfEmpty, ids.managed].filter(Boolean)]);
    await pool.query(`DELETE FROM meu_backup_db.establishments WHERE slug LIKE 'phase16-%'`);
    await pool.query(`DELETE FROM public.users WHERE email LIKE '%@phase16.test'`);
    await pool.query(`DELETE FROM meu_backup_db.organizations WHERE slug LIKE 'phase16-%'`);
    await pool.end();
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
    if (previousMode === undefined) delete process.env.SAAS_MODE;
    else process.env.SAAS_MODE = previousMode;
    if (previousEnforce === undefined) delete process.env.SAAS_COMMERCIAL_ENTITLEMENTS_ENABLED;
    else process.env.SAAS_COMMERCIAL_ENTITLEMENTS_ENABLED = previousEnforce;
  }
});
