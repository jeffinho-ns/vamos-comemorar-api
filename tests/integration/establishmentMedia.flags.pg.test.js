'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { Pool } = require('pg');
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

async function withMediaServer(t, fn) {
  process.env.JWT_SECRET = SECRET;
  process.env.SAAS_MODE = 'off';
  const pool = new Pool({
    connectionString: TEST_URL,
    max: 4,
    options: '-c search_path=meu_backup_db,public',
  });
  let server;
  try {
    await pool.query('SELECT 1');
    await prepareMediaSchema(pool);
    await seedMediaTenants(pool);
    const app = express();
    app.set('pool', pool);
    app.use(express.json());
    app.use('/api/media', require('../../routes/establishmentMedia')(pool));
    server = await new Promise((resolve) => {
      const httpServer = app.listen(0, '127.0.0.1', () => resolve(httpServer));
    });
    await fn({ pool, server });
  } catch (err) {
    if (err && (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND')) {
      t.skip('Postgres descartavel 55432 indisponivel');
      return;
    }
    throw err;
  } finally {
    if (server) server.close();
    await pool.end();
  }
}

test('G: flag ligada e allowlist vazia nao lista nem abre casa', async (t) => {
  const previousFlag = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  const previousAllow = process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'true';
  delete process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
  try {
    await withMediaServer(t, async ({ server }) => {
      const token = tokenFor({ id: 7, email: 'admin-a@example.test', role: 'gerente', organization_id: 1 });
      const listed = await request(server, { path: '/api/media/establishments?module=cardapio', token });
      assert.equal(listed.status, 200);
      assert.deepEqual(JSON.parse(listed.body).establishments, []);
      const assets = await request(server, { path: '/api/media/establishments/100/assets?module=cardapio', token });
      assert.equal(assets.status, 404);
    });
  } finally {
    process.env.ESTABLISHMENT_MEDIA_ENABLED = previousFlag;
    if (previousAllow === undefined) delete process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
    else process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = previousAllow;
  }
});

test('G: allowlist restringe ID canonico e recusa alias/manual de outra casa', async (t) => {
  const previousFlag = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  const previousAllow = process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'true';
  process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = '100';
  try {
    await withMediaServer(t, async ({ server }) => {
      const tokenAdminA = tokenFor({ id: 7, email: 'admin-a@example.test', role: 'gerente', organization_id: 1 });
      const tokenAdminB = tokenFor({ id: 8, email: 'admin-b@example.test', role: 'gerente', organization_id: 2 });
      const tokenSuper = tokenFor({ id: 1, email: 'super@example.test', role: 'admin', is_super_admin: true });
      const listed = await request(server, { path: '/api/media/establishments?module=cardapio', token: tokenAdminA });
      assert.equal(listed.status, 200);
      assert.deepEqual(JSON.parse(listed.body).establishments.map((house) => house.id), [100]);
      const otherHouse = await request(server, { path: '/api/media/establishments/101/assets?module=cardapio', token: tokenAdminA });
      assert.equal(otherHouse.status, 404);
      const barAlias = await request(server, { path: '/api/media/establishments/15/assets?module=cardapio', token: tokenAdminA });
      assert.equal(barAlias.status, 404);
      const placeAlias = await request(server, { path: '/api/media/establishments/10/assets?module=cardapio', token: tokenAdminA });
      assert.equal(placeAlias.status, 404);
      const cross = await request(server, { path: '/api/media/establishments/100/assets?module=cardapio', token: tokenAdminB });
      assert.equal(cross.status, 404);
      const superOther = await request(server, { path: '/api/media/establishments/202/assets?module=cardapio', token: tokenSuper });
      assert.equal(superOther.status, 404);
    });
  } finally {
    process.env.ESTABLISHMENT_MEDIA_ENABLED = previousFlag;
    if (previousAllow === undefined) delete process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
    else process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = previousAllow;
  }
});

test('D/H: leitura nao envia e upload invalido ou storage falho nao confirma cadastro', async (t) => {
  const previousFlag = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  const previousAllow = process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'true';
  process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = '100,101,202';
  try {
    await withMediaServer(t, async ({ pool, server }) => {
      const tokenReader = tokenFor({ id: 9, email: 'reader-sitio@example.test', role: 'staff', organization_id: 1 });
      const tokenEditor = tokenFor({ id: 10, email: 'editor-sitio@example.test', role: 'staff', organization_id: 1 });
      const readerList = await request(server, { path: '/api/media/establishments/100/assets?module=cardapio', token: tokenReader });
      assert.equal(readerList.status, 200);
      const readerUpload = multipart({}, { name: 'a.png', type: 'image/png', buffer: PNG_1X1 });
      const denied = await request(server, {
        method: 'POST',
        path: '/api/media/establishments/100/assets?module=cardapio',
        token: tokenReader,
        headers: readerUpload.headers,
        body: readerUpload.body,
      });
      assert.equal(denied.status, 403);

      const invalid = multipart({}, { name: 'a.txt', type: 'text/plain', buffer: Buffer.from('not-an-image') });
      const invalidRes = await request(server, {
        method: 'POST',
        path: '/api/media/establishments/100/assets?module=cardapio',
        token: tokenEditor,
        headers: invalid.headers,
        body: invalid.body,
      });
      assert.equal(invalidRes.status, 400);

      const storage = require('../../services/firebaseStorageAdminService');
      const original = storage.uploadBuffer;
      storage.uploadBuffer = async () => {
        throw new Error('storage unavailable');
      };
      try {
        const before = await pool.query('SELECT count(*)::int AS n FROM media_assets WHERE establishment_id = 100');
        const okFile = multipart({}, { name: 'a.png', type: 'image/png', buffer: PNG_1X1 });
        const failed = await request(server, {
          method: 'POST',
          path: '/api/media/establishments/100/assets?module=cardapio',
          token: tokenEditor,
          headers: okFile.headers,
          body: okFile.body,
        });
        assert.equal(failed.status, 503);
        const after = await pool.query('SELECT count(*)::int AS n FROM media_assets WHERE establishment_id = 100');
        assert.equal(after.rows[0].n, before.rows[0].n);
      } finally {
        storage.uploadBuffer = original;
      }
    });
  } finally {
    process.env.ESTABLISHMENT_MEDIA_ENABLED = previousFlag;
    if (previousAllow === undefined) delete process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
    else process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = previousAllow;
  }
});
