'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertTransition } = require('../../commercial/journeyState');

test('jornada comercial recusa salto de estado', () => {
  assert.equal(assertTransition('draft', 'account_created'), 'account_created');
  assert.throws(() => assertTransition('draft', 'awaiting_checkout'), /transicao_invalida/);
  assert.throws(() => assertTransition('email_pending', 'quote_ready'), /transicao_invalida/);
});
