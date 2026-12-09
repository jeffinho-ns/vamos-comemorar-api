'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { assertIsolatedDatabase } = require('../../scripts/saas/assert_isolated_database');
const { readCommercialIntegrity } = require('../../commercial/integritySignals');

const TEST_URL = process.env.SAAS_TEST_DATABASE_URL;

test('sinais locais apontam pagamento duplicado, duas organizações e erro de provisionamento', async (t) => {
  if (!TEST_URL) {
    t.skip('SAAS_TEST_DATABASE_URL ausente');
    return;
  }
  assertIsolatedDatabase(TEST_URL, { DATABASE_URL: TEST_URL });
  const pool = new Pool({ connectionString: TEST_URL, max: 1 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const before = await readCommercialIntegrity(client);
    const invoice = await client.query(
      `SELECT inv.id
         FROM meu_backup_db.commercial_invoices inv
        WHERE (
          SELECT count(*) FROM meu_backup_db.commercial_payments p
           WHERE p.invoice_id = inv.id AND p.status = 'approved'
        ) = 1
        LIMIT 1`,
    );
    assert.ok(invoice.rows[0], 'fatura com um pagamento aprovado');
    await client.query(
      `INSERT INTO meu_backup_db.commercial_payments
         (invoice_id, provider, external_id, status, amount_cents, currency)
       VALUES ($1, 'mock', $2, 'approved', 100, 'BRL')`,
      [invoice.rows[0].id, `integrity-probe-${Date.now()}`],
    );
    const run = await client.query(
      `SELECT r.id, s.account_id, r.organization_id
         FROM meu_backup_db.commercial_provisioning_runs r
         JOIN meu_backup_db.commercial_subscriptions s ON s.id = r.subscription_id
        WHERE r.organization_id IS NOT NULL
        LIMIT 1`,
    );
    assert.ok(run.rows[0], 'provisionamento com organização');
    const org = await client.query(
      `INSERT INTO meu_backup_db.organizations (slug, name)
       VALUES ($1, 'Integridade local')
       RETURNING id`,
      [`integrity-${Date.now()}`],
    );
    await client.query(
      `INSERT INTO meu_backup_db.commercial_identity_links
         (account_id, organization_id, link_kind)
       VALUES ($1, $2, 'owner_explicit')`,
      [run.rows[0].account_id, org.rows[0].id],
    );
    await client.query(
      `UPDATE meu_backup_db.commercial_provisioning_runs
          SET last_error = 'probe_integridade'
        WHERE id = $1`,
      [run.rows[0].id],
    );
    const during = await readCommercialIntegrity(client);
    assert.equal(during.duplicateApprovedPayments, before.duplicateApprovedPayments + 1);
    assert.equal(during.duplicateOrganizations, before.duplicateOrganizations + 1);
    assert.equal(during.provisioningWithError, before.provisioningWithError + 1);
    await client.query('ROLLBACK');
    const after = await readCommercialIntegrity(client);
    assert.deepEqual(after, before);
  } finally {
    try { await client.query('ROLLBACK'); } catch (_) { /* já desfeita */ }
    client.release();
    await pool.end();
  }
});
