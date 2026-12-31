'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const migration038 = fs.readFileSync(
  path.join(__dirname, '../../migrations/saas/038_commercial_versioned_checkout.sql'),
  'utf8',
);
const migration040Path = path.join(__dirname, '../../migrations/saas/040_restore_onboarding_legacy_unique.sql');

test('038 não remove as restrições UNIQUE de onboarding', () => {
  assert.equal(/DROP CONSTRAINT IF EXISTS %I/.test(migration038), false);
  assert.equal(/FROM pg_constraint/.test(migration038), false);
  assert.equal(/ALTER TABLE[\s\S]*commercial_onboarding_steps[\s\S]*DROP CONSTRAINT/i.test(migration038), false);
  assert.match(migration038, /commercial_onboarding_steps/);
});

test('040 restaura a unicidade legada de onboarding sem apagar passos', () => {
  assert.equal(fs.existsSync(migration040Path), true);
  const migration040 = fs.readFileSync(migration040Path, 'utf8');
  assert.match(migration040, /UNIQUE \(organization_id, flow_key, flow_version, step_key\)/);
  assert.equal(/DELETE FROM/i.test(migration040), false);
  assert.equal(/DROP TABLE/i.test(migration040), false);
});
