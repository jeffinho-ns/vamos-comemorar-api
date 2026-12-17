'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');
const { Pool } = require('pg');

const TEST_URL = process.env.SAAS_TEST_DATABASE_URL;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'Phase2-Local-Portal-Secret-32chars!';

const { issueOperationalSession } = require('../../commercial/operationalIdentity');

async function seedHouse(pool, email, slug) {
  const account = await pool.query(
    `INSERT INTO meu_backup_db.commercial_accounts
       (full_name, email, phone, password_hash, terms_accepted_at, email_verified_at)
     VALUES ('Dona Isolada', $1, '11900000000', 'hash-isolada', now(), now())
     RETURNING id`,
    [email],
  );
  const org = await pool.query(
    `INSERT INTO meu_backup_db.organizations (slug, name, commercial_mode)
     VALUES ($1, $2, 'self_service') RETURNING id`,
    [`org-${slug}`, slug],
  );
  const establishment = await pool.query(
    `INSERT INTO meu_backup_db.establishments (organization_id, slug, name, status, config)
     VALUES ($1, $2, $3, 'active', '{}'::jsonb) RETURNING id`,
    [org.rows[0].id, slug, slug],
  );
  const draft = await pool.query(
    `INSERT INTO meu_backup_db.commercial_drafts (public_id, secret_hash, account_id, status, expires_at)
     VALUES ($1, $2, $3, 'awaiting_provisioning', now() + interval '1 day') RETURNING id`,
    [crypto.randomUUID(), 'c'.repeat(64), account.rows[0].id],
  );
  const quote = await pool.query(
    `INSERT INTO meu_backup_db.commercial_quotes (draft_id, version, purpose, total_cents, valid_until)
     VALUES ($1, 1, 'contract', 15000, now() + interval '1 day') RETURNING id`,
    [draft.rows[0].id],
  );
  const checkout = await pool.query(
    `INSERT INTO meu_backup_db.commercial_checkouts
       (public_id, account_id, draft_id, quote_id, provider, status, amount_cents, currency, external_reference)
     VALUES ($1,$2,$3,$4,'mock','completed',15000,'BRL',$5) RETURNING id`,
    [crypto.randomUUID(), account.rows[0].id, draft.rows[0].id, quote.rows[0].id, `saas:${crypto.randomUUID()}`],
  );
  const subscription = await pool.query(
    `INSERT INTO meu_backup_db.commercial_subscriptions
       (public_id, account_id, checkout_id, status, amount_cents, currency)
     VALUES ($1, $2, $3, 'active', 15000, 'BRL') RETURNING id`,
    [crypto.randomUUID(), account.rows[0].id, checkout.rows[0].id],
  );
  await pool.query(
    `INSERT INTO meu_backup_db.commercial_provisioning_runs
       (subscription_id, account_id, organization_id, establishment_id, status, environment, payment_provider)
     VALUES ($1, $2, $3, $4, 'completed', 'isolated', 'mock')`,
    [subscription.rows[0].id, account.rows[0].id, org.rows[0].id, establishment.rows[0].id],
  );
  await pool.query(
    `INSERT INTO meu_backup_db.commercial_identity_links (account_id, organization_id, link_kind)
     VALUES ($1, $2, 'owner_explicit')`,
    [account.rows[0].id, org.rows[0].id],
  );
  await pool.query(
    `INSERT INTO meu_backup_db.commercial_grants (organization_id, module_key, establishment_id, is_enabled, source)
     VALUES ($1, 'cardapio', $2, TRUE, 'self_service_payment')`,
    [org.rows[0].id, establishment.rows[0].id],
  );
  const bar = await pool.query(
    `INSERT INTO meu_backup_db.bars (name, slug, description, organization_id, visible)
     VALUES ($1, $2, $3, $4, TRUE) RETURNING id`,
    [slug, slug, slug, org.rows[0].id],
  );
  const category = await pool.query(
    `INSERT INTO meu_backup_db.menu_categories (barid, name, "order")
     VALUES ($1::int, 'Bebidas'::varchar, 0) RETURNING id`,
    [bar.rows[0].id],
  );
  return {
    accountId: account.rows[0].id,
    establishmentId: establishment.rows[0].id,
    barId: bar.rows[0].id,
    categoryId: category.rows[0].id,
  };
}

function listen(pool) {
  const app = express();
  app.use(express.json());
  const operational = require('../../routes/operationalPublicRead')(pool);
  app.use('/api/cardapio', operational.cardapio);
  app.use('/api', require('../../routes/operationalSession')(pool));
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('uma casa não altera o cardápio da outra e o entitlement não vaza', { skip: !TEST_URL }, async () => {
  const pool = new Pool({ connectionString: TEST_URL, max: 2 });
  const suffix = crypto.randomUUID().slice(0, 8);
  const server = await listen(pool);
  try {
    await pool.query(
      `INSERT INTO meu_backup_db.modules (key, name, is_active)
       VALUES ('cardapio', 'Cardápio', TRUE) ON CONFLICT (key) DO NOTHING`,
    );
    const houseA = await seedHouse(pool, `iso-a-${suffix}@example.test`, `casa-a-${suffix}`);
    const houseB = await seedHouse(pool, `iso-b-${suffix}@example.test`, `casa-b-${suffix}`);
    const sessionA = await issueOperationalSession(pool, houseA.accountId);
    const base = `http://127.0.0.1:${server.address().port}`;
    const entitlements = await fetch(`${base}/api/me/entitlements`, {
      headers: { authorization: `Bearer ${sessionA.token}` },
    });
    const body = await entitlements.json();
    assert.equal(body.data.allowAll, false);
    assert.deepEqual(body.data.modules, ['cardapio']);
    assert.equal(body.data.establishmentIds.includes(houseB.establishmentId), false);

    const denied = await fetch(`${base}/api/cardapio/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${sessionA.token}` },
      body: JSON.stringify({ name: 'Invasao', price: 10, categoryId: houseB.categoryId, barId: houseB.barId }),
    });
    assert.equal(denied.status, 403);

    const bars = await fetch(`${base}/api/cardapio/bars`, {
      headers: { authorization: `Bearer ${sessionA.token}` },
    });
    const listed = await bars.json();
    assert.equal(listed.some((bar) => bar.id === houseB.barId), false);
    assert.equal(listed.some((bar) => bar.id === houseA.barId), true);
  } finally {
    server.close();
    await pool.end();
  }
});
