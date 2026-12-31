'use strict';

const { assertCommercialTestPool } = require('./portalGuard');
const { provisionOperationalEstablishment, seedEstablishmentModules, normalizeEstablishmentSlug } = require('../billing/provisioningOperational');

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

function appendStep(steps, name, status) {
  return [...(Array.isArray(steps) ? steps : []), { name, status, at: new Date().toISOString() }];
}

async function loadEligible(client, subscriptionPublicId) {
  const found = await client.query(
    `SELECT s.id, s.public_id, s.status AS subscription_status, s.account_id, s.amount_cents, s.currency,
            c.provider, d.status AS draft_status, b.establishment_name,
            inv.status AS invoice_status, inv.cycle,
            p.status AS payment_status, p.amount_cents AS payment_amount, trim(p.currency) AS payment_currency,
            p.id AS payment_id
       FROM meu_backup_db.commercial_subscriptions s
       JOIN meu_backup_db.commercial_checkouts c ON c.id = s.checkout_id
       JOIN meu_backup_db.commercial_drafts d ON d.id = c.draft_id
       JOIN meu_backup_db.commercial_invoices inv ON inv.subscription_id = s.id AND inv.cycle = 1
       JOIN meu_backup_db.commercial_payments p ON p.invoice_id = inv.id
       LEFT JOIN meu_backup_db.commercial_businesses b ON b.account_id = s.account_id
      WHERE s.public_id = $1
      ORDER BY p.id DESC
      LIMIT 1
      FOR UPDATE OF s`,
    [subscriptionPublicId],
  );
  return found.rows[0] || null;
}

function eligibilityFailure(row) {
  if (!row) return 'assinatura_ausente';
  if (row.provider !== 'mock' && row.provider !== 'mercadopago') return 'provedor_nao_isolado';
  if (!row.establishment_name) return 'empresa_ausente';
  if (row.draft_status !== 'awaiting_provisioning') return 'jornada_nao_elegivel';
  if (row.subscription_status !== 'active') return 'assinatura_nao_ativa';
  if (row.invoice_status !== 'paid' || Number(row.cycle) !== 1) return 'fatura_nao_paga';
  if (row.payment_status !== 'approved') return 'pagamento_nao_aprovado';
  if (Number(row.payment_amount) !== Number(row.amount_cents)) return 'valor_divergente';
  if (String(row.payment_currency || '').trim() !== String(row.currency || '').trim()) return 'moeda_divergente';
  return null;
}

async function hasBlockingDispute(client, paymentId) {
  const found = await client.query(
    `SELECT 1 FROM meu_backup_db.commercial_disputes
      WHERE payment_id = $1 AND status IN ('opened', 'lost') LIMIT 1`,
    [paymentId],
  );
  return Boolean(found.rows[0]);
}

async function saveRun(client, runId, patch) {
  const current = await client.query(
    `SELECT steps FROM meu_backup_db.commercial_provisioning_runs WHERE id = $1`,
    [runId],
  );
  const steps = appendStep(current.rows[0].steps, patch.step, patch.stepStatus);
  await client.query(
    `UPDATE meu_backup_db.commercial_provisioning_runs
        SET status = $2, organization_id = COALESCE($3, organization_id),
            establishment_id = COALESCE($4, establishment_id),
            last_error = $5, steps = $6::jsonb, updated_at = now()
      WHERE id = $1`,
    [runId, patch.status, patch.organizationId || null, patch.establishmentId || null, patch.error || null, JSON.stringify(steps)],
  );
}

async function runProvisioning(pool, input) {
  await assertCommercialTestPool(pool);
  if (input && input.allowProduction === true) refuse(403, 'producao_proibida');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL search_path TO meu_backup_db, public');
    const row = await loadEligible(client, input.subscriptionPublicId);
    const failure = eligibilityFailure(row);
    if (failure === 'assinatura_ausente') refuse(404, failure);
    if (failure || await hasBlockingDispute(client, row.payment_id)) {
      await client.query('ROLLBACK');
      return recordBlocked(pool, input.subscriptionPublicId, failure || 'contestacao_aberta');
    }
    const inserted = await client.query(
      `INSERT INTO meu_backup_db.commercial_provisioning_runs
         (subscription_id, account_id, status, environment, payment_provider)
       VALUES ($1,$2,'processing','isolated',$3)
       ON CONFLICT (subscription_id) DO NOTHING
       RETURNING id`,
      [row.id, row.account_id, row.provider],
    );
    const locked = await client.query(
      `SELECT id, status, organization_id, establishment_id, attempts
         FROM meu_backup_db.commercial_provisioning_runs
        WHERE subscription_id = $1 FOR UPDATE`,
      [row.id],
    );
    const run = locked.rows[0];
    if (run.status === 'completed') {
      let establishments;
      try {
        const housed = await client.query(
          `SELECT establishment_ref AS reference, establishment_id AS "establishmentId", module_keys AS modules
             FROM meu_backup_db.commercial_provisioning_houses WHERE run_id = $1 ORDER BY id`,
          [run.id],
        );
        if (housed.rows.length) establishments = housed.rows;
      } catch (error) {
        if (!error || error.code !== '42P01') throw error;
      }
      await client.query('COMMIT');
      return {
        status: 'completed', reused: true, organizationId: run.organization_id,
        establishmentId: run.establishment_id, establishments,
      };
    }
    if (run.status === 'canceled') {
      await client.query('COMMIT');
      return { status: 'canceled', reused: true };
    }
    await client.query(
      `UPDATE meu_backup_db.commercial_provisioning_runs
          SET status = 'processing', attempts = attempts + 1, updated_at = now()
        WHERE id = $1`,
      [run.id],
    );
    let organizationId = run.organization_id;
    if (!organizationId) {
      const slug = normalizeEstablishmentSlug(`self-service-${row.public_id}`).slice(0, 120);
      const created = await client.query(
        `INSERT INTO meu_backup_db.organizations (slug, name, status, saas_enabled, commercial_mode)
         VALUES ($1,$2,'active', TRUE, 'self_service')
         ON CONFLICT (slug) DO NOTHING
         RETURNING id`,
        [slug, row.establishment_name],
      );
      const existing = created.rows[0] || (await client.query(
        `SELECT id FROM meu_backup_db.organizations WHERE slug = $1`,
        [slug],
      )).rows[0];
      organizationId = existing.id;
      await saveRun(client, run.id, { status: 'processing', step: 'organization', stepStatus: 'completed', organizationId });
    }
    let establishmentId = run.establishment_id;
    const { loadContractedHouses, provisionContractedHouses } = require('./provisionVersioned');
    let contractedHouses = [];
    try {
      contractedHouses = await loadContractedHouses(client, row.id);
    } catch (error) {
      if (!error || error.code !== '42P01') throw error;
    }
    if (!establishmentId && !contractedHouses.length) {
      const org = { id: organizationId, name: row.establishment_name };
      const slug = `${normalizeEstablishmentSlug(row.establishment_name).slice(0, 90) || 'est'}-${String(row.public_id).slice(0, 8)}`;
      const legacy = await client.query(
        `SELECT to_regclass('public.places') AS places, to_regclass('public.bars') AS bars`,
      );
      if (legacy.rows[0].places && legacy.rows[0].bars) {
        const operational = await provisionOperationalEstablishment(client, {
          org,
          slug,
          establishmentName: row.establishment_name,
          skipOperationalSeeds: true,
        });
        establishmentId = operational.establishmentId;
      } else {
        const createdEst = await client.query(
          `INSERT INTO meu_backup_db.establishments (organization_id, slug, name, status, config)
           VALUES ($1,$2,$3,'active','{}'::jsonb)
           RETURNING id`,
          [organizationId, slug, row.establishment_name],
        );
        establishmentId = createdEst.rows[0].id;
      }
      await saveRun(client, run.id, {
        status: 'processing', step: 'establishment', stepStatus: 'completed', organizationId, establishmentId,
      });
    }
    await client.query(
      `INSERT INTO meu_backup_db.commercial_identity_links (account_id, organization_id, link_kind)
       VALUES ($1,$2,'owner_explicit')
       ON CONFLICT (account_id, organization_id) DO NOTHING`,
      [row.account_id, organizationId],
    );
    if (input.beforeGrants) await input.beforeGrants(client);
    const fresh = await loadEligible(client, input.subscriptionPublicId);
    const lateFailure = eligibilityFailure(fresh) || (await hasBlockingDispute(client, fresh.payment_id) ? 'contestacao_aberta' : null);
    if (lateFailure) {
      await saveRun(client, run.id, { status: 'blocked', step: 'entitlements', stepStatus: 'blocked', organizationId, establishmentId, error: lateFailure });
      await client.query('COMMIT');
      return { status: 'blocked', reason: lateFailure, organizationId, establishmentId, reused: !inserted.rows[0] };
    }
    if (contractedHouses.length) {
      const establishments = await provisionContractedHouses(client, {
        runId: run.id,
        organizationId,
        organizationName: row.establishment_name,
        subscriptionId: row.id,
        publicId: row.public_id,
      });
      const first = establishments[0];
      await saveRun(client, run.id, {
        status: 'completed', step: 'entitlements', stepStatus: 'completed',
        organizationId, establishmentId: first.establishmentId,
      });
      await client.query('COMMIT');
      return {
        status: 'completed',
        organizationId,
        establishmentId: first.establishmentId,
        establishments,
        modules: [...new Set(establishments.flatMap((house) => house.modules))],
        reused: !inserted.rows[0],
      };
    }
    const items = await client.query(
      `SELECT item_key, unit_cents FROM meu_backup_db.commercial_subscription_items WHERE subscription_id = $1`,
      [row.id],
    );
    const keys = items.rows.map((item) => item.item_key);
    if (!keys.length) refuse(409, 'modulos_ausentes');
    await seedEstablishmentModules(client, establishmentId, keys);
    for (const key of keys) {
      await client.query(
        `INSERT INTO meu_backup_db.commercial_grants
           (organization_id, module_key, establishment_id, is_enabled, source)
         VALUES ($1,$2,$3, TRUE, 'self_service_payment')
         ON CONFLICT DO NOTHING`,
        [organizationId, key, establishmentId],
      );
      await client.query(
        `INSERT INTO meu_backup_db.subscription_items
           (organization_id, catalog_item_id, status)
         SELECT $1, id, 'active' FROM meu_backup_db.commercial_catalog_items WHERE key = $2
         ON CONFLICT (organization_id, catalog_item_id) DO NOTHING`,
        [organizationId, key],
      );
    }
    await saveRun(client, run.id, { status: 'completed', step: 'entitlements', stepStatus: 'completed', organizationId, establishmentId });
    await client.query('COMMIT');
    return { status: 'completed', organizationId, establishmentId, modules: keys, reused: !inserted.rows[0] };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* já encerrada */ }
    throw error;
  } finally {
    client.release();
  }
}

async function recordBlocked(pool, subscriptionPublicId, reason) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const sub = await client.query(
      `SELECT id, account_id FROM meu_backup_db.commercial_subscriptions WHERE public_id = $1`,
      [subscriptionPublicId],
    );
    if (!sub.rows[0]) refuse(404, 'assinatura_ausente');
    const checkout = await client.query(
      `SELECT c.provider FROM meu_backup_db.commercial_checkouts c
         JOIN meu_backup_db.commercial_subscriptions s ON s.checkout_id = c.id
        WHERE s.id = $1`,
      [sub.rows[0].id],
    );
    await client.query(
      `INSERT INTO meu_backup_db.commercial_provisioning_runs
         (subscription_id, account_id, status, environment, payment_provider, last_error)
       VALUES ($1,$2,'blocked','isolated',$3,$4)
       ON CONFLICT (subscription_id) DO UPDATE
         SET status = 'blocked', last_error = EXCLUDED.last_error, updated_at = now()`,
      [sub.rows[0].id, sub.rows[0].account_id, checkout.rows[0] ? checkout.rows[0].provider : 'mock', reason],
    );
    await client.query('COMMIT');
    return { status: 'blocked', reason };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* já encerrada */ }
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { runProvisioning, eligibilityFailure };
