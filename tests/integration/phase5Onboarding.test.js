'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const { runProvisioning } = require('../../commercial/provisioningOrchestrator');
const { readOnboarding, completeStep } = require('../../commercial/onboardingCore');

const TEST_URL = process.env.SAAS_TEST_DATABASE_URL;

async function seedPaid(pool, email) {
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
     VALUES ($1, 'Empresa Teste Ltda', 'bar', 'Casa do Onboarding')`,
    [account.rows[0].id],
  );
  const draft = await pool.query(
    `INSERT INTO meu_backup_db.commercial_drafts
       (public_id, secret_hash, account_id, status, selection, expires_at)
     VALUES ($1, $2, $3, 'awaiting_provisioning', $4::jsonb, now() + interval '1 day')
     RETURNING id`,
    [crypto.randomUUID(), 'a'.repeat(64), account.rows[0].id, JSON.stringify(['cardapio'])],
  );
  const quote = await pool.query(
    `INSERT INTO meu_backup_db.commercial_quotes
       (draft_id, version, purpose, currency, total_cents, valid_until)
     VALUES ($1, 1, 'contract', 'BRL', 15000, now() + interval '1 day')
     RETURNING id`,
    [draft.rows[0].id],
  );
  const checkout = await pool.query(
    `INSERT INTO meu_backup_db.commercial_checkouts
       (public_id, account_id, draft_id, quote_id, provider, status, amount_cents, currency, external_reference)
     VALUES ($1,$2,$3,$4,'mock','completed',15000,'BRL',$5)
     RETURNING id`,
    [crypto.randomUUID(), account.rows[0].id, draft.rows[0].id, quote.rows[0].id, `saas:${crypto.randomUUID()}`],
  );
  const subscription = await pool.query(
    `INSERT INTO meu_backup_db.commercial_subscriptions
       (public_id, account_id, checkout_id, status, amount_cents, currency)
     VALUES ($1,$2,$3,'active',15000,'BRL')
     RETURNING id, public_id`,
    [crypto.randomUUID(), account.rows[0].id, checkout.rows[0].id],
  );
  await pool.query(
    `INSERT INTO meu_backup_db.commercial_subscription_items
       (subscription_id, item_key, unit_cents, quantity, status)
     VALUES ($1,'cardapio',15000,1,'active')`,
    [subscription.rows[0].id],
  );
  const invoice = await pool.query(
    `INSERT INTO meu_backup_db.commercial_invoices
       (subscription_id, cycle, status, amount_cents, currency, due_at)
     VALUES ($1,1,'paid',15000,'BRL', now())
     RETURNING id`,
    [subscription.rows[0].id],
  );
  await pool.query(
    `INSERT INTO meu_backup_db.commercial_payments
       (invoice_id, provider, external_id, status, amount_cents, currency, sequence)
     VALUES ($1,'mock',$2,'approved',15000,'BRL',2)`,
    [invoice.rows[0].id, `pay-${email}`],
  );
  return { accountId: account.rows[0].id, subscriptionId: subscription.rows[0].id, publicId: subscription.rows[0].public_id };
}

test('onboarding isolado só abre o módulo contratado e não republica a conta', async (t) => {
  if (!TEST_URL) {
    t.skip('SAAS_TEST_DATABASE_URL ausente');
    return;
  }
  const previous = process.env.SAAS_SELF_SERVICE_ONBOARDING_ENABLED;
  process.env.SAAS_SELF_SERVICE_ONBOARDING_ENABLED = 'on';
  const pool = new Pool({ connectionString: TEST_URL, max: 2 });
  try {
    await pool.query(fs.readFileSync(path.join(__dirname, '../../migrations/saas/034_commercial_onboarding.sql'), 'utf8'));
    await pool.query(
      `INSERT INTO meu_backup_db.modules (key, name, is_active)
       VALUES ('cardapio', 'Cardápio', TRUE), ('reservas', 'Reservas', TRUE)
       ON CONFLICT (key) DO NOTHING`,
    );
    const managed = await pool.query(
      `INSERT INTO meu_backup_db.organizations (slug, name, commercial_mode)
       VALUES ($1, 'Cliente Gerenciado', 'managed') RETURNING id`,
      [`managed-onb-${Date.now()}`],
    );
    const paid = await seedPaid(pool, `fase5-${Date.now()}@example.test`);
    const provisioned = await runProvisioning(pool, { subscriptionPublicId: paid.publicId });
    const opened = await readOnboarding(pool, paid.accountId);
    assert.equal(opened.available, true);
    assert.deepEqual(opened.flows.map((flow) => flow.flowKey), ['conta', 'cardapio']);

    await assert.rejects(
      () => completeStep(pool, paid.accountId, 'cardapio', 'publicacao', { published: true }),
      /passo_anterior_pendente/,
    );

    await completeStep(pool, paid.accountId, 'conta', 'conferir_nome', { tradeName: 'Casa do Onboarding' });
    await completeStep(pool, paid.accountId, 'cardapio', 'identidade', { displayName: 'Casa do Onboarding' });
    await completeStep(pool, paid.accountId, 'cardapio', 'categorias', {
      categories: [{ name: 'Bebidas', items: ['Chopp'] }],
    });
    await assert.rejects(
      () => completeStep(pool, paid.accountId, 'cardapio', 'precos', {
        items: [{ category: 'Bebidas', name: 'Chopp', priceCents: 12.5 }],
      }),
      /preco_invalido/,
    );
    await completeStep(pool, paid.accountId, 'cardapio', 'precos', {
      items: [{ category: 'Bebidas', name: 'Chopp', priceCents: 1800 }],
    });
    const published = await completeStep(pool, paid.accountId, 'cardapio', 'publicacao', { published: true });
    const menu = published.flows.find((flow) => flow.flowKey === 'cardapio');
    assert.equal(menu.steps.every((step) => step.status === 'done'), true);
    assert.equal(menu.steps.find((step) => step.stepKey === 'publicacao').payload.published, true);

    await pool.query(
      `INSERT INTO meu_backup_db.commercial_subscription_items
         (subscription_id, item_key, unit_cents, quantity, status)
       VALUES ($1,'reservas',45000,1,'active')`,
      [paid.subscriptionId],
    );
    await pool.query(
      `INSERT INTO meu_backup_db.commercial_grants
         (organization_id, module_key, establishment_id, is_enabled, source)
       VALUES ($1,'reservas',$2, TRUE, 'self_service_payment')`,
      [provisioned.organizationId, provisioned.establishmentId],
    );
    const expanded = await readOnboarding(pool, paid.accountId);
    assert.equal(expanded.flows.find((flow) => flow.flowKey === 'conta').steps[0].status, 'done');
    assert.equal(expanded.flows.find((flow) => flow.flowKey === 'cardapio').steps[0].status, 'done');
    assert.equal(expanded.flows.find((flow) => flow.flowKey === 'reservas').steps[0].status, 'pending');

    const other = await pool.query(
      `INSERT INTO meu_backup_db.commercial_accounts
         (full_name, email, phone, password_hash, terms_accepted_at, email_verified_at)
       VALUES ('Outro', $1, '11900000001', 'hash', now(), now()) RETURNING id`,
      [`fase5-outro-${Date.now()}@example.test`],
    );
    await assert.rejects(
      () => completeStep(pool, other.rows[0].id, 'cardapio', 'identidade', { displayName: 'Invasao' }),
      /onboarding_indisponivel/,
    );
    const managedSteps = await pool.query(
      `SELECT count(*)::int AS total FROM meu_backup_db.commercial_onboarding_steps WHERE organization_id = $1`,
      [managed.rows[0].id],
    );
    assert.equal(managedSteps.rows[0].total, 0);

    process.env.SAAS_SELF_SERVICE_ONBOARDING_ENABLED = 'off';
    const closed = await readOnboarding(pool, paid.accountId);
    assert.equal(closed.available, false);
  } finally {
    if (previous === undefined) delete process.env.SAAS_SELF_SERVICE_ONBOARDING_ENABLED;
    else process.env.SAAS_SELF_SERVICE_ONBOARDING_ENABLED = previous;
    await pool.end();
  }
});
