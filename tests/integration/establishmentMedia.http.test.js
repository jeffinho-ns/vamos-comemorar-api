'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');

process.env.JWT_SECRET = process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32
  ? process.env.JWT_SECRET
  : 'Media-Gallery-Test-Secret-32chars!';

function request(server, { method = 'GET', path, token, headers = {}, body } = {}) {
  const address = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: address.port,
      path,
      method,
      headers: {
        ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('flag off returns 404 on /api/media', async () => {
  const previous = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'false';
  const app = express();
  app.use('/api/media', require('../../routes/establishmentMedia')({ query: async () => ({ rows: [] }) }));
  const server = await listen(app);
  try {
    const res = await request(server, { path: '/api/media/establishments' });
    assert.equal(res.status, 404);
  } finally {
    server.close();
    process.env.ESTABLISHMENT_MEDIA_ENABLED = previous;
  }
});

test('flag on requires bearer token', async () => {
  const previous = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  const previousAllow = process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'true';
  delete process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
  const app = express();
  app.set('pool', { query: async () => ({ rows: [] }) });
  app.use('/api/media', require('../../routes/establishmentMedia')({ query: async () => ({ rows: [] }) }));
  const server = await listen(app);
  try {
    const res = await request(server, { path: '/api/media/establishments' });
    assert.equal(res.status, 403);
  } finally {
    server.close();
    process.env.ESTABLISHMENT_MEDIA_ENABLED = previous;
    if (previousAllow === undefined) delete process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
    else process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = previousAllow;
  }
});

test('legacy gallery stays anonymous when flag is off', async () => {
  const previous = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'false';
  const pool = { query: async () => ({ rows: [] }) };
  const app = express();
  app.set('pool', pool);
  app.use('/api/cardapio', require('../../routes/cardapio')(pool));
  const server = await listen(app);
  try {
    const res = await request(server, { path: '/api/cardapio/gallery/images?limit=1' });
    assert.equal(res.status, 403);
  } finally {
    server.close();
    process.env.ESTABLISHMENT_MEDIA_ENABLED = previous;
  }
});

test('legacy gallery and images require auth when flag is on', async () => {
  const previous = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'true';
  const pool = { query: async () => ({ rows: [] }) };
  const app = express();
  app.set('pool', pool);
  app.use('/api/cardapio', require('../../routes/cardapio')(pool));
  app.use('/api/images', require('../../routes/images')(pool));
  const server = await listen(app);
  try {
    const gallery = await request(server, { path: '/api/cardapio/gallery/images' });
    const images = await request(server, { path: '/api/images/list' });
    const replace = await request(server, { method: 'POST', path: '/api/cardapio/gallery/replace' });
    const del = await request(server, { method: 'DELETE', path: '/api/images/1' });
    assert.equal(gallery.status, 403);
    assert.equal(images.status, 403);
    assert.equal(replace.status, 403);
    assert.equal(del.status, 403);
  } finally {
    server.close();
    process.env.ESTABLISHMENT_MEDIA_ENABLED = previous;
  }
});

test('legacy management routes require auth even with flag off', async () => {
  const previous = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'false';
  const pool = { query: async () => ({ rows: [] }) };
  const app = express();
  app.set('pool', pool);
  app.use(express.json());
  app.use('/api/cardapio', require('../../routes/cardapio')(pool));
  app.use('/api/images', require('../../routes/images')(pool));
  app.use('/api/events', require('../../routes/events')(pool));
  app.use('/api/executive-events', require('../../routes/executiveEvents')(pool));
  app.use('/api/bars', require('../../routes/bars')(pool));
  const server = await listen(app);
  try {
    assert.equal((await request(server, { path: '/api/images/list' })).status, 403);
    assert.equal((await request(server, { path: '/api/cardapio/gallery/usage/foo.webp' })).status, 403);
    assert.equal((await request(server, { method: 'POST', path: '/api/events', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await request(server, { path: '/api/executive-events' })).status, 403);
    assert.equal((await request(server, { method: 'POST', path: '/api/images/upload' })).status, 403);
    const multer = require('multer');
    const places = express();
    places.set('pool', pool);
    places.use('/api/places', require('../../routes/places')(pool, multer({ storage: multer.memoryStorage() })));
    const placesServer = await listen(places);
    try {
      assert.equal((await request(placesServer, { method: 'POST', path: '/api/places' })).status, 403);
      assert.equal((await request(placesServer, { path: '/api/places' })).status, 200);
    } finally {
      placesServer.close();
    }
    assert.equal((await request(server, { path: '/api/events' })).status, 200);
    assert.equal((await request(server, { path: '/api/events/1' })).status, 403);
    assert.equal((await request(server, { method: 'DELETE', path: '/api/events/1' })).status, 403);
    assert.equal((await request(server, { path: '/api/cardapio/items/trash' })).status, 403);
    assert.equal((await request(server, { method: 'PATCH', path: '/api/cardapio/items/1/visibility', headers: { 'content-type': 'application/json' }, body: '{"visible":false}' })).status, 403);
    assert.equal((await request(server, { method: 'PATCH', path: '/api/cardapio/items/1/restore' })).status, 403);
    assert.equal((await request(server, { method: 'POST', path: '/api/cardapio/pause-schedules', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await request(server, { method: 'DELETE', path: '/api/cardapio/pause-schedules/1' })).status, 403);
    assert.equal((await request(server, { method: 'POST', path: '/api/cardapio/pause-schedules/apply', headers: { 'content-type': 'application/json' }, body: '{"mode":"permanent","itemIds":[1]}' })).status, 403);
    assert.equal((await request(server, { method: 'POST', path: '/api/cardapio/pause-schedules/clear-for-items', headers: { 'content-type': 'application/json' }, body: '{"itemIds":[1]}' })).status, 403);
    assert.equal((await request(server, { method: 'POST', path: '/api/bars', headers: { 'content-type': 'application/json' }, body: '{"name":"Invasao","slug":"invasao"}' })).status, 403);
    assert.equal((await request(server, { method: 'PUT', path: '/api/bars/15', headers: { 'content-type': 'application/json' }, body: '{"name":"Hack"}' })).status, 403);
    assert.equal((await request(server, { method: 'DELETE', path: '/api/bars/15' })).status, 403);
    assert.equal((await request(server, { path: '/api/bars' })).status, 200);
  } finally {
    server.close();
    process.env.ESTABLISHMENT_MEDIA_ENABLED = previous;
  }
});

test('catalog delete requires auth when flag is on', async () => {
  const previous = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'true';
  const app = express();
  app.use('/api/media', require('../../routes/establishmentMedia')({ query: async () => ({ rows: [] }) }));
  const server = await listen(app);
  try {
    const res = await request(server, {
      method: 'DELETE',
      path: '/api/media/establishments/17/assets/9?module=cardapio',
    });
    assert.equal(res.status, 403);
  } finally {
    server.close();
    process.env.ESTABLISHMENT_MEDIA_ENABLED = previous;
  }
});

test('public images reject traversal', async () => {
  const app = express();
  app.use('/public', require('../../routes/publicImages'));
  const server = await listen(app);
  try {
    const traversal = await request(server, { path: '/public/images/' + encodeURIComponent('../secret.webp') });
    const empty = await request(server, { path: '/public/images/' + encodeURIComponent('cardapio//a.webp') });
    assert.equal(traversal.status, 400);
    assert.equal(empty.status, 400);
    for (const privatePath of [
      'users/profile/secret.webp',
      'rh/docs/a.webp',
      'operational-details/x.webp',
      'flyers/sol.webp',
      'whatsapp/campanha.webp',
    ]) {
      const denied = await request(server, { path: '/public/images/' + encodeURIComponent(privatePath) });
      assert.equal(denied.status, 404);
    }
  } finally {
    server.close();
  }
});
