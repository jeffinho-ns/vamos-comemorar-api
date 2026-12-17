'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertPilotEmail, isPilotAllowlistEnabled } = require('../../commercial/flags');

function restore(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test('allowlist do piloto nasce desligada e só aceita o e-mail listado', () => {
  const flagBefore = process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST_ENABLED;
  const listBefore = process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST;
  delete process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST_ENABLED;
  delete process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST;
  try {
    assert.equal(isPilotAllowlistEnabled(), false);
    assert.doesNotThrow(() => assertPilotEmail('qualquer@example.test'));
    process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST_ENABLED = 'true';
    assert.equal(isPilotAllowlistEnabled(), false);
    process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST_ENABLED = 'on';
    process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST = ' Casa@Example.test , ';
    assert.doesNotThrow(() => assertPilotEmail('casa@example.test'));
    assert.throws(() => assertPilotEmail('outra@example.test'), { message: 'email_fora_da_allowlist', status: 403 });
    process.env.SAAS_COMMERCIAL_PILOT_ALLOWLIST = '';
    assert.throws(() => assertPilotEmail('casa@example.test'), { message: 'email_fora_da_allowlist' });
  } finally {
    restore('SAAS_COMMERCIAL_PILOT_ALLOWLIST_ENABLED', flagBefore);
    restore('SAAS_COMMERCIAL_PILOT_ALLOWLIST', listBefore);
  }
});
