'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const { runProvisioning } = require('../../commercial/provisioningOrchestrator');
const { completeStep } = require('../../commercial/onboardingCore');
const { setPublished } = require('../../commercial/selfServicePublication');

const TEST_URL = process.env.SAAS_TEST_DATABASE_URL;

async function seedPaid(pool, email) {
  const account = await pool.query(
    `INSERT INTO meu_backup_db.commercial_accounts
       (full_name, email, phone, password_hash, terms_accepted_at, email_verified_at)
     VALUES ('Cliente Teste', $1, '11900000000', 'hash', now(), now()) RETURNING id`,
    [email],
  );
  await pool.query(
    `INSERT INTO meu_backup_db.commercial_businesses
       (account_id, legal_name, segment, establishment_name)
     VALUES ($1, 'Empresa Teste Ltda', 'bar', 'Casa Publicavel')`,
    [account.rows[0].id],
  );
  const draft = await pool.query(
    `INSERT INTO meu_backup_db.commercial_drafts
       (public_id, secret_hash, account_id, status, selection, expires_at)
     VALUES ($1, $2, $3, 'awaiting_provisioning', $4::jsonb, now() + interval '1 day') RETURNING id`,
    [crypto.randomUUID(), 'a'.repeat(64), account.rows[0].id, JSON.stringify(['cardapio'])],
  );
  const quote = await pool.query(
    `INSERT INTO meu_backup_db.commercial_quotes
       (draft_id, version, purpose, currency, total_cents, valid_until)
     VALUES ($1, 1, 'contract', 'BRL', 15000, now() + interval '1 day') RETURNING id`,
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
     VALUES ($1,$2,$3,'active',15000,'BRL') RETURNING public_id`,
    [crypto.randomUUID(), account.rows[0].id, checkout.rows[0].id],
  );
  await pool.query(
    `INSERT INTO meu_backup_db.commercial_subscription_items
       (subscription_id, item_key, unit_cents, quantity, status)
     SELECT id, 'cardapio', 15000, 1, 'active' FROM meu_backup_db.commercial_subscriptions WHERE public_id = $1`,
    [subscription.rows[0].public_id],
  );
  const invoice = await pool.query(
    `INSERT INTO meu_backup_db.commercial_invoices
       (subscription_id, cycle, status, amount_cents, currency, due_at)
     SELECT id, 1, 'paid', 15000, 'BRL', now() FROM meu_backup_db.commercial_subscriptions WHERE public_id = $1
     RETURNING id`,
    [subscription.rows[0].public_id],
  );
  await pool.query(
    `INSERT INTO meu_backup_db.commercial_payments
       (invoice_id, provider, external_id, status, amount_cents, currency, sequence)
     VALUES ($1,'mock',$2,'approved',15000,'BRL',2)`,
    [invoice.rows[0].id, `pay-${email}`],
  );
  return { accountId: account.rows[0].id, publicId: subscription.rows[0].public_id };
}

test('publicação isolada esconde, mostra e suspende sem apagar o cardápio', async (t) => {
  if (!TEST_URL) {
    t.skip('SAAS_TEST_DATABASE_URL ausente');
    return;
  }
  const previous = process.env.SAAS_SELF_SERVICE_ONBOARDING_ENABLED;
  process.env.SAAS_SELF_SERVICE_ONBOARDING_ENABLED = 'on';
  const pool = new Pool({ connectionString: TEST_URL, max: 2 });
  try {
    await pool.query(fs.readFileSync(path.join(__dirname, '../../migrations/saas/035_operational_cardapio_reservas.sql'), 'utf8'));
    await pool.query(
      `INSERT INTO meu_backup_db.modules (key, name, is_active)
       VALUES ('cardapio', 'Cardápio', TRUE) ON CONFLICT (key) DO NOTHING`,
    );
    const managedSlug = `gerenciada-${Date.now()}`;
    const managed = await pool.query(
      `INSERT INTO meu_backup_db.organizations (slug, name, commercial_mode)
       VALUES ($1, 'Cliente Gerenciado', 'managed') RETURNING id`,
      [`managed-pub-${Date.now()}`],
    );
    await pool.query(
      `INSERT INTO meu_backup_db.establishments (organization_id, slug, name, status, config)
       VALUES ($1, $2, 'Casa Gerenciada', 'active', '{}'::jsonb)`,
      [managed.rows[0].id, managedSlug],
    );
    const paid = await seedPaid(pool, `fase6-${Date.now()}@example.test`);
    const provisioned = await runProvisioning(pool, { subscriptionPublicId: paid.publicId });
    await completeStep(pool, paid.accountId, 'conta', 'conferir_nome', { tradeName: 'Casa Publicavel' });
    await completeStep(pool, paid.accountId, 'cardapio', 'identidade', { displayName: 'Casa Publicavel' });
    await completeStep(pool, paid.accountId, 'cardapio', 'categorias', {
      categories: [{ name: 'Bebidas', items: ['Chopp'] }],
    });
    await completeStep(pool, paid.accountId, 'cardapio', 'precos', {
      items: [{ category: 'Bebidas', name: 'Chopp', priceCents: 1800 }],
    });
    await completeStep(pool, paid.accountId, 'cardapio', 'publicacao', { published: false });
    const slug = (await pool.query(`SELECT slug FROM meu_backup_db.establishments WHERE id = $1`, [provisioned.establishmentId])).rows[0].slug;
    await assert.rejects(() => setPublished(pool, paid.accountId, 'reservas', true), /configuracao_incompleta/);
    await setPublished(pool, paid.accountId, 'cardapio', true);
    const open = await pool.query(
      `SELECT i.name, i.price::float AS price, i.visible, b.slug
         FROM meu_backup_db.menu_items i
         JOIN meu_backup_db.bars b ON b.id = i.barid
        WHERE b.slug = $1`,
      [slug],
    );
    assert.equal(open.rows[0].name, 'Chopp');
    assert.equal(open.rows[0].price, 18);
    assert.equal(open.rows[0].visible, true);
    await setPublished(pool, paid.accountId, 'cardapio', false);
    const hidden = await pool.query(
      `SELECT i.visible FROM meu_backup_db.menu_items i
         JOIN meu_backup_db.bars b ON b.id = i.barid
        WHERE b.slug = $1 AND i.name = 'Chopp'`,
      [slug],
    );
    assert.equal(hidden.rows[0].visible, false);
    const kept = await pool.query(
      `SELECT count(*)::int AS total FROM meu_backup_db.menu_items i
         JOIN meu_backup_db.bars b ON b.id = i.barid
        WHERE b.slug = $1`,
      [slug],
    );
    assert.equal(kept.rows[0].total, 1);
  } finally {
    if (previous === undefined) delete process.env.SAAS_SELF_SERVICE_ONBOARDING_ENABLED;
    else process.env.SAAS_SELF_SERVICE_ONBOARDING_ENABLED = previous;
    await pool.end();
  }
});
