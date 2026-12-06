'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execSync } = require('child_process');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const { Server } = require('socket.io');
const { assertIsolatedDatabase } = require('../../scripts/saas/assert_isolated_database');
const { createSocialRouter } = require('../../security/socialLogin');
const { joinInboxRooms, emitInboxUpdate } = require('../../security/inboxRealtime');
const { invalidateScopeCaches } = require('../../tenancy/scopeCache');
const usersRouter = require('../../routes/users');
const superadminRouter = require('../../routes/superadmin');
const authenticateToken = require('../../middleware/auth');
const tenantMiddleware = require('../../tenancy/tenantMiddleware');
const requireModule = require('../../tenancy/requireModule');

const TEST_URL = process.env.SAAS_TEST_DATABASE_URL;
const SECRET = 'Phase16-Gate-Secret-With-Entropy-32!';

function request(server, { method = 'GET', path: reqPath, token, body, headers = {} }) {
  const address = server.address();
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: address.port,
        path: reqPath,
        method,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
          resolve({ status: res.statusCode, json, text });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function ensureRepresentativeSchema(pool) {
  await pool.query(`
    ALTER TABLE public.users ADD COLUMN IF NOT EXISTS name text;
    ALTER TABLE public.users ADD COLUMN IF NOT EXISTS password text;
    ALTER TABLE public.users ADD COLUMN IF NOT EXISTS cpf text;
    ALTER TABLE public.users ADD COLUMN IF NOT EXISTS role text;
    ALTER TABLE public.users ADD COLUMN IF NOT EXISTS provider text;
    ALTER TABLE public.users ADD COLUMN IF NOT EXISTS is_super_admin boolean NOT NULL DEFAULT false;
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.user_establishment_permissions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      user_email VARCHAR(255),
      establishment_id INTEGER NOT NULL,
      is_active BOOLEAN DEFAULT TRUE,
      can_manage_reservations BOOLEAN DEFAULT FALSE,
      can_create_edit_reservations BOOLEAN DEFAULT FALSE,
      can_manage_checkins BOOLEAN DEFAULT FALSE,
      can_manage_whatsapp BOOLEAN DEFAULT FALSE,
      can_configure_ia BOOLEAN DEFAULT FALSE,
      can_view_cardapio BOOLEAN DEFAULT TRUE,
      can_create_cardapio BOOLEAN DEFAULT FALSE,
      can_edit_cardapio BOOLEAN DEFAULT FALSE,
      can_delete_cardapio BOOLEAN DEFAULT FALSE,
      can_view_reports BOOLEAN DEFAULT FALSE,
      can_view_os BOOLEAN DEFAULT FALSE,
      can_create_os BOOLEAN DEFAULT FALSE,
      can_edit_os BOOLEAN DEFAULT FALSE,
      can_view_operational_detail BOOLEAN DEFAULT FALSE,
      can_create_operational_detail BOOLEAN DEFAULT FALSE,
      can_edit_operational_detail BOOLEAN DEFAULT FALSE,
      can_access_justino360 BOOLEAN DEFAULT FALSE,
      can_manage_justino360 BOOLEAN DEFAULT FALSE,
      can_validate_justino360 BOOLEAN DEFAULT FALSE,
      can_access_rh_ideia BOOLEAN DEFAULT FALSE,
      can_manage_rh_ideia BOOLEAN DEFAULT FALSE,
      can_validate_rh_ideia BOOLEAN DEFAULT FALSE,
      menu_access JSONB,
      bi_menu_access JSONB
    );
    ALTER TABLE public.user_establishment_permissions
      ADD COLUMN IF NOT EXISTS can_create_edit_reservations BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_manage_checkins BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_manage_whatsapp BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_configure_ia BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_create_cardapio BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_edit_cardapio BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_delete_cardapio BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_view_reports BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_view_os BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_create_os BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_edit_os BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_view_operational_detail BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_create_operational_detail BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_edit_operational_detail BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_access_justino360 BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_manage_justino360 BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_validate_justino360 BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_access_rh_ideia BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_manage_rh_ideia BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS can_validate_rh_ideia BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS menu_access JSONB,
      ADD COLUMN IF NOT EXISTS bi_menu_access JSONB;
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.action_logs (
      id SERIAL PRIMARY KEY,
      user_id INTEGER,
      user_name TEXT,
      user_email TEXT,
      user_role TEXT,
      action_type TEXT,
      action_description TEXT,
      resource_type TEXT,
      resource_id INTEGER,
      establishment_id INTEGER,
      establishment_name TEXT,
      ip_address TEXT,
      user_agent TEXT,
      request_method TEXT,
      request_url TEXT,
      status TEXT,
      additional_data JSONB,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  const migration004 = fs.readFileSync(
    path.join(__dirname, '../../migrations/saas/004_add_organization_id.sql'),
    'utf8',
  );
  await pool.query(migration004);
}

test('login, sessão social, impersonação e contexto no Postgres isolado', async (t) => {
  if (!TEST_URL) {
    t.skip('SAAS_TEST_DATABASE_URL ausente');
    return;
  }
  assertIsolatedDatabase(TEST_URL, { DATABASE_URL: TEST_URL });
  const parsed = new URL(TEST_URL);
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.equal(parsed.pathname, '/agilizai_saas_test');

  const previousSecret = process.env.JWT_SECRET;
  const previousMode = process.env.SAAS_MODE;
  process.env.JWT_SECRET = SECRET;
  process.env.SAAS_MODE = 'on';

  const pool = new Pool({ connectionString: TEST_URL, max: 4 });
  const created = [];
  let server;
  try {
    const identity = await pool.query('SELECT current_database() AS db, current_user AS db_user');
    assert.equal(identity.rows[0].db, 'agilizai_saas_test');
    assert.equal(identity.rows[0].db_user, 'saas_test');
    await ensureRepresentativeSchema(pool);

    const module = await pool.query(
      `INSERT INTO meu_backup_db.modules (key, name)
       VALUES ('cardapio', 'Cardápio')
       ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
    );
    const orgA = await pool.query(
      `INSERT INTO meu_backup_db.organizations (slug, name, status, commercial_mode)
       VALUES ('phase16-gate-a', 'Org A', 'active', 'managed') RETURNING id`,
    );
    const orgB = await pool.query(
      `INSERT INTO meu_backup_db.organizations (slug, name, status, commercial_mode)
       VALUES ('phase16-gate-b', 'Org B', 'active', 'managed') RETURNING id`,
    );
    const idA = orgA.rows[0].id;
    const idB = orgB.rows[0].id;
    created.push(idA, idB);
    await pool.query(
      `INSERT INTO meu_backup_db.establishments (organization_id, slug, name, legacy_place_id)
       VALUES ($1, 'phase16-gate-house-a', 'Casa A', 8801), ($2, 'phase16-gate-house-b', 'Casa B', 8802)`,
      [idA, idB],
    );
    await pool.query(
      `INSERT INTO meu_backup_db.subscriptions (organization_id, status)
       SELECT id, 'active' FROM meu_backup_db.organizations WHERE slug LIKE 'phase16-gate-%'`,
    );
    await pool.query(
      `INSERT INTO meu_backup_db.organization_modules (organization_id, module_id, is_enabled)
       SELECT id, $1, TRUE FROM meu_backup_db.organizations WHERE slug LIKE 'phase16-gate-%'`,
      [module.rows[0].id],
    );

    const password = 'senha-fase16-correta';
    const hash = await bcrypt.hash(password, 4);
    const single = await pool.query(
      `INSERT INTO public.users (name, email, password, role, is_super_admin, organization_id)
       VALUES ('Uma Org', 'uma-org@phase16.test', $1, 'gerente', FALSE, $2) RETURNING id`,
      [hash, idA],
    );
    const multi = await pool.query(
      `INSERT INTO public.users (name, email, password, role, is_super_admin)
       VALUES ('Duas Orgs', 'duas-orgs@phase16.test', $1, 'gerente', FALSE) RETURNING id`,
      [hash],
    );
    const admin = await pool.query(
      `INSERT INTO public.users (name, email, password, role, is_super_admin)
       VALUES ('Super', 'super@phase16.test', $1, 'admin', TRUE) RETURNING id`,
      [hash],
    );
    const target = await pool.query(
      `INSERT INTO public.users (name, email, password, role, is_super_admin, organization_id)
       VALUES ('Alvo', 'alvo@phase16.test', $1, 'gerente', FALSE, $2) RETURNING id`,
      [hash, idB],
    );
    await pool.query(
      `INSERT INTO meu_backup_db.memberships (user_id, organization_id, is_active)
       VALUES ($1, $2, TRUE), ($3, $2, TRUE), ($3, $4, TRUE), ($5, $4, TRUE)`,
      [single.rows[0].id, idA, multi.rows[0].id, idB, target.rows[0].id],
    );

    const app = express();
    app.use(express.json());
    app.set('pool', pool);
    app.use('/api/users', usersRouter(pool));
    app.use('/api/superadmin', superadminRouter(pool));
    app.use('/auth', createSocialRouter({
      pool,
      verifyIdToken: async (idToken) => {
        if (idToken !== 'token-social-sintetico') {
          const error = new Error('provider_token_invalid');
          error.status = 401;
          throw error;
        }
        return { email: 'social@phase16.test', name: 'Social', emailVerified: true, provider: 'google' };
      },
    }));
    app.get(
      '/api/cardapio/probe',
      authenticateToken,
      tenantMiddleware(),
      requireModule('cardapio'),
      (_req, res) => res.json({ ok: true }),
    );

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    const good = await request(server, {
      method: 'POST',
      path: '/api/users/login',
      body: { access: 'uma-org@phase16.test', password },
    });
    assert.equal(good.status, 200);
    assert.equal(typeof good.json.token, 'string');
    const singleClaims = jwt.verify(good.json.token, SECRET);
    assert.equal(Number(singleClaims.organization_id), idA);

    const bad = await request(server, {
      method: 'POST',
      path: '/api/users/login',
      body: { access: 'uma-org@phase16.test', password: 'senha-errada' },
    });
    assert.equal(bad.status, 401);

    const forged = jwt.sign({ id: single.rows[0].id, email: 'uma-org@phase16.test' }, 'Outra-Chave-Com-Entropia-Suficiente-99');
    const forgedRes = await request(server, { path: '/api/cardapio/probe', token: forged });
    assert.equal(forgedRes.status, 403);
    const expired = jwt.sign(
      { id: single.rows[0].id, email: 'uma-org@phase16.test', role: 'admin', organization_id: idA, is_super_admin: false },
      SECRET,
      { expiresIn: '-1s' },
    );
    const expiredRes = await request(server, { path: '/api/cardapio/probe', token: expired });
    assert.equal(expiredRes.status, 403);

    const probe = await request(server, { path: '/api/cardapio/probe', token: good.json.token });
    assert.equal(probe.status, 200);
    const crossed = await request(server, {
      path: '/api/cardapio/probe?establishment_id=8802',
      token: good.json.token,
    });
    assert.equal(crossed.status, 403);

    const multiLogin = await request(server, {
      method: 'POST',
      path: '/api/users/login',
      body: { access: 'duas-orgs@phase16.test', password },
    });
    assert.equal(multiLogin.status, 200);
    const multiClaims = jwt.verify(multiLogin.json.token, SECRET);
    assert.equal(multiClaims.organization_id, null);
    assert.equal(multiClaims.organization_ids.length, 2);
    const ambiguous = await request(server, { path: '/api/cardapio/probe', token: multiLogin.json.token });
    assert.equal(ambiguous.status, 409);
    assert.equal(ambiguous.json.error, 'context_required');
    const chosen = await request(server, {
      path: '/api/cardapio/probe',
      token: multiLogin.json.token,
      headers: { 'x-organization-id': String(idB) },
    });
    assert.equal(chosen.status, 200);
    const foreign = await request(server, {
      path: '/api/cardapio/probe',
      token: multiLogin.json.token,
      headers: { 'x-organization-id': '999999' },
    });
    assert.equal(foreign.status, 409);

    const socialSpoof = await request(server, {
      method: 'POST',
      path: '/auth/login',
      body: { email: 'uma-org@phase16.test', provider: 'google', nome: 'Atacante' },
    });
    assert.equal(socialSpoof.status, 401);
    const social = await request(server, {
      method: 'POST',
      path: '/auth/google',
      body: { idToken: 'token-social-sintetico', email: 'uma-org@phase16.test' },
    });
    assert.equal(social.status, 200);
    const socialClaims = jwt.verify(social.json.token, SECRET);
    assert.equal(socialClaims.email, 'social@phase16.test');
    assert.notEqual(socialClaims.email, 'uma-org@phase16.test');

    const staffToken = good.json.token;
    const deniedImpersonation = await request(server, {
      method: 'POST',
      path: `/api/superadmin/impersonate/${target.rows[0].id}`,
      token: staffToken,
    });
    assert.equal(deniedImpersonation.status, 403);
    const superLogin = await request(server, {
      method: 'POST',
      path: '/api/users/login',
      body: { access: 'super@phase16.test', password },
    });
    const allowedImpersonation = await request(server, {
      method: 'POST',
      path: `/api/superadmin/impersonate/${target.rows[0].id}`,
      token: superLogin.json.token,
    });
    assert.equal(allowedImpersonation.status, 200);
    assert.equal(typeof allowedImpersonation.json.data.token, 'string');
    const impersonated = jwt.verify(allowedImpersonation.json.data.token, SECRET);
    assert.equal(Number(impersonated.id), target.rows[0].id);
    assert.equal(Number(impersonated.impersonator_id), admin.rows[0].id);

    const authSource = fs.readFileSync(path.join(__dirname, '../../routes/auth.js'), 'utf8');
    assert.equal(authSource.includes('WHERE email = $1'), false);
    const mobile = fs.readFileSync(
      '/Users/preto/Documents/GitHub/agilizaiapp/lib/services/auth_service.dart',
      'utf8',
    );
    assert.equal(mobile.includes("data: {'access': emailOrCpf, 'password': password}"), true);
    assert.equal(mobile.includes("data: {'idToken': idToken}"), true);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.query(`DELETE FROM public.action_logs WHERE user_email LIKE '%@phase16.test'`).catch(() => {});
    await pool.query(`DELETE FROM meu_backup_db.organization_modules WHERE organization_id = ANY($1::int[])`, [created]);
    await pool.query(`DELETE FROM meu_backup_db.subscriptions WHERE organization_id = ANY($1::int[])`, [created]);
    await pool.query(`DELETE FROM meu_backup_db.memberships WHERE organization_id = ANY($1::int[])`, [created]);
    await pool.query(`DELETE FROM meu_backup_db.establishments WHERE slug LIKE 'phase16-gate-%'`);
    await pool.query(`DELETE FROM public.users WHERE email LIKE '%@phase16.test'`);
    await pool.query(`DELETE FROM meu_backup_db.organizations WHERE slug LIKE 'phase16-gate-%'`);
    await pool.end();
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
    if (previousMode === undefined) delete process.env.SAAS_MODE;
    else process.env.SAAS_MODE = previousMode;
  }
});

function openSocket(url, auth) {
  const ws = new WebSocket(`${url.replace('http', 'ws')}/socket.io/?EIO=4&transport=websocket`);
  const waiters = [];
  let opened = null;
  const ready = new Promise((resolve, reject) => {
    opened = { resolve, reject };
  });
  ws.addEventListener('message', (event) => {
    const data = String(event.data);
    if (data.startsWith('0')) {
      ws.send(auth ? `40${JSON.stringify(auth)}` : '40');
      return;
    }
    if (data === '2') {
      ws.send('3');
      return;
    }
    if (data.startsWith('40')) {
      opened.resolve();
      return;
    }
    if (data.startsWith('42')) {
      const packet = JSON.parse(data.slice(2));
      const waiter = waiters.find((item) => item.event === packet[0]);
      if (waiter) {
        clearTimeout(waiter.timer);
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(packet[1]);
      }
    }
  });
  ws.addEventListener('error', (error) => opened.reject(error));
  return {
    ready,
    emit(event) {
      ws.send(`42${JSON.stringify([event])}`);
    },
    wait(event, ms = 700) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          const index = waiters.findIndex((item) => item.timer === timer);
          if (index >= 0) waiters.splice(index, 1);
          resolve(null);
        }, ms);
        waiters.push({ event, timer, resolve });
      });
    },
    close() {
      ws.close();
    },
  };
}

test('quatro combinações da inbox em processos locais', async (t) => {
  if (!TEST_URL) {
    t.skip('SAAS_TEST_DATABASE_URL ausente');
    return;
  }
  assertIsolatedDatabase(TEST_URL, { DATABASE_URL: TEST_URL });
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = SECRET;
  const pool = new Pool({ connectionString: TEST_URL, max: 2 });
  const servers = [];
  const clients = [];
  try {
    const identity = await pool.query('SELECT current_database() AS db');
    assert.equal(identity.rows[0].db, 'agilizai_saas_test');
    await pool.query(`DELETE FROM meu_backup_db.memberships WHERE organization_id IN (
      SELECT id FROM meu_backup_db.organizations WHERE slug LIKE 'phase16-inbox-%')`);
    await pool.query(`DELETE FROM meu_backup_db.establishments WHERE slug LIKE 'phase16-inbox-%'`);
    await pool.query(`DELETE FROM public.users WHERE email LIKE 'inbox-%@phase16.test'`);
    await pool.query(`DELETE FROM meu_backup_db.organizations WHERE slug LIKE 'phase16-inbox-%'`);
    await pool.query(`
      ALTER TABLE public.users ADD COLUMN IF NOT EXISTS name text;
      ALTER TABLE public.users ADD COLUMN IF NOT EXISTS role text;
      ALTER TABLE public.users ADD COLUMN IF NOT EXISTS organization_id integer;
    `);
    const oldSource = execSync('git show 08db497299b9ba373acf855d319dfa18cb72d3e2:server.js', { encoding: 'utf8' });
    const oldInbound = execSync(
      'git show 08db497299b9ba373acf855d319dfa18cb72d3e2:services/conversationEngine/processInboundTurn.js',
      { encoding: 'utf8' },
    );
    const joinLine = oldSource.split('\n').map((line) => line.trim()).find((line) => line === "socket.join('whatsapp_inbox');");
    const emitStart = oldInbound.indexOf('function emitInbox');
    const emitEnd = oldInbound.indexOf('async function activateHumanTakeover');
    assert.ok(joinLine);
    assert.ok(emitStart > 0 && emitEnd > emitStart);
    const emitOld = new Function(`${oldInbound.slice(emitStart, emitEnd)}; return emitInbox;`)();

    function listen(onConnection) {
      const server = http.createServer();
      const socketServer = new Server(server, { cors: { origin: false } });
      socketServer.on('connection', onConnection);
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          servers.push(server);
          resolve({ server, socketServer, url: `http://127.0.0.1:${server.address().port}` });
        });
      });
    }

    const oldBackend = await listen((socket) => {
      socket.on('join_whatsapp_inbox', () => {
        new Function('socket', joinLine)(socket);
      });
    });
    const oldClient = openSocket(oldBackend.url);
    const newAgainstOld = openSocket(oldBackend.url, {
      token: jwt.sign({ id: 1, email: 'novo@phase16.test' }, SECRET, { expiresIn: '5m' }),
    });
    clients.push(oldClient, newAgainstOld);
    await oldClient.ready;
    await newAgainstOld.ready;
    oldClient.emit('join_whatsapp_inbox');
    newAgainstOld.emit('join_whatsapp_inbox');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const oldEvent = oldClient.wait('whatsapp_inbox_update');
    const newOnOldEvent = newAgainstOld.wait('whatsapp_inbox_update');
    emitOld({ get: () => oldBackend.socketServer }, { type: 'refresh', wa_id: '5500000000001' });
    const oldPayload = await oldEvent;
    const newOnOldPayload = await newOnOldEvent;
    assert.equal(oldPayload && oldPayload.wa_id !== undefined, true);
    assert.equal(newOnOldPayload && newOnOldPayload.wa_id !== undefined, true);

    const houseA = await pool.query(
      `INSERT INTO meu_backup_db.organizations (slug, name, commercial_mode)
       VALUES ('phase16-inbox-a', 'Inbox A', 'managed') RETURNING id`,
    );
    const houseB = await pool.query(
      `INSERT INTO meu_backup_db.organizations (slug, name, commercial_mode)
       VALUES ('phase16-inbox-b', 'Inbox B', 'managed') RETURNING id`,
    );
    await pool.query(
      `INSERT INTO meu_backup_db.establishments (organization_id, slug, name, legacy_place_id)
       VALUES ($1, 'phase16-inbox-house-a', 'A', 8811), ($2, 'phase16-inbox-house-b', 'B', 8812)`,
      [houseA.rows[0].id, houseB.rows[0].id],
    );
    const userA = await pool.query(
      `INSERT INTO public.users (name, email, role, organization_id)
       VALUES ('Inbox A', 'inbox-a@phase16.test', 'gerente', $1) RETURNING id`,
      [houseA.rows[0].id],
    );
    const userB = await pool.query(
      `INSERT INTO public.users (name, email, role, organization_id)
       VALUES ('Inbox B', 'inbox-b@phase16.test', 'gerente', $1) RETURNING id`,
      [houseB.rows[0].id],
    );
    await pool.query(
      `INSERT INTO meu_backup_db.memberships (user_id, organization_id, is_active)
       VALUES ($1, $2, TRUE), ($3, $4, TRUE)`,
      [userA.rows[0].id, houseA.rows[0].id, userB.rows[0].id, houseB.rows[0].id],
    );
    const tokenA = jwt.sign(
      { id: userA.rows[0].id, email: 'inbox-a@phase16.test', role: 'gerente', organization_id: houseA.rows[0].id },
      SECRET,
      { expiresIn: '5m' },
    );
    const tokenB = jwt.sign(
      { id: userB.rows[0].id, email: 'inbox-b@phase16.test', role: 'gerente', organization_id: houseB.rows[0].id },
      SECRET,
      { expiresIn: '5m' },
    );

    const fresh = await listen(async (socket) => {
      socket.on('join_whatsapp_inbox', async () => {
        const { verifySocketUser } = require('../../security/inboxRealtime');
        const user = verifySocketUser(socket);
        if (!user) return;
        socket.data.user = user;
        await joinInboxRooms(socket, pool);
      });
    });
    const anonymous = openSocket(fresh.url);
    const authedA = openSocket(fresh.url, { token: tokenA });
    const authedB = openSocket(fresh.url, { token: tokenB });
    clients.push(anonymous, authedA, authedB);
    await anonymous.ready;
    await authedA.ready;
    await authedB.ready;
    anonymous.emit('join_whatsapp_inbox');
    authedA.emit('join_whatsapp_inbox');
    authedB.emit('join_whatsapp_inbox');
    await new Promise((resolve) => setTimeout(resolve, 250));
    const anonWait = anonymous.wait('whatsapp_inbox_update', 400);
    const otherWait = authedB.wait('whatsapp_inbox_update', 400);
    const ownWait = authedA.wait('whatsapp_inbox_update', 400);
    emitInboxUpdate(fresh.socketServer, { type: 'refresh', establishmentId: 8811, wa_id: '5500000008811' });
    assert.equal(await anonWait, null);
    assert.equal(await otherWait, null);
    const own = await ownWait;
    assert.equal(own && own.type, 'refresh');
    assert.equal(JSON.stringify(own).includes('5500000008811'), false);

    authedA.close();
    const reconnected = openSocket(fresh.url, { token: tokenA });
    clients.push(reconnected);
    await reconnected.ready;
    reconnected.emit('join_whatsapp_inbox');
    await new Promise((resolve) => setTimeout(resolve, 250));
    const again = reconnected.wait('whatsapp_inbox_update', 400);
    emitInboxUpdate(fresh.socketServer, { type: 'refresh', establishmentId: 8811 });
    assert.equal((await again)?.type, 'refresh');

    const expiredToken = jwt.sign(
      { id: userA.rows[0].id, email: 'inbox-a@phase16.test', organization_id: houseA.rows[0].id },
      SECRET,
      { expiresIn: '-1s' },
    );
    const expiredClient = openSocket(fresh.url, { token: expiredToken });
    clients.push(expiredClient);
    await expiredClient.ready;
    expiredClient.emit('join_whatsapp_inbox');
    await new Promise((resolve) => setTimeout(resolve, 150));
    const expiredWait = expiredClient.wait('whatsapp_inbox_update', 300);
    emitInboxUpdate(fresh.socketServer, { type: 'refresh', establishmentId: 8811 });
    assert.equal(await expiredWait, null);

    await pool.query(
      `UPDATE meu_backup_db.memberships SET is_active = FALSE WHERE user_id = $1`,
      [userA.rows[0].id],
    );
    invalidateScopeCaches();
    const revoked = openSocket(fresh.url, { token: tokenA });
    clients.push(revoked);
    await revoked.ready;
    revoked.emit('join_whatsapp_inbox');
    await new Promise((resolve) => setTimeout(resolve, 250));
    const revokedWait = revoked.wait('whatsapp_inbox_update', 300);
    emitInboxUpdate(fresh.socketServer, { type: 'refresh', establishmentId: 8811 });
    assert.equal(await revokedWait, null);

    await pool.query(`DELETE FROM meu_backup_db.memberships WHERE organization_id = ANY($1::int[])`, [[houseA.rows[0].id, houseB.rows[0].id]]);
    await pool.query(`DELETE FROM meu_backup_db.establishments WHERE slug LIKE 'phase16-inbox-%'`);
    await pool.query(`DELETE FROM public.users WHERE email LIKE 'inbox-%@phase16.test'`);
    await pool.query(`DELETE FROM meu_backup_db.organizations WHERE slug LIKE 'phase16-inbox-%'`);
  } finally {
    for (const client of clients) client.close();
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
    await pool.end();
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  }
});
