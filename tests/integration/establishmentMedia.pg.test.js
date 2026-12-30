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

test('isolamento multi-tenant de midia no Postgres descartavel', async (t) => {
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

    const app = express();
    app.set('pool', pool);
    app.use(express.json());
    app.use('/api/media', require('../../routes/establishmentMedia')(pool));
    app.use('/api/cardapio', require('../../routes/cardapio')(pool));
    app.use('/api/images', require('../../routes/images')(pool));
    app.use('/api/events', require('../../routes/events')(pool));
    app.use('/api/convidados', require('../../routes/convidados')(pool));
    app.use('/api/checkin', require('../../routes/checkin')(pool));
    app.use('/api/executive-events', require('../../routes/executiveEvents')(pool));
    app.use('/api/me', require('../../tenancy/meEntitlementsRouter')(pool));
    app.use('/api/places', require('../../routes/places')(pool, require('multer')({ dest: require('os').tmpdir() })));
    app.use('/api/bars', require('../../routes/bars')(pool));
    server = await new Promise((resolve) => {
      const httpServer = app.listen(0, '127.0.0.1', () => resolve(httpServer));
    });

    const tokenSuper = tokenFor({ id: 1, email: 'super@example.test', role: 'admin', is_super_admin: true });
    const tokenAdminA = tokenFor({ id: 7, email: 'admin-a@example.test', role: 'gerente', organization_id: 1 });
    const tokenAdminB = tokenFor({ id: 8, email: 'admin-b@example.test', role: 'gerente', organization_id: 2 });
    const tokenReader = tokenFor({ id: 9, email: 'reader-sitio@example.test', role: 'staff', organization_id: 1 });
    const tokenEditor = tokenFor({ id: 10, email: 'editor-sitio@example.test', role: 'staff', organization_id: 1 });
    const tokenMulti = tokenFor({ id: 11, email: 'multi-a@example.test', role: 'staff', organization_id: 1 });
    const tokenDual = tokenFor({ id: 12, email: 'dual-org@example.test', role: 'staff' });

    const listedAdminA = await request(server, { path: '/api/media/establishments?module=cardapio', token: tokenAdminA });
    assert.equal(listedAdminA.status, 200);
    assert.deepEqual(JSON.parse(listedAdminA.body).establishments.map((h) => h.id).sort(), [100, 101]);

    const listedReader = await request(server, { path: '/api/media/establishments?module=cardapio', token: tokenReader });
    assert.equal(listedReader.status, 200);
    assert.deepEqual(JSON.parse(listedReader.body).establishments.map((h) => h.id), [100]);

    const listedMulti = await request(server, { path: '/api/media/establishments?module=cardapio', token: tokenMulti });
    assert.equal(listedMulti.status, 200);
    assert.deepEqual(JSON.parse(listedMulti.body).establishments.map((h) => h.id).sort(), [100, 101]);

    const listedSuper = await request(server, { path: '/api/media/establishments?module=cardapio', token: tokenSuper });
    assert.equal(listedSuper.status, 200);
    assert.deepEqual(JSON.parse(listedSuper.body).establishments.map((h) => h.id).sort(), [100, 101, 202]);

    const cross = await request(server, { path: '/api/media/establishments/100/assets', token: tokenAdminB });
    assert.equal(cross.status, 404);

    const manipulated = await request(server, { path: '/api/media/establishments/202/assets', token: tokenEditor });
    assert.equal(manipulated.status, 404);

    const byBar = await request(server, { path: '/api/media/cardapio-bars/15/establishment', token: tokenEditor });
    assert.equal(byBar.status, 200);
    assert.equal(JSON.parse(byBar.body).establishmentId, 100);

    const byPlace = await request(server, { path: '/api/media/event-places/10/establishment?module=eventos', token: tokenEditor });
    assert.equal(byPlace.status, 200);
    assert.equal(JSON.parse(byPlace.body).establishmentId, 100);

    const page = await request(server, { path: '/api/media/establishments/100/assets?page=1&limit=1', token: tokenAdminA });
    assert.equal(page.status, 200);
    const pageBody = JSON.parse(page.body);
    assert.equal(pageBody.assets.length, 1);
    assert.equal(pageBody.hasMore, true);

    const missing = await request(server, { path: '/api/media/establishments/100/assets' });
    assert.equal(missing.status, 403);

    const dual = await request(server, { path: '/api/media/establishments', token: tokenDual });
    assert.equal(dual.status, 409);

    const dualOk = await request(server, {
      path: '/api/media/establishments',
      token: tokenDual,
      headers: { 'x-organization-id': '1' },
    });
    assert.equal(dualOk.status, 200);
    assert.deepEqual(JSON.parse(dualOk.body).establishments.map((h) => h.id), [100]);

    const dualEntitlements = await request(server, { path: '/api/me/entitlements', token: tokenDual });
    assert.equal(dualEntitlements.status, 200);
    const dualEntitlementsBody = JSON.parse(dualEntitlements.body).data;
    assert.equal(dualEntitlementsBody.contextRequired, true);
    assert.equal(dualEntitlementsBody.organizationId, null);
    assert.deepEqual((dualEntitlementsBody.organizationIds || []).slice().sort(), [1, 2]);

    const dualEntitlementsOrg1 = await request(server, {
      path: '/api/me/entitlements',
      token: tokenDual,
      headers: { 'x-organization-id': '1' },
    });
    assert.equal(dualEntitlementsOrg1.status, 200);
    assert.equal(JSON.parse(dualEntitlementsOrg1.body).data.organizationId, 1);

    const dualEntitlementsForeign = await request(server, {
      path: '/api/me/entitlements',
      token: tokenDual,
      headers: { 'x-organization-id': '99' },
    });
    assert.equal(JSON.parse(dualEntitlementsForeign.body).data.contextRequired, true);
    assert.equal(JSON.parse(dualEntitlementsForeign.body).data.organizationId, null);

    const execFolder = multipart({ folder: 'executive-events/logo', entityId: '15' }, { name: 'a.png', type: 'image/png', buffer: PNG_1X1 });
    const execUpload = await request(server, {
      method: 'POST',
      path: '/api/images/upload',
      token: tokenEditor,
      headers: execFolder.headers,
      body: execFolder.body,
    });
    assert.equal(execUpload.status, 200);

    const galleryAnon = await request(server, { path: '/api/cardapio/gallery/images?limit=20' });
    assert.equal(galleryAnon.status, 403);

    const galleryEditor = await request(server, { path: '/api/cardapio/gallery/images?limit=50', token: tokenEditor });
    assert.equal(galleryEditor.status, 200);
    const galleryEditorBody = JSON.parse(galleryEditor.body);
    const editorFiles = (galleryEditorBody.images || galleryEditorBody.data || []).map((img) => img.filename);
    assert.equal(editorFiles.some((name) => String(name).includes('b.webp') || String(name).includes('b-item')), false);
    assert.equal(editorFiles.some((name) => String(name).includes('a2')), false);
    assert.equal(editorFiles.some((name) => String(name).includes('sitio')), true);
    const itemsEditorHouse = await request(server, { path: '/api/cardapio/items?barId=16', token: tokenEditor });
    assert.equal(itemsEditorHouse.status, 404);
    const itemsAdminAHouse = await request(server, { path: '/api/cardapio/items?barId=16', token: tokenAdminA });
    assert.equal(itemsAdminAHouse.status, 200);
    const barsEditor = await request(server, { path: '/api/cardapio/bars', token: tokenEditor });
    assert.equal(barsEditor.status, 200);
    assert.deepEqual(JSON.parse(barsEditor.body).map((bar) => Number(bar.id)).sort(), [15]);
    const barsAdminA = await request(server, { path: '/api/cardapio/bars', token: tokenAdminA });
    assert.equal(barsAdminA.status, 200);
    assert.deepEqual(JSON.parse(barsAdminA.body).map((bar) => Number(bar.id)).sort(), [15, 16]);
    const barsMulti = await request(server, { path: '/api/cardapio/bars', token: tokenMulti });
    assert.equal(barsMulti.status, 200);
    assert.deepEqual(JSON.parse(barsMulti.body).map((bar) => Number(bar.id)).sort(), [15, 16]);
    const placesEditor = await request(server, { path: '/api/places', token: tokenEditor });
    assert.equal(placesEditor.status, 200);
    assert.deepEqual((JSON.parse(placesEditor.body).data || []).map((place) => Number(place.id)).sort(), [10]);

    const imagesReader = await request(server, { path: '/api/images/list', token: tokenReader });
    assert.equal(imagesReader.status, 200);
    const readerImages = JSON.parse(imagesReader.body).images || [];
    assert.equal(readerImages.every((img) => Number(img.bar_id) === 15 || Number(img.organization_id) === 1), true);
    assert.equal(readerImages.some((img) => Number(img.bar_id) === 20), false);
    assert.equal(readerImages.some((img) => Number(img.bar_id) === 16), false);
    await pool.query(
      `INSERT INTO cardapio_images (filename, original_name, file_size, mime_type, url, organization_id, bar_id, entity_id)
       VALUES ('cardapio/leak-entity.webp', 'leak-entity.webp', 10, 'image/webp', '/public/images/cardapio/leak-entity.webp', 2, NULL, 15)`
    );
    const imagesEditorAfterLeak = await request(server, { path: '/api/images/list', token: tokenEditor });
    assert.equal(imagesEditorAfterLeak.status, 200);
    const editorImages = JSON.parse(imagesEditorAfterLeak.body).images || [];
    assert.equal(editorImages.some((img) => String(img.filename).includes('leak-entity')), false);
    await pool.query(
      `INSERT INTO cardapio_images (filename, original_name, file_size, mime_type, url, organization_id, bar_id, entity_id)
       VALUES ('cardapio/unmapped-entity.webp', 'unmapped-entity.webp', 10, 'image/webp', '/public/images/cardapio/unmapped-entity.webp', NULL, NULL, 15)`
    );
    const imagesEditorUnmapped = await request(server, { path: '/api/images/list', token: tokenEditor });
    assert.equal(imagesEditorUnmapped.status, 200);
    const editorUnmapped = JSON.parse(imagesEditorUnmapped.body).images || [];
    assert.equal(editorUnmapped.some((img) => String(img.filename).includes('unmapped-entity')), false);
    const galleryEditorAfterLeak = await request(server, { path: '/api/cardapio/gallery/images?limit=50', token: tokenEditor });
    assert.equal(galleryEditorAfterLeak.status, 200);
    const galleryLeakFiles = (JSON.parse(galleryEditorAfterLeak.body).images || JSON.parse(galleryEditorAfterLeak.body).data || [])
      .map((img) => img.filename);
    assert.equal(galleryLeakFiles.some((name) => String(name).includes('leak-entity')), false);
    assert.equal(galleryLeakFiles.some((name) => String(name).includes('unmapped-entity')), false);
    assert.equal(galleryLeakFiles.some((name) => String(name).includes('a2')), false);

    const replaceReader = await request(server, {
      method: 'POST',
      path: '/api/cardapio/gallery/replace',
      token: tokenReader,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'cardapio/sitio-item.webp', to: 'cardapio/other.webp' }),
    });
    assert.equal(replaceReader.status, 403);
    const replacePrivate = await request(server, {
      method: 'POST',
      path: '/api/cardapio/gallery/replace',
      token: tokenEditor,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'cardapio/sitio-item.webp', to: 'users/profile/secret.webp' }),
    });
    assert.equal(replacePrivate.status, 400);
    const createBarEditor = await request(server, {
      method: 'POST',
      path: '/api/cardapio/bars',
      token: tokenEditor,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bar Fantasma', slug: 'bar-fantasma' }),
    });
    assert.equal(createBarEditor.status, 403);
    const createLegacyBarAnon = await request(server, {
      method: 'POST',
      path: '/api/bars',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bar Aberto', slug: 'bar-aberto' }),
    });
    assert.equal(createLegacyBarAnon.status, 403);
    const createLegacyBarEditor = await request(server, {
      method: 'POST',
      path: '/api/bars',
      token: tokenEditor,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bar Editor', slug: 'bar-editor' }),
    });
    assert.equal(createLegacyBarEditor.status, 403);
    const putBarReader = await request(server, {
      method: 'PUT',
      path: '/api/bars/15',
      token: tokenReader,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Sitio Reader' }),
    });
    assert.equal(putBarReader.status, 403);
    const putBarOtherHouse = await request(server, {
      method: 'PUT',
      path: '/api/bars/16',
      token: tokenEditor,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Casa A2 Hack' }),
    });
    assert.equal(putBarOtherHouse.status, 404);
    const putBarEditor = await request(server, {
      method: 'PUT',
      path: '/api/bars/15',
      token: tokenEditor,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Sitio Ilha', slug: 'sitio-ilha' }),
    });
    assert.equal(putBarEditor.status, 200);
    const deleteBarReader = await request(server, {
      method: 'DELETE',
      path: '/api/bars/16',
      token: tokenReader,
    });
    assert.equal(deleteBarReader.status, 403);
    const deleteBarOtherHouse = await request(server, {
      method: 'DELETE',
      path: '/api/bars/16',
      token: tokenEditor,
    });
    assert.equal(deleteBarOtherHouse.status, 404);
    const listedLegacyEditor = await request(server, { path: '/api/bars', token: tokenEditor });
    assert.equal(listedLegacyEditor.status, 200);
    assert.deepEqual(JSON.parse(listedLegacyEditor.body).map((bar) => bar.id).sort((a, b) => a - b), [15]);
    const listedLegacyAdminA = await request(server, { path: '/api/bars', token: tokenAdminA });
    assert.equal(listedLegacyAdminA.status, 200);
    assert.deepEqual(JSON.parse(listedLegacyAdminA.body).map((bar) => bar.id).sort((a, b) => a - b), [15, 16]);
    const listedLegacyAdminB = await request(server, { path: '/api/bars', token: tokenAdminB });
    assert.equal(listedLegacyAdminB.status, 200);
    assert.deepEqual(JSON.parse(listedLegacyAdminB.body).map((bar) => bar.id), [20]);
    const getLegacyOtherHouse = await request(server, { path: '/api/bars/16', token: tokenEditor });
    assert.equal(getLegacyOtherHouse.status, 404);
    const getLegacyPublic = await request(server, { path: '/api/bars/15' });
    assert.equal(getLegacyPublic.status, 200);
    const putLegacyCrossOrg = await request(server, {
      method: 'PUT',
      path: '/api/bars/15',
      token: tokenAdminB,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Hack Org B' }),
    });
    assert.equal(putLegacyCrossOrg.status, 404);
    const putLegacyAdminA = await request(server, {
      method: 'PUT',
      path: '/api/bars/16',
      token: tokenAdminA,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Casa A2', slug: 'casa-a2' }),
    });
    assert.equal(putLegacyAdminA.status, 200);
    const putLegacyDualNoOrg = await request(server, {
      method: 'PUT',
      path: '/api/bars/15',
      token: tokenDual,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Dual Sem Org' }),
    });
    assert.equal(putLegacyDualNoOrg.status, 409);
    const dualBarsNoOrg = await request(server, { path: '/api/bars', token: tokenDual });
    assert.equal(dualBarsNoOrg.status, 409);
    const dualPlacesNoOrg = await request(server, { path: '/api/places', token: tokenDual });
    assert.equal(dualPlacesNoOrg.status, 409);
    const dualBarReadNoOrg = await request(server, { path: '/api/bars/15', token: tokenDual });
    assert.equal(dualBarReadNoOrg.status, 409);
    const dualPlaceReadNoOrg = await request(server, { path: '/api/places/10', token: tokenDual });
    assert.equal(dualPlaceReadNoOrg.status, 409);
    const putLegacyDualWrongOrg = await request(server, {
      method: 'PUT',
      path: '/api/bars/15',
      token: tokenDual,
      headers: { 'content-type': 'application/json', 'x-organization-id': '2' },
      body: JSON.stringify({ name: 'Dual Org Errada' }),
    });
    assert.equal(putLegacyDualWrongOrg.status, 404);
    const listedDualOrg2 = await request(server, {
      path: '/api/bars',
      token: tokenDual,
      headers: { 'x-organization-id': '2' },
    });
    assert.equal(listedDualOrg2.status, 200);
    assert.deepEqual(JSON.parse(listedDualOrg2.body).map((bar) => bar.id), [20]);
    const patchDualPlaceCross = await request(server, {
      method: 'PATCH',
      path: '/api/places/10',
      token: tokenDual,
      headers: { 'content-type': 'application/json', 'x-organization-id': '2' },
      body: JSON.stringify({ name: 'Sitio Dual Org 2', street: 'Rua Dual' }),
    });
    assert.equal(patchDualPlaceCross.status, 404);
    const imagesDualOrg2 = await request(server, {
      path: '/api/images/list',
      token: tokenDual,
      headers: { 'x-organization-id': '2' },
    });
    assert.equal(imagesDualOrg2.status, 200);
    const dualImages = JSON.parse(imagesDualOrg2.body).images || [];
    assert.equal(dualImages.some((img) => Number(img.bar_id) === 15 || Number(img.organization_id) === 1), false);
    assert.equal(dualImages.some((img) => Number(img.bar_id) === 20), true);
    const galleryDualOrg2 = await request(server, {
      path: '/api/cardapio/gallery/images',
      token: tokenDual,
      headers: { 'x-organization-id': '2' },
    });
    assert.equal(galleryDualOrg2.status, 200);
    const dualGallery = JSON.parse(galleryDualOrg2.body).images || JSON.parse(galleryDualOrg2.body).data || [];
    assert.equal(dualGallery.some((img) => String(img.filename || img.url || '').includes('sitio')), false);
    const eventDualOrg2 = await request(server, {
      path: '/api/events/1',
      token: tokenDual,
      headers: { 'x-organization-id': '2' },
    });
    assert.equal(eventDualOrg2.status, 403);
    const mediaDualOrg2 = await request(server, {
      path: '/api/media/establishments/100/assets',
      token: tokenDual,
      headers: { 'x-organization-id': '2' },
    });
    assert.equal([403, 404].includes(mediaDualOrg2.status), true);

    const replaceEditor = await request(server, {
      method: 'POST',
      path: '/api/cardapio/gallery/replace',
      token: tokenEditor,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'cardapio/sitio-item.webp', to: 'cardapio/sitio-item-2.webp' }),
    });
    assert.equal(replaceEditor.status, 200);
    const otherHouse = await pool.query(`SELECT imageurl FROM menu_items WHERE barid = 16`);
    assert.equal(otherHouse.rows[0].imageurl, 'cardapio/a2-item.webp');

    const eventCross = await request(server, {
      method: 'POST',
      path: '/api/events',
      token: tokenEditor,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        casa_do_evento: 'Casa B',
        nome_do_evento: 'Invasao',
        id_place: 30,
        imagem_do_evento: 'events/hack.webp',
      }),
    });
    assert.equal(eventCross.status, 403);

    const eventReadWrite = await request(server, {
      method: 'PUT',
      path: '/api/events/1',
      token: tokenReader,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id_place: 10, imagem_do_evento: 'events/x.webp' }),
    });
    assert.equal(eventReadWrite.status, 403);

    const execListB = await request(server, { path: '/api/executive-events', token: tokenAdminB });
    assert.equal(execListB.status, 200);
    const execRows = JSON.parse(execListB.body);
    assert.equal(execRows.every((row) => Number(row.establishment_id) === 20), true);

    const execCross = await request(server, { path: '/api/executive-events?establishment_id=15', token: tokenAdminB });
    assert.equal(execCross.status, 403);

    const publicEvents = await request(server, { path: '/api/events' });
    assert.equal(publicEvents.status, 200);
    const publicEventPlaces = JSON.parse(publicEvents.body).map((row) => Number(row.id_place)).sort();
    assert.deepEqual(publicEventPlaces, [10, 30]);

    const editorEvents = await request(server, { path: '/api/events', token: tokenEditor });
    assert.equal(editorEvents.status, 200);
    assert.deepEqual(JSON.parse(editorEvents.body).map((row) => Number(row.id_place)), [10]);

    const adminAEvents = await request(server, { path: '/api/events', token: tokenAdminA });
    assert.equal(adminAEvents.status, 200);
    assert.equal(JSON.parse(adminAEvents.body).some((row) => Number(row.id_place) === 30), false);
    assert.equal(JSON.parse(adminAEvents.body).some((row) => Number(row.id_place) === 10), true);

    const adminBEvents = await request(server, { path: '/api/events', token: tokenAdminB });
    assert.equal(adminBEvents.status, 200);
    assert.deepEqual(JSON.parse(adminBEvents.body).map((row) => Number(row.id_place)), [30]);

    const readerEvents = await request(server, { path: '/api/events', token: tokenReader });
    assert.equal(readerEvents.status, 200);
    assert.deepEqual(JSON.parse(readerEvents.body).map((row) => Number(row.id_place)), [10]);

    const dualEvents = await request(server, { path: '/api/events', token: tokenDual });
    assert.equal(dualEvents.status, 409);
    const dualEventsOrg2 = await request(server, {
      path: '/api/events',
      token: tokenDual,
      headers: { 'x-organization-id': '2' },
    });
    assert.equal(dualEventsOrg2.status, 200);
    assert.deepEqual(JSON.parse(dualEventsOrg2.body).map((row) => Number(row.id_place)), [30]);

    const invalidUpload = await request(server, {
      method: 'POST',
      path: '/api/media/establishments/100/assets?module=cardapio',
      token: tokenAdminA,
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(invalidUpload.status, 400);

    const readerUpload = await request(server, {
      method: 'POST',
      path: '/api/media/establishments/100/assets?module=cardapio',
      token: tokenReader,
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(readerUpload.status, 403);

    const getOwnEvent = await request(server, { path: '/api/events/1', token: tokenEditor });
    assert.equal(getOwnEvent.status, 200);
    const getCrossEvent = await request(server, { path: '/api/events/1', token: tokenAdminB });
    assert.equal(getCrossEvent.status, 403);
    const convidadosCross = await request(server, { path: '/api/convidados/1', token: tokenAdminB });
    assert.equal(convidadosCross.status, 403);
    const tokenAdminRoleB = tokenFor({ id: 8, email: 'admin-b@example.test', role: 'admin', organization_id: 2 });
    const putGuestCross = await request(server, {
      method: 'PUT',
      path: '/api/convidados/1',
      token: tokenAdminRoleB,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nome: 'Hack', documento: '000' }),
    });
    assert.equal(putGuestCross.status, 403);
    const deleteGuestCross = await request(server, { method: 'DELETE', path: '/api/convidados/1', token: tokenAdminRoleB });
    assert.equal(deleteGuestCross.status, 403);
    const checkinCross = await request(server, {
      method: 'PUT',
      path: '/api/events/guests/1/checkin',
      token: tokenAdminB,
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(checkinCross.status, 403);
    const guestStillThere = await pool.query('SELECT nome FROM convidados WHERE id = 1');
    assert.equal(guestStillThere.rows[0].nome, 'Convidado A');
    const checkinAnon = await request(server, {
      method: 'POST',
      path: '/api/checkin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ convidadoId: 1 }),
    });
    assert.equal(checkinAnon.status, 403);
    const checkinOtherHouse = await request(server, {
      method: 'POST',
      path: '/api/checkin',
      token: tokenAdminB,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ convidadoId: 1 }),
    });
    assert.equal(checkinOtherHouse.status, 403);
    const getSuperEvent = await request(server, { path: '/api/events/2', token: tokenSuper });
    assert.equal(getSuperEvent.status, 200);
    const getAnonEvent = await request(server, { path: '/api/events/1' });
    assert.equal(getAnonEvent.status, 403);
    const adminAGetOther = await request(server, { path: '/api/events/2', token: tokenAdminA });
    assert.equal(adminAGetOther.status, 403);

    const deleteCross = await request(server, { method: 'DELETE', path: '/api/events/1', token: tokenAdminB });
    assert.equal(deleteCross.status, 403);
    const reservasCross = await request(server, { path: '/api/events/1/reservas', token: tokenAdminB });
    assert.equal(reservasCross.status, 403);
    const guestsCross = await request(server, { path: '/api/events/1/guests', token: tokenAdminB });
    assert.equal(guestsCross.status, 403);
    const statusCross = await request(server, { path: '/api/events/1/convidados-com-status', token: tokenAdminB });
    assert.equal(statusCross.status, 403);
    const reservasAnon = await request(server, { path: '/api/events/1/reservas' });
    assert.equal(reservasAnon.status, 403);
    const stillThere = await pool.query('SELECT id FROM eventos WHERE id = 1');
    assert.equal(stillThere.rows.length, 1);
    const deleteReader = await request(server, { method: 'DELETE', path: '/api/events/1', token: tokenReader });
    assert.equal(deleteReader.status, 403);

    const publicPlaces = await request(server, { path: '/api/places' });
    assert.equal(publicPlaces.status, 200);
    const anonPlace = await request(server, {
      method: 'POST',
      path: '/api/places',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug: 'invasao', name: 'Invasao' }),
    });
    assert.equal(anonPlace.status, 403);
    const readerPlace = await request(server, {
      method: 'POST',
      path: '/api/places',
      token: tokenReader,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug: 'invasao', name: 'Invasao' }),
    });
    assert.equal(readerPlace.status, 403);
    const patchCross = await request(server, {
      method: 'PATCH',
      path: '/api/places/10',
      token: tokenAdminB,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Hack', street: 'Rua X' }),
    });
    assert.equal(patchCross.status, 404);
    const deletePlaceCross = await request(server, { method: 'DELETE', path: '/api/places/10', token: tokenAdminB });
    assert.equal(deletePlaceCross.status, 404);
    const putPlaceCross = await request(server, {
      method: 'PUT',
      path: '/api/places/10',
      token: tokenAdminB,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug: 'sitio-ilha', name: 'Hack' }),
    });
    assert.equal(putPlaceCross.status, 404);
    const putPlaceReader = await request(server, {
      method: 'PUT',
      path: '/api/places/10',
      token: tokenReader,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug: 'sitio-ilha', name: 'Sitio Ilha' }),
    });
    assert.equal(putPlaceReader.status, 403);
    const patchPlaceReader = await request(server, {
      method: 'PATCH',
      path: '/api/places/10',
      token: tokenReader,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Sitio Ilha', street: 'Rua Teste' }),
    });
    assert.equal(patchPlaceReader.status, 403);
    const deletePlaceReader = await request(server, { method: 'DELETE', path: '/api/places/10', token: tokenReader });
    assert.equal(deletePlaceReader.status, 403);
    const createPlaceJson = await request(server, {
      method: 'POST',
      path: '/api/places',
      token: tokenEditor,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slug: 'casa-nova-e2e',
        name: 'Casa Nova E2E',
        email: 'nova@example.test',
        description: 'Place ficticio',
        street: 'Rua Teste',
        number: '10',
        logo: 'places/logo/nova.webp',
        photos: ['places/photos/nova-1.webp'],
        commodities: [{ name: 'Pet Friendly', enabled: true }],
      }),
    });
    assert.equal(createPlaceJson.status, 201);
    const createdPlaceId = JSON.parse(createPlaceJson.body).placeId;
    const createdPlace = await pool.query('SELECT logo, organization_id FROM places WHERE id = $1', [createdPlaceId]);
    assert.equal(createdPlace.rows[0].logo, 'places/logo/nova.webp');
    assert.equal(Number(createdPlace.rows[0].organization_id), 1);
    const createdPhotos = await pool.query('SELECT url FROM photos WHERE place_id = $1', [createdPlaceId]);
    assert.equal(createdPhotos.rows.some((row) => String(row.url).includes('places/photos/nova-1.webp')), true);
    const updatePlaceJson = await request(server, {
      method: 'PUT',
      path: '/api/places/10',
      token: tokenEditor,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slug: 'sitio-ilha',
        name: 'Sitio Ilha',
        logo: 'places/logo/sitio-updated.webp',
        photos: ['places/photos/sitio-1.webp'],
        commodities: [{ name: 'Mesas', enabled: true }],
      }),
    });
    assert.equal(updatePlaceJson.status, 200);
    const updatedLogo = await pool.query('SELECT logo FROM places WHERE id = 10');
    assert.equal(updatedLogo.rows[0].logo, 'places/logo/sitio-updated.webp');
    const foreignLogo = await request(server, {
      method: 'PUT',
      path: '/api/places/10',
      token: tokenEditor,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slug: 'sitio-ilha',
        name: 'Sitio Ilha',
        logo: '../users/profile/secret.webp',
      }),
    });
    assert.equal(foreignLogo.status, 400);

    const privateUpload = multipart({ folder: 'users/profile' }, { name: 'a.png', type: 'image/png', buffer: PNG_1X1 });
    const privateRes = await request(server, {
      method: 'POST',
      path: '/api/images/upload',
      token: tokenEditor,
      headers: privateUpload.headers,
      body: privateUpload.body,
    });
    assert.equal(privateRes.status, 400);

    const foreignEntity = multipart({ folder: 'cardapio/items', entityId: '20' }, { name: 'a.png', type: 'image/png', buffer: PNG_1X1 });
    const foreignRes = await request(server, {
      method: 'POST',
      path: '/api/images/upload',
      token: tokenEditor,
      headers: foreignEntity.headers,
      body: foreignEntity.body,
    });
    assert.equal(foreignRes.status, 403);

    const okUpload = multipart({ folder: 'cardapio/items', entityId: '15' }, { name: 'a.png', type: 'image/png', buffer: PNG_1X1 });
    const okRes = await request(server, {
      method: 'POST',
      path: '/api/images/upload',
      token: tokenEditor,
      headers: okUpload.headers,
      body: okUpload.body,
    });
    assert.equal(okRes.status, 200);
    const uploaded = await pool.query(
      `SELECT organization_id, bar_id FROM cardapio_images WHERE id = $1`,
      [JSON.parse(okRes.body).imageId]
    );
    assert.equal(Number(uploaded.rows[0].organization_id), 1);
    assert.equal(Number(uploaded.rows[0].bar_id), 15);

    const anonUpload = multipart({ folder: 'cardapio/items' }, { name: 'a.png', type: 'image/png', buffer: PNG_1X1 });
    const anonUploadRes = await request(server, {
      method: 'POST',
      path: '/api/images/upload',
      headers: anonUpload.headers,
      body: anonUpload.body,
    });
    assert.equal(anonUploadRes.status, 403);

    const trashAnon = await request(server, { path: '/api/cardapio/items/trash' });
    assert.equal(trashAnon.status, 403);
    const visAnon = await request(server, {
      method: 'PATCH',
      path: '/api/cardapio/items/1/visibility',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ visible: false }),
    });
    assert.equal(visAnon.status, 403);
    const itemIds = await pool.query(`SELECT id, barid FROM menu_items ORDER BY id`);
    const sitioItem = itemIds.rows.find((row) => Number(row.barid) === 15);
    const otherHouseItem = itemIds.rows.find((row) => Number(row.barid) === 16);
    const foreignItem = itemIds.rows.find((row) => Number(row.barid) === 20);
    const visCross = await request(server, {
      method: 'PATCH',
      path: `/api/cardapio/items/${otherHouseItem.id}/visibility`,
      token: tokenEditor,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ visible: false }),
    });
    assert.equal(visCross.status, 404);
    const visReader = await request(server, {
      method: 'PATCH',
      path: `/api/cardapio/items/${sitioItem.id}/visibility`,
      token: tokenReader,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ visible: false }),
    });
    assert.equal(visReader.status, 403);
    const putReader = await request(server, {
      method: 'PUT',
      path: `/api/cardapio/items/${sitioItem.id}`,
      token: tokenReader,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Hack Reader', barId: 15, categoryId: 1, price: 1 }),
    });
    assert.equal(putReader.status, 403);
    const visEditor = await request(server, {
      method: 'PATCH',
      path: `/api/cardapio/items/${sitioItem.id}/visibility`,
      token: tokenEditor,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ visible: false }),
    });
    assert.equal(visEditor.status, 200);
    const pauseCross = await request(server, {
      method: 'POST',
      path: '/api/cardapio/pause-schedules/apply',
      token: tokenEditor,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'permanent', itemIds: [foreignItem.id] }),
    });
    assert.equal(pauseCross.status, 404);
    await pool.query(`UPDATE menu_items SET deleted_at = NOW() WHERE id = $1`, [foreignItem.id]);
    const trashEditor = await request(server, { path: '/api/cardapio/items/trash', token: tokenEditor });
    assert.equal(trashEditor.status, 200);
    const trashItems = JSON.parse(trashEditor.body).items || [];
    assert.equal(trashItems.some((item) => Number(item.barId) === 20), false);
    assert.equal(trashItems.some((item) => Number(item.barId) === 16), false);
    const restoreCross = await request(server, {
      method: 'PATCH',
      path: `/api/cardapio/items/${foreignItem.id}/restore`,
      token: tokenEditor,
    });
    assert.equal(restoreCross.status, 404);
    const anonDeleted = await request(server, { path: `/api/cardapio/items/${foreignItem.id}` });
    assert.equal(anonDeleted.status, 404);
    const editorDeletedForeign = await request(server, {
      path: `/api/cardapio/items/${foreignItem.id}`,
      token: tokenEditor,
    });
    assert.equal(editorDeletedForeign.status, 404);

    const replaceWild = await request(server, {
      method: 'POST',
      path: '/api/cardapio/gallery/replace',
      token: tokenEditor,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: '%', to: 'cardapio/hacked.webp' }),
    });
    assert.equal(replaceWild.status, 200);
    const kept = await pool.query(`SELECT imageurl FROM menu_items WHERE imageurl = 'cardapio/keep-me.webp'`);
    assert.equal(kept.rows.length, 1);
    const otherAfterWild = await pool.query(`SELECT imageurl FROM menu_items WHERE barid = 16`);
    assert.equal(otherAfterWild.rows[0].imageurl, 'cardapio/a2-item.webp');

    await pool.query('ALTER TABLE cardapio_images DROP COLUMN IF EXISTS organization_id');
    await pool.query('ALTER TABLE cardapio_images DROP COLUMN IF EXISTS bar_id');
    await pool.query('ALTER TABLE places DROP COLUMN IF EXISTS organization_id');
    const listBeforeMigration = await request(server, { path: '/api/images/list', token: tokenEditor });
    assert.equal(listBeforeMigration.status, 200);
    const listBeforeMigrationImages = JSON.parse(listBeforeMigration.body).images || [];
    assert.equal(listBeforeMigrationImages.some((img) => String(img.filename).includes('leak-entity')), false);
    assert.equal(listBeforeMigrationImages.some((img) => String(img.filename).includes('unmapped-entity')), false);
    assert.equal(listBeforeMigrationImages.some((img) => String(img.filename).includes('b.webp')), false);
    const galleryBeforeMigration = await request(server, { path: '/api/cardapio/gallery/images?limit=50', token: tokenEditor });
    assert.equal(galleryBeforeMigration.status, 200);
    const galleryBeforeMigrationFiles = (JSON.parse(galleryBeforeMigration.body).images || JSON.parse(galleryBeforeMigration.body).data || [])
      .map((img) => img.filename || img.url || '');
    assert.equal(galleryBeforeMigrationFiles.some((name) => String(name).includes('leak-entity')), false);
    assert.equal(galleryBeforeMigrationFiles.some((name) => String(name).includes('unmapped-entity')), false);
    assert.equal(galleryBeforeMigrationFiles.some((name) => String(name).includes('b-item') || String(name).includes('cardapio/b.webp')), false);
    const placeBeforeMigration = await request(server, {
      method: 'POST',
      path: '/api/places',
      token: tokenAdminA,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slug: 'casa-pre-migration',
        name: 'Casa Pre Migration',
        email: 'pre@example.test',
        description: 'Place ficticio',
        street: 'Rua Teste',
        number: '20',
      }),
    });
    assert.equal(placeBeforeMigration.status, 201);
    await prepareMediaSchema(pool);

    await pool.query(`
      INSERT INTO establishments (id, organization_id, name, legacy_place_id, legacy_bar_id) VALUES
        (203, 2, 'Casa B Bar 10', 31, 10),
        (204, 2, 'Casa B Place 15', 15, 21);
      INSERT INTO places (id, slug, name, logo, organization_id) VALUES
        (31, 'casa-b-bar-10', 'Casa B Bar 10', 'places/b10-logo.webp', 2),
        (15, 'casa-b-place-15', 'Casa B Place 15', 'places/b15-logo.webp', 2);
      INSERT INTO bars (id, name, logourl) VALUES
        (10, 'Casa B Bar 10', 'cardapio/b10.webp'),
        (21, 'Casa B Place 15', 'cardapio/b21.webp');
      INSERT INTO menu_categories (id, name, barid) VALUES (4, 'Cat B10', 10);
      INSERT INTO menu_items (barid, imageurl, organization_id, name, visible, categoryid) VALUES
        (10, 'cardapio/orgb-bar10-item.webp', 2, 'Item B10', TRUE, 4);
      INSERT INTO cardapio_images (filename, original_name, file_size, mime_type, url, organization_id, bar_id)
        VALUES ('cardapio/orgb-bar10-item.webp', 'orgb-bar10-item.webp', 10, 'image/webp', '/public/images/cardapio/orgb-bar10-item.webp', 2, 10);
      INSERT INTO executive_events (establishment_id, logo_url) VALUES (10, 'cardapio/orgb-bar10-item.webp');
      INSERT INTO eventos (id_place, organization_id, imagem_do_evento) VALUES (15, 2, 'events/b15.webp');
    `);

    const collideBarGet = await request(server, { path: '/api/bars/10', token: tokenEditor });
    assert.equal(collideBarGet.status, 404);
    const collideBarPut = await request(server, {
      method: 'PUT',
      path: '/api/bars/10',
      token: tokenEditor,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Hack Bar 10' }),
    });
    assert.equal(collideBarPut.status, 404);
    const collideBarDelete = await request(server, { method: 'DELETE', path: '/api/bars/10', token: tokenEditor });
    assert.equal(collideBarDelete.status, 404);
    const collidePlaceGet = await request(server, { path: '/api/places/15', token: tokenEditor });
    assert.equal(collidePlaceGet.status, 404);
    const collidePlacePut = await request(server, {
      method: 'PUT',
      path: '/api/places/15',
      token: tokenEditor,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug: 'casa-b-place-15', name: 'Hack Place 15' }),
    });
    assert.equal(collidePlacePut.status, 404);
    const collideOwnBar = await request(server, { path: '/api/bars/15', token: tokenEditor });
    assert.equal(collideOwnBar.status, 200);
    const collideOwnPlace = await request(server, { path: '/api/places/10', token: tokenEditor });
    assert.equal(collideOwnPlace.status, 200);
    const galleryCollide = await request(server, { path: '/api/cardapio/gallery/images?limit=50', token: tokenEditor });
    assert.equal(galleryCollide.status, 200);
    const galleryCollideFiles = (JSON.parse(galleryCollide.body).images || JSON.parse(galleryCollide.body).data || [])
      .map((img) => String(img.filename || img.url || ''));
    assert.equal(galleryCollideFiles.some((name) => name.includes('orgb-bar10')), false);
    const execCollide = await request(server, { path: '/api/executive-events?establishment_id=10', token: tokenEditor });
    assert.equal(execCollide.status, 403);
    const eventCollide = await request(server, { path: '/api/events', token: tokenEditor });
    assert.equal(eventCollide.status, 200);
    assert.equal(JSON.parse(eventCollide.body).some((row) => Number(row.id_place) === 15), false);
    const bar10Still = await pool.query('SELECT name FROM bars WHERE id = 10');
    assert.equal(bar10Still.rows[0].name, 'Casa B Bar 10');
    const place15Still = await pool.query('SELECT name FROM places WHERE id = 15');
    assert.equal(place15Still.rows[0].name, 'Casa B Place 15');

    const { collectAudit } = require('../../scripts/saas/audit_establishment_media');
    const auditClient = await pool.connect();
    try {
      await auditClient.query('BEGIN READ ONLY');
      const audit = await collectAudit(auditClient);
      assert.equal(audit.houses, 5);
      assert.ok(audit.sources.places);
      assert.ok(audit.sources.establishments);
      assert.ok(audit.sources.cardapio_images);
      await auditClient.query('ROLLBACK');
    } finally {
      auditClient.release();
    }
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
    await pool.end();
  }
});
