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

function mockPool() {
  return {
    query: async () => ({ rows: [] }),
  };
}

test('rotas staff de reserva e check-in recusam anônimo', async () => {
  const pool = mockPool();
  const app = express();
  app.set('pool', pool);
  app.use(express.json());
  app.use('/api/restaurant-reservations', require('../../routes/restaurantReservations')(pool));
  app.use('/api/large-reservations', require('../../routes/largeReservations')(pool));
  app.use('/api/admin', require('../../routes/guestListsAdmin')(pool));
  app.use('/api/walk-ins', require('../../routes/walkIns')(pool));
  app.use('/api/waitlist', require('../../routes/waitlist')(pool));
  app.use('/api/birthday-reservations', require('../../routes/birthdayReservations')(pool));
  app.use('/api/restaurant-areas', require('../../routes/restaurantAreas')(pool));
  app.use('/api/restaurant-tables', require('../../routes/restaurantTables')(pool));
  app.use('/api/reservas', require('../../routes/reservas')(pool).router);
  const server = await listen(app);
  try {
    assert.equal((await request(server, { path: '/api/restaurant-reservations' })).status, 403);
    assert.equal((await request(server, { path: '/api/restaurant-reservations/1' })).status, 403);
    assert.equal((await request(server, {
      method: 'PUT',
      path: '/api/restaurant-reservations/1',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })).status, 403);
    assert.equal((await request(server, { method: 'DELETE', path: '/api/restaurant-reservations/1' })).status, 403);
    assert.equal((await request(server, { method: 'POST', path: '/api/restaurant-reservations/1/checkin' })).status, 403);
    assert.equal((await request(server, { method: 'POST', path: '/api/restaurant-reservations/1/checkout' })).status, 403);
    assert.equal((await request(server, { method: 'POST', path: '/api/restaurant-reservations/1/checkin-owner' })).status, 403);
    assert.equal((await request(server, { path: '/api/large-reservations' })).status, 403);
    assert.equal((await request(server, { path: '/api/large-reservations/1' })).status, 403);
    assert.equal((await request(server, { method: 'POST', path: '/api/large-reservations/1/checkin' })).status, 403);
    assert.equal((await request(server, { path: '/api/admin/guest-lists' })).status, 403);
    assert.equal((await request(server, { method: 'POST', path: '/api/admin/guests/1/checkin' })).status, 403);
    assert.equal((await request(server, { path: '/api/walk-ins' })).status, 403);
    assert.equal((await request(server, { method: 'POST', path: '/api/walk-ins', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await request(server, { path: '/api/waitlist' })).status, 403);
    assert.equal((await request(server, { path: '/api/waitlist/1' })).status, 403);
    assert.equal((await request(server, { method: 'PUT', path: '/api/waitlist/1/call' })).status, 403);
    assert.equal((await request(server, { path: '/api/restaurant-reservations/stats/dashboard' })).status, 403);
    assert.equal((await request(server, { path: '/api/large-reservations/stats/dashboard' })).status, 403);
    assert.equal((await request(server, { path: '/api/birthday-reservations' })).status, 403);
    assert.equal((await request(server, { path: '/api/birthday-reservations/1' })).status, 403);
    assert.equal((await request(server, { method: 'POST', path: '/api/restaurant-areas', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await request(server, { method: 'POST', path: '/api/restaurant-tables', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await request(server, { path: '/api/reservas/1' })).status, 403);
  } finally {
    server.close();
  }
});

test('criação pública de reserva e waitlist do cliente continuam sem token staff', async () => {
  const pool = mockPool();
  const app = express();
  app.set('pool', pool);
  app.use(express.json());
  app.use('/api/restaurant-reservations', require('../../routes/restaurantReservations')(pool));
  app.use('/api/large-reservations', require('../../routes/largeReservations')(pool));
  app.use('/api/waitlist', require('../../routes/waitlist')(pool));
  app.use('/api/birthday-reservations', require('../../routes/birthdayReservations')(pool));
  app.use('/api/restaurant-areas', require('../../routes/restaurantAreas')(pool));
  app.use('/api/restaurant-tables', require('../../routes/restaurantTables')(pool));
  const server = await listen(app);
  try {
    const restaurant = await request(server, {
      method: 'POST',
      path: '/api/restaurant-reservations',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Cliente Publico' }),
    });
    const large = await request(server, {
      method: 'POST',
      path: '/api/large-reservations',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Cliente Publico' }),
    });
    const waitlist = await request(server, {
      method: 'POST',
      path: '/api/waitlist',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Cliente Publico' }),
    });
    const birthday = await request(server, {
      method: 'POST',
      path: '/api/birthday-reservations',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ aniversariante_nome: 'Cliente Publico' }),
    });
    const areas = await request(server, { path: '/api/restaurant-areas?establishment_id=1' });
    const tables = await request(server, { path: '/api/restaurant-tables/1/availability?date=2026-12-29' });
    const capacity = await request(server, { path: '/api/restaurant-reservations/capacity/check' });
    assert.notEqual(restaurant.status, 403);
    assert.notEqual(large.status, 403);
    assert.notEqual(waitlist.status, 403);
    assert.notEqual(birthday.status, 403);
    assert.notEqual(areas.status, 403);
    assert.notEqual(tables.status, 403);
    assert.notEqual(capacity.status, 403);
  } finally {
    server.close();
  }
});
