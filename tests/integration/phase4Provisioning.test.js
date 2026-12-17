'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const { runProvisioning } = require('../../commercial/provisioningOrchestrator');

const TEST_URL = process.env.SAAS_TEST_DATABASE_URL;

async function seedPaid(pool, { email, keys, amount, establishmentName, paymentStatus = 'approved' }) {
  const account = await pool.query(
    `INSERT INTO meu_backup_db.commercial_accounts
       (full_name, email, phone, password_hash, terms_accepted_at, email_verified_at)
     VALUES ('Cliente Teste', $1, '11900000000', 'hash', now(), now())
     RETURNING id`,
    [email],
  );
  await pool.query(
    `INSERT INTO meu_backup_db.commercial_businesses
       (account_id, legal_name, segment, establishment_name)
     VALUES ($1, 'Empresa Teste Ltda', 'bar', $2)`,
    [account.rows[0].id, establishmentName],
  );
  const draft = await pool.query(
    `INSERT INTO meu_backup_db.commercial_drafts
       (public_id, secret_hash, account_id, status, selection, expires_at)
     VALUES ($1, $2, $3, 'awaiting_provisioning', $4::jsonb, now() + interval '1 day')
     RETURNING id`,
    [crypto.randomUUID(), 'a'.repeat(64), account.rows[0].id, JSON.stringify(keys)],
  );
  const quote = await pool.query(
    `INSERT INTO meu_backup_db.commercial_quotes
       (draft_id, version, purpose, currency, total_cents, valid_until)
     VALUES ($1, 1, 'contract', 'BRL', $2, now() + interval '1 day')
     RETURNING id`,
    [draft.rows[0].id, amount],
  );
  const checkout = await pool.query(
    `INSERT INTO meu_backup_db.commercial_checkouts
       (public_id, account_id, draft_id, quote_id, provider, status, amount_cents, currency, external_reference)
     VALUES ($1,$2,$3,$4,'mock','completed',$5,'BRL',$6)
     RETURNING id`,
    [crypto.randomUUID(), account.rows[0].id, draft.rows[0].id, quote.rows[0].id, amount, `saas:${crypto.randomUUID()}`],
  );
  const subscription = await pool.query(
    `INSERT INTO meu_backup_db.commercial_subscriptions
       (public_id, account_id, checkout_id, status, amount_cents, currency)
     VALUES ($1,$2,$3,'active',$4,'BRL')
     RETURNING id, public_id`,
    [crypto.randomUUID(), account.rows[0].id, checkout.rows[0].id, amount],
  );
  for (const key of keys) {
    const unit = key === 'cardapio' ? 15000 : 45000;
    await pool.query(
      `INSERT INTO meu_backup_db.commercial_subscription_items
         (subscription_id, item_key, unit_cents, quantity, status)
       VALUES ($1,$2,$3,1,'active')`,
      [subscription.rows[0].id, key, unit],
    );
  }
  const invoice = await pool.query(
    `INSERT INTO meu_backup_db.commercial_invoices
       (subscription_id, cycle, status, amount_cents, currency, due_at)
     VALUES ($1,1,'paid',$2,'BRL', now())
     RETURNING id`,
    [subscription.rows[0].id, amount],
  );
  await pool.query(
    `INSERT INTO meu_backup_db.commercial_payments
       (invoice_id, provider, external_id, status, amount_cents, currency, sequence)
     VALUES ($1,'mock',$2,$3,$4,'BRL',2)`,
    [invoice.rows[0].id, `pay-${email}`, paymentStatus, amount],
  );
  return subscription.rows[0];
}

test('provisionamento isolado cria uma organização self-service sem mesas', async (t) => {
  if (!TEST_URL) {
    t.skip('SAAS_TEST_DATABASE_URL ausente');
    return;
  }
  const pool = new Pool({ connectionString: TEST_URL, max: 4 });
  try {
    await pool.query(fs.readFileSync(path.join(__dirname, '../../migrations/saas/033_commercial_provisioning.sql'), 'utf8'));
    await pool.query(
      `INSERT INTO meu_backup_db.modules (key, name, is_active)
       VALUES ('cardapio', 'Cardápio', TRUE), ('reservas', 'Reservas', TRUE)
       ON CONFLICT (key) DO NOTHING`,
    );
    const managed = await pool.query(
      `INSERT INTO meu_backup_db.organizations (slug, name, commercial_mode)
       VALUES ($1, 'Cliente Gerenciado', 'managed')
       RETURNING id`,
      [`managed-${Date.now()}`],
    );
    const cardapio = await seedPaid(pool, {
      email: `fase4-cardapio-${Date.now()}@example.test`,
      keys: ['cardapio'],
      amount: 15000,
      establishmentName: 'Casa do Cardapio',
    });
    const first = await runProvisioning(pool, { subscriptionPublicId: cardapio.public_id });
    const second = await runProvisioning(pool, { subscriptionPublicId: cardapio.public_id });
    assert.equal(first.status, 'completed');
    assert.deepEqual(first.modules, ['cardapio']);
    assert.equal(second.reused, true);
    assert.equal(second.organizationId, first.organizationId);
    const mode = await pool.query(`SELECT commercial_mode FROM meu_backup_db.organizations WHERE id = $1`, [first.organizationId]);
    assert.equal(mode.rows[0].commercial_mode, 'self_service');
    const grants = await pool.query(
      `SELECT module_key FROM meu_backup_db.commercial_grants WHERE organization_id = $1 ORDER BY module_key`,
      [first.organizationId],
    );
    assert.deepEqual(grants.rows.map((row) => row.module_key), ['cardapio']);
    const links = await pool.query(
      `SELECT link_kind FROM meu_backup_db.commercial_identity_links WHERE organization_id = $1`,
      [first.organizationId],
    );
    assert.equal(links.rows[0].link_kind, 'owner_explicit');
    const memberships = await pool.query(
      `SELECT count(*)::int AS n FROM meu_backup_db.memberships WHERE organization_id = $1`,
      [first.organizationId],
    );
    assert.equal(memberships.rows[0].n, 0);
    const legacyTables = await pool.query(`SELECT to_regclass('public.restaurant_tables') AS rel`);
    if (legacyTables.rows[0].rel) {
      const tables = await pool.query(
        `SELECT count(*)::int AS n FROM restaurant_tables WHERE organization_id = $1`,
        [first.organizationId],
      );
      assert.equal(tables.rows[0].n, 0);
    }
    const config = await pool.query(
      `SELECT config FROM meu_backup_db.establishments WHERE organization_id = $1`,
      [first.organizationId],
    );
    assert.equal(JSON.stringify(config.rows[0].config), '{}');
    const stillManaged = await pool.query(
      `SELECT commercial_mode FROM meu_backup_db.organizations WHERE id = $1`,
      [managed.rows[0].id],
    );
    assert.equal(stillManaged.rows[0].commercial_mode, 'managed');

    const raced = await seedPaid(pool, {
      email: `fase4-ambos-${Date.now()}@example.test`,
      keys: ['cardapio', 'reservas'],
      amount: 60000,
      establishmentName: 'Casa Completa',
    });
    const parallel = await Promise.all([
      runProvisioning(pool, { subscriptionPublicId: raced.public_id }),
      runProvisioning(pool, { subscriptionPublicId: raced.public_id }),
    ]);
    assert.equal(parallel.filter((item) => item.status === 'completed').length, 2);
    assert.equal(parallel[0].organizationId, parallel[1].organizationId);
    const orgs = await pool.query(
      `SELECT count(*)::int AS n FROM meu_backup_db.organizations WHERE slug = $1`,
      [`self-service-${raced.public_id}`],
    );
    assert.equal(orgs.rows[0].n, 1);

    const invalid = await seedPaid(pool, {
      email: `fase4-invalido-${Date.now()}@example.test`,
      keys: ['reservas'],
      amount: 45000,
      establishmentName: 'Casa Invalida',
      paymentStatus: 'pending',
    });
    const blocked = await runProvisioning(pool, { subscriptionPublicId: invalid.public_id });
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.reason, 'pagamento_nao_aprovado');

    const reversible = await seedPaid(pool, {
      email: `fase4-cancela-${Date.now()}@example.test`,
      keys: ['cardapio'],
      amount: 15000,
      establishmentName: 'Casa Cancelada',
    });
    const stopped = await runProvisioning(pool, {
      subscriptionPublicId: reversible.public_id,
      beforeGrants: async (client) => {
        await client.query(
          `UPDATE meu_backup_db.commercial_subscriptions SET status = 'canceled' WHERE public_id = $1`,
          [reversible.public_id],
        );
      },
    });
    assert.equal(stopped.status, 'blocked');
    const noGrant = await pool.query(
      `SELECT count(*)::int AS n FROM meu_backup_db.commercial_grants WHERE organization_id = $1`,
      [stopped.organizationId],
    );
    assert.equal(noGrant.rows[0].n, 0);
    await pool.query(
      `UPDATE meu_backup_db.commercial_subscriptions SET status = 'active' WHERE public_id = $1`,
      [reversible.public_id],
    );
    const resumed = await runProvisioning(pool, { subscriptionPublicId: reversible.public_id });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.organizationId, stopped.organizationId);

    await assert.rejects(
      () => runProvisioning(pool, { subscriptionPublicId: cardapio.public_id, allowProduction: true }),
      /producao_proibida/,
    );
  } finally {
    await pool.end();
  }
});
