'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { assertIsolatedDatabase } = require('../../scripts/saas/assert_isolated_database');

const TEST_URL = process.env.SAAS_TEST_DATABASE_URL;

async function applySql(pool, filename) {
  const sql = fs.readFileSync(path.join(__dirname, '../../migrations/saas', filename), 'utf8');
  await pool.query(sql);
}

test('onboarding legado continua único por organização após 038 e 040', async (t) => {
  if (!TEST_URL) {
    t.skip('SAAS_TEST_DATABASE_URL ausente');
    return;
  }
  assertIsolatedDatabase(TEST_URL, {});
  const pool = new Pool({ connectionString: TEST_URL, max: 2 });
  try {
    await applySql(pool, '034_commercial_onboarding.sql');
    await applySql(pool, '038_commercial_versioned_checkout.sql');
    await applySql(pool, '040_restore_onboarding_legacy_unique.sql');

    const unique = await pool.query(
      `SELECT c.conname
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'meu_backup_db'
          AND t.relname = 'commercial_onboarding_steps'
          AND c.contype = 'u'
          AND pg_get_constraintdef(c.oid) = 'UNIQUE (organization_id, flow_key, flow_version, step_key)'`,
    );
    assert.equal(unique.rowCount, 1);

    const org = await pool.query(
      `INSERT INTO meu_backup_db.organizations (slug, name, commercial_mode)
       VALUES ($1, 'Onboarding Unique', 'self_service') RETURNING id`,
      [`onb-unique-${Date.now()}`],
    );
    const account = await pool.query(
      `INSERT INTO meu_backup_db.commercial_accounts
         (full_name, email, phone, password_hash, terms_accepted_at, email_verified_at)
       VALUES ('Cliente Unique', $1, '11900000000', 'hash', now(), now())
       RETURNING id`,
      [`onb-unique-${Date.now()}@example.test`],
    );
    const houseA = await pool.query(
      `INSERT INTO meu_backup_db.establishments (organization_id, slug, name, status, config)
       VALUES ($1, $2, 'Casa A', 'active', '{}'::jsonb) RETURNING id`,
      [org.rows[0].id, `casa-a-${Date.now()}`],
    );
    const houseB = await pool.query(
      `INSERT INTO meu_backup_db.establishments (organization_id, slug, name, status, config)
       VALUES ($1, $2, 'Casa B', 'active', '{}'::jsonb) RETURNING id`,
      [org.rows[0].id, `casa-b-${Date.now()}`],
    );

    await pool.query(
      `INSERT INTO meu_backup_db.commercial_onboarding_steps
         (organization_id, establishment_id, account_id, flow_key, flow_version, step_key, status)
       VALUES ($1,$2,$3,'conta',1,'conferir_nome','pending')`,
      [org.rows[0].id, houseA.rows[0].id, account.rows[0].id],
    );
    await assert.rejects(
      () => pool.query(
        `INSERT INTO meu_backup_db.commercial_onboarding_steps
           (organization_id, establishment_id, account_id, flow_key, flow_version, step_key, status)
         VALUES ($1,$2,$3,'conta',1,'conferir_nome','pending')`,
        [org.rows[0].id, houseB.rows[0].id, account.rows[0].id],
      ),
      /duplicate key|unique/i,
    );
  } finally {
    await pool.end();
  }
});
