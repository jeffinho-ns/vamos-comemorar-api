'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { Pool } = require('pg');

const TEST_URL = process.env.SAAS_TEST_DATABASE_URL;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'Phase2-Local-Portal-Secret-32chars!';

const { issueOperationalSession } = require('../../commercial/operationalIdentity');
const { portalSnapshot } = require('../../commercial/commercialJourney');

async function seed(pool, email) {
  const account = await pool.query(
    `INSERT INTO meu_backup_db.commercial_accounts
       (full_name, email, phone, password_hash, terms_accepted_at, email_verified_at)
     VALUES ('Dona Teste', $1, '11900000000', 'hash-operacional', now(), now())
     RETURNING id`,
    [email],
  );
  await pool.query(
    `INSERT INTO meu_backup_db.modules (key, name, is_active)
     VALUES ('cardapio', 'Cardápio', TRUE)
     ON CONFLICT (key) DO NOTHING`,
  );
  const org = await pool.query(
    `INSERT INTO meu_backup_db.organizations (slug, name, commercial_mode)
     VALUES ($1, 'Org Identidade', 'self_service') RETURNING id`,
    [`org-${crypto.randomUUID().slice(0, 8)}`],
  );
  const establishment = await pool.query(
    `INSERT INTO meu_backup_db.establishments (organization_id, slug, name, status, config)
     VALUES ($1, $2, 'Casa Identidade', 'active', '{}'::jsonb) RETURNING id`,
    [org.rows[0].id, `casa-${crypto.randomUUID().slice(0, 8)}`],
  );
  const draft = await pool.query(
    `INSERT INTO meu_backup_db.commercial_drafts (public_id, secret_hash, account_id, status, expires_at)
     VALUES ($1, $2, $3, 'awaiting_provisioning', now() + interval '1 day') RETURNING id`,
    [crypto.randomUUID(), 'b'.repeat(64), account.rows[0].id],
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
  return { accountId: account.rows[0].id, organizationId: org.rows[0].id };
}

test('a identidade operacional nasce só quando o e-mail ainda não tem usuário', { skip: !TEST_URL }, async () => {
  const pool = new Pool({ connectionString: TEST_URL, max: 2 });
  const email = `identidade-${crypto.randomUUID()}@example.test`;
  try {
    const seeded = await seed(pool, email);
    await pool.query(
      `INSERT INTO public.users (email, name, password, role, is_super_admin)
       VALUES ($1, 'Ja existe', 'outra', 'cliente', FALSE)`,
      [email],
    );
    assert.equal((await portalSnapshot(pool, seeded.accountId)).operationalAccess, false);
    await assert.rejects(() => issueOperationalSession(pool, seeded.accountId), { message: 'email_ja_operacional' });
    const untouched = await pool.query(
      `SELECT user_id FROM meu_backup_db.commercial_identity_links WHERE account_id = $1`,
      [seeded.accountId],
    );
    assert.equal(untouched.rows[0].user_id, null);
    await pool.query(`DELETE FROM public.users WHERE lower(email) = lower($1)`, [email]);

    const created = await issueOperationalSession(pool, seeded.accountId);
    const reused = await issueOperationalSession(pool, seeded.accountId);
    assert.equal(created.created, true);
    assert.equal(reused.created, false);
    assert.equal(reused.userId, created.userId);
    assert.deepEqual(created.modules, ['cardapio']);
    const memberships = await pool.query(
      `SELECT count(*)::int AS total FROM meu_backup_db.memberships WHERE user_id = $1 AND organization_id = $2`,
      [created.userId, seeded.organizationId],
    );
    assert.equal(memberships.rows[0].total, 1);
    const portal = await portalSnapshot(pool, seeded.accountId);
    assert.equal(portal.operationalAccess, true);
  } finally {
    await pool.end();
  }
});
