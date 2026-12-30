'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { Pool } = require('pg');
const { assertIsolatedDatabase } = require('../../scripts/saas/assert_isolated_database');
const {
  TEST_URL,
  SECRET,
  stubFirebaseStorage,
  request,
  tokenFor,
  prepareMediaSchema,
  seedMediaTenants,
} = require('../helpers/establishmentMediaPgHarness');

stubFirebaseStorage();

async function moveUepToPublicOnly(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
    DROP TABLE IF EXISTS public.user_establishment_permissions;
    CREATE TABLE public.user_establishment_permissions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      establishment_id INTEGER NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      can_view_cardapio BOOLEAN DEFAULT TRUE,
      can_create_cardapio BOOLEAN DEFAULT FALSE,
      can_edit_cardapio BOOLEAN DEFAULT FALSE,
      can_access_gallery BOOLEAN DEFAULT TRUE,
      can_view_os BOOLEAN DEFAULT FALSE,
      can_create_os BOOLEAN DEFAULT FALSE,
      can_edit_os BOOLEAN DEFAULT FALSE
    );
    INSERT INTO public.user_establishment_permissions
      (user_id, establishment_id, is_active, can_view_cardapio, can_create_cardapio, can_edit_cardapio, can_access_gallery, can_view_os, can_create_os, can_edit_os)
    SELECT user_id, establishment_id, is_active, can_view_cardapio, can_create_cardapio, can_edit_cardapio, COALESCE(can_access_gallery, TRUE), can_view_os, can_create_os, can_edit_os
      FROM meu_backup_db.user_establishment_permissions;
    DROP TABLE meu_backup_db.user_establishment_permissions;
    `);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  const located = await pool.query(`
    SELECT to_regclass('meu_backup_db.user_establishment_permissions') AS media_schema,
           to_regclass('public.user_establishment_permissions') AS public_schema
  `);
  assert.equal(located.rows[0].media_schema, null);
  assert.equal(located.rows[0].public_schema, 'user_establishment_permissions');
}

test('galeria do colaborador funciona com UEP apenas em public', async (t) => {
  assertIsolatedDatabase(TEST_URL, { MEDIA_TEST_DATABASE_URL: TEST_URL });
  const parsed = new URL(TEST_URL);
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.equal(parsed.port, '55432');
  assert.equal(parsed.pathname, '/media_gallery_test');

  process.env.JWT_SECRET = SECRET;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'true';
  process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = '100,101,202';
  process.env.SAAS_MODE = 'off';

  const pool = new Pool({
    connectionString: TEST_URL,
    max: 4,
    options: '-c search_path=meu_backup_db,public',
  });

  let server;
  try {
    const identity = await pool.query('SELECT current_database() AS db, current_user AS db_user');
    assert.equal(identity.rows[0].db, 'media_gallery_test');
    assert.equal(identity.rows[0].db_user, 'media_test');

    await prepareMediaSchema(pool);
    await seedMediaTenants(pool);
    await moveUepToPublicOnly(pool);

    const app = express();
    app.set('pool', pool);
    app.use(express.json());
    app.use('/api/media', require('../../routes/establishmentMedia')(pool));
    server = await new Promise((resolve) => {
      const httpServer = app.listen(0, '127.0.0.1', () => resolve(httpServer));
    });

    const tokenReader = tokenFor({ id: 9, email: 'reader-sitio@example.test', role: 'staff', organization_id: 1 });
    const tokenEditor = tokenFor({ id: 10, email: 'editor-sitio@example.test', role: 'staff', organization_id: 1 });
    const tokenAdminB = tokenFor({ id: 8, email: 'admin-b@example.test', role: 'gerente', organization_id: 2 });
    const tokenSuper = tokenFor({ id: 1, email: 'super@example.test', role: 'admin', is_super_admin: true });

    const listedReader = await request(server, { path: '/api/media/establishments?module=cardapio', token: tokenReader });
    assert.equal(listedReader.status, 200);
    assert.deepEqual(JSON.parse(listedReader.body).establishments.map((house) => house.id), [100]);

    const readerAssets = await request(server, {
      path: '/api/media/establishments/100/assets?module=cardapio',
      token: tokenReader,
    });
    assert.equal(readerAssets.status, 200);

    const editorAssets = await request(server, {
      path: '/api/media/establishments/100/assets?module=cardapio',
      token: tokenEditor,
    });
    assert.equal(editorAssets.status, 200);

    const cross = await request(server, {
      path: '/api/media/establishments/100/assets?module=cardapio',
      token: tokenAdminB,
    });
    assert.equal(cross.status, 404);

    const listedSuper = await request(server, { path: '/api/media/establishments?module=cardapio', token: tokenSuper });
    assert.equal(listedSuper.status, 200);
    assert.deepEqual(JSON.parse(listedSuper.body).establishments.map((house) => house.id).sort(), [100, 101, 202]);
  } catch (err) {
    if (err && (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND')) {
      if (process.env.CI === 'true' || process.env.MEDIA_REQUIRE_PG === 'true') {
        throw err;
      }
      t.skip('Postgres descartavel 55432 indisponivel');
      return;
    }
    throw err;
  } finally {
    if (server) server.close();
    try {
      await pool.query(`
        DROP TABLE IF EXISTS public.user_establishment_permissions;
        CREATE TABLE IF NOT EXISTS meu_backup_db.user_establishment_permissions (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL,
          establishment_id INTEGER NOT NULL,
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          can_view_cardapio BOOLEAN DEFAULT TRUE,
          can_create_cardapio BOOLEAN DEFAULT FALSE,
          can_edit_cardapio BOOLEAN DEFAULT FALSE,
          can_access_gallery BOOLEAN DEFAULT TRUE,
          can_view_os BOOLEAN DEFAULT FALSE,
          can_create_os BOOLEAN DEFAULT FALSE,
          can_edit_os BOOLEAN DEFAULT FALSE
        )
      `);
    } catch (_) {
      /* banco descartável pode já ter sido encerrado após falha de conexão */
    }
    await pool.end();
  }
});
