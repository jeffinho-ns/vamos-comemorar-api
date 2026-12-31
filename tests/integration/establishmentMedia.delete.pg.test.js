'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { Pool } = require('pg');
const { assertIsolatedDatabase } = require('../../scripts/saas/assert_isolated_database');
const {
  TEST_URL,
  SECRET,
  PNG_1X1,
  stubFirebaseStorage,
  multipart,
  request,
  tokenFor,
  prepareMediaSchema,
  seedMediaTenants,
} = require('../helpers/establishmentMediaPgHarness');

stubFirebaseStorage();

test('exclusão lógica da galeria isola a casa e recusa imagem em uso', async () => {
  assertIsolatedDatabase(TEST_URL, { MEDIA_TEST_DATABASE_URL: TEST_URL });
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
    await prepareMediaSchema(pool);
    await seedMediaTenants(pool);
    const app = express();
    app.set('pool', pool);
    app.use('/api/media', require('../../routes/establishmentMedia')(pool));
    server = await new Promise((resolve) => {
      const httpServer = app.listen(0, '127.0.0.1', () => resolve(httpServer));
    });

    const tokenAdminA = tokenFor({ id: 7, email: 'admin-a@example.test', role: 'gerente', organization_id: 1 });
    const tokenAdminB = tokenFor({ id: 8, email: 'admin-b@example.test', role: 'gerente', organization_id: 2 });
    const tokenReader = tokenFor({ id: 9, email: 'reader-sitio@example.test', role: 'staff', organization_id: 1 });

    const upload = multipart({}, { name: 'casa.png', type: 'image/png', buffer: PNG_1X1 });
    const created = await request(server, {
      method: 'POST',
      path: '/api/media/establishments/100/assets?module=cardapio',
      token: tokenAdminA,
      headers: upload.headers,
      body: upload.body,
    });
    assert.equal(created.status, 201);
    const asset = JSON.parse(created.body).asset;
    assert.ok(asset.id);
    assert.match(asset.storage_path, /^media\/establishments\/100\//);

    const readerDelete = await request(server, {
      method: 'DELETE',
      path: `/api/media/establishments/100/assets/${asset.id}?module=cardapio`,
      token: tokenReader,
    });
    assert.equal(readerDelete.status, 403);

    const crossDelete = await request(server, {
      method: 'DELETE',
      path: `/api/media/establishments/100/assets/${asset.id}?module=cardapio`,
      token: tokenAdminB,
    });
    assert.equal(crossDelete.status, 404);

    await pool.query(
      `INSERT INTO menu_items (barid, imageurl, organization_id) VALUES (15, $1, 1)`,
      [asset.storage_path]
    );
    const used = await request(server, {
      method: 'DELETE',
      path: `/api/media/establishments/100/assets/${asset.id}?module=cardapio`,
      token: tokenAdminA,
    });
    assert.equal(used.status, 409);

    await pool.query(`UPDATE menu_items SET imageurl = NULL WHERE imageurl = $1`, [asset.storage_path]);
    const deleted = await request(server, {
      method: 'DELETE',
      path: `/api/media/establishments/100/assets/${asset.id}?module=cardapio`,
      token: tokenAdminA,
    });
    assert.equal(deleted.status, 200);

    const listed = await request(server, {
      path: '/api/media/establishments/100/assets?module=cardapio',
      token: tokenAdminA,
    });
    assert.equal(listed.status, 200);
    assert.equal(JSON.parse(listed.body).assets.some((row) => Number(row.id) === Number(asset.id)), false);

    const row = await pool.query('SELECT deleted_at FROM media_assets WHERE id = $1', [asset.id]);
    assert.ok(row.rows[0].deleted_at);
  } finally {
    if (server) server.close();
    await pool.end();
  }
});
