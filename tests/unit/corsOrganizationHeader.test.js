'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { createCorsPreflight } = require('../../middleware/corsPreflight');

function request(server, { method = 'OPTIONS', path = '/api/media/establishments', headers = {} } = {}) {
  const address = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: address.port,
      path,
      method,
      headers,
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('CORS configs keep X-Organization-Id in allowedHeaders', () => {
  for (const file of ['production', 'environment', 'development']) {
    const config = require(`../../config/${file}`);
    assert.ok(
      config.server.cors.allowedHeaders.includes('X-Organization-Id'),
      `${file}.js must allow X-Organization-Id`
    );
  }
});

test('OPTIONS preflight allows X-Organization-Id', async () => {
  const config = require('../../config/development');
  const app = express();
  app.use(createCorsPreflight(config));
  const server = await new Promise((resolve) => {
    const httpServer = app.listen(0, '127.0.0.1', () => resolve(httpServer));
  });
  try {
    const res = await request(server, {
      headers: {
        origin: 'http://localhost:3000',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization,x-organization-id',
      },
    });
    assert.equal(res.status, 204);
    const allowed = String(res.headers['access-control-allow-headers'] || '').toLowerCase();
    assert.match(allowed, /x-organization-id/);
    assert.equal(res.headers['access-control-allow-origin'], 'http://localhost:3000');
  } finally {
    server.close();
  }
});
