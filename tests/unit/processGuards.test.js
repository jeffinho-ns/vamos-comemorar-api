'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isTransientDbError } = require('../../utils/processGuards');

test('isTransientDbError reconhece timeout do pg-pool', () => {
  assert.equal(
    isTransientDbError(new Error('timeout exceeded when trying to connect')),
    true
  );
});

test('isTransientDbError ignora erro de negócio', () => {
  assert.equal(isTransientDbError(new Error('Campanha sem imagem')), false);
});
