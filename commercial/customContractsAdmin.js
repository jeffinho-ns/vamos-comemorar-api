'use strict';

const { PACKAGES } = require('./approvedPricingPolicy');
const { priceDraftSelection } = require('./versionedQuote');
const { recordCommercialAudit } = require('./commercialAudit');

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

async function listCommercialContracts(pool) {
  const subscriptions = await pool.query(
    `SELECT s.id, s.public_id, s.account_id, s.status, s.amount_cents, s.currency,
            COALESCE(json_agg(json_build_object(
              'establishment_ref', h.establishment_ref,
              'package_key', h.package_key,
              'offer_key', h.offer_key,
              'offer_version', h.offer_version,
              'module_keys', h.module_keys,
              'contracted_cents', h.monthly_cents,
              'establishment_id', h.establishment_id,
              'status', COALESCE(h.status, 'active')
            ) ORDER BY h.id) FILTER (WHERE h.id IS NOT NULL), '[]'::json) AS houses
       FROM meu_backup_db.commercial_subscriptions s
       LEFT JOIN meu_backup_db.commercial_subscription_houses h ON h.subscription_id = s.id
      GROUP BY s.id
      ORDER BY s.id DESC`,
  );
  let custom = { rows: [] };
  try {
    custom = await pool.query(
      `SELECT id, organization_id, account_id, subscription_id, status,
              contracted_cents, currency, houses, reason, created_at
         FROM meu_backup_db.commercial_custom_contracts
        ORDER BY id DESC`,
    );
  } catch (error) {
    if (!error || error.code !== '42P01') throw error;
  }
  return {
    subscriptions: subscriptions.rows.map((row) => ({
      ...row,
      contracted_cents: row.amount_cents,
    })),
    customContracts: custom.rows.map((row) => {
      const houses = Array.isArray(row.houses) ? row.houses : [];
      const first = houses[0] || {};
      return {
        ...row,
        offer_key: first.offer_key || first.package_key || null,
        establishment_id: first.establishment_id || null,
        amount_cents: row.contracted_cents,
      };
    }),
  };
}

async function snapshotSubscription(pool, subscriptionId) {
  const sub = await pool.query(
    `SELECT id, account_id, amount_cents, currency FROM meu_backup_db.commercial_subscriptions WHERE id = $1`,
    [subscriptionId],
  );
  if (!sub.rows[0]) refuse(404, 'assinatura_ausente');
  const houses = await pool.query(
    `SELECT establishment_ref, package_key, offer_key, offer_version, module_keys, monthly_cents, establishment_id
       FROM meu_backup_db.commercial_subscription_houses WHERE subscription_id = $1`,
    [subscriptionId],
  );
  return { subscription: sub.rows[0], houses: houses.rows };
}

async function createCustomContract(pool, body, actor, meta = {}) {
  const input = body || {};
  const reason = String(input.reason || '').trim();
  if (!reason) refuse(400, 'motivo_obrigatorio');
  let houses = [];
  let contractedCents = 0;
  let subscriptionId = input.subscriptionId || input.subscription_id || null;
  let accountId = input.accountId || input.account_id || null;
  const organizationId = input.organizationId || input.organization_id || null;

  if (subscriptionId) {
    const snapshot = await snapshotSubscription(pool, Number(subscriptionId));
    houses = snapshot.houses;
    contractedCents = Number(snapshot.subscription.amount_cents);
    accountId = snapshot.subscription.account_id;
    subscriptionId = snapshot.subscription.id;
  } else if (Array.isArray(input.houses) && input.houses.length) {
    const priced = await priceDraftSelection(pool, {
      establishments: input.houses.map((house) => ({
        reference: house.establishmentRef || house.establishment_ref || house.reference,
        packageKey: house.packageKey || house.package_key,
        modules: house.modules || house.moduleKeys || house.module_keys,
      })),
    });
    houses = priced.lines.map((line) => ({
      establishment_ref: line.reference,
      package_key: line.packageKey,
      offer_key: line.offerKey,
      offer_version: line.offerVersion,
      module_keys: line.modules,
      monthly_cents: line.monthlyCents,
    }));
    contractedCents = priced.totalCents;
  } else if (input.offerKey || input.offer_key) {
    const offerKey = String(input.offerKey || input.offer_key).trim();
    const amountCents = Number(input.amountCents !== undefined ? input.amountCents : input.amount_cents);
    if (!organizationId) refuse(400, 'contrato_invalido');
    if (!Number.isInteger(amountCents) || amountCents < 0) refuse(400, 'valor_invalido');
    const latest = await pool.query(
      `SELECT offer_key, version, module_keys
         FROM meu_backup_db.commercial_offer_versions
        WHERE offer_key = $1
        ORDER BY version DESC
        LIMIT 1`,
      [offerKey],
    );
    if (!latest.rows[0]) refuse(400, 'oferta_invalida');
    const establishmentId = input.establishmentId || input.establishment_id || null;
    if (establishmentId) {
      const house = await pool.query(
        `SELECT id, organization_id FROM meu_backup_db.establishments WHERE id = $1`,
        [Number(establishmentId)],
      );
      if (!house.rows[0] || Number(house.rows[0].organization_id) !== Number(organizationId)) {
        refuse(403, 'casa_fora_da_organizacao');
      }
    }
    houses = [{
      establishment_id: establishmentId ? Number(establishmentId) : null,
      establishment_ref: establishmentId ? String(establishmentId) : 'contrato',
      package_key: Object.hasOwn(PACKAGES, offerKey) ? offerKey : null,
      offer_key: latest.rows[0].offer_key,
      offer_version: latest.rows[0].version,
      module_keys: latest.rows[0].module_keys,
      monthly_cents: amountCents,
    }];
    contractedCents = amountCents;
  } else {
    refuse(400, 'contrato_invalido');
  }

  const before = subscriptionId
    ? await pool.query(
      `SELECT amount_cents FROM meu_backup_db.commercial_subscriptions WHERE id = $1`,
      [subscriptionId],
    )
    : { rows: [] };

  const inserted = await pool.query(
    `INSERT INTO meu_backup_db.commercial_custom_contracts
       (organization_id, account_id, subscription_id, contracted_cents, houses, reason, created_by)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7)
     RETURNING id, organization_id, account_id, subscription_id, status,
               contracted_cents, currency, houses, reason, created_at`,
    [
      organizationId ? Number(organizationId) : null,
      accountId ? Number(accountId) : null,
      subscriptionId ? Number(subscriptionId) : null,
      contractedCents,
      JSON.stringify(houses),
      reason,
      actor && actor.id ? actor.id : null,
    ],
  );

  // Auditoria gravada ANTES da guarda de integridade para garantir rastreabilidade
  // mesmo que a verificação pós-INSERT detecte uma mudança concorrente em amount_cents.
  await recordCommercialAudit(pool, {
    actionType: 'commercial_contract',
    resourceId: inserted.rows[0].id,
    reason,
    extra: { contractedCents, subscriptionId, houses: houses.length },
    actor,
    method: meta.method,
    url: meta.url,
  });

  if (subscriptionId && before.rows[0]) {
    const after = await pool.query(
      `SELECT amount_cents FROM meu_backup_db.commercial_subscriptions WHERE id = $1`,
      [subscriptionId],
    );
    if (!after.rows[0] || Number(after.rows[0].amount_cents) !== Number(before.rows[0].amount_cents)) {
      refuse(500, 'mensalidade_alterada');
    }
  }

  return inserted.rows[0];
}

async function listCommercialSubscriptions(pool) {
  const { rows } = await pool.query(
    `SELECT s.id, s.public_id, s.account_id, s.status, s.amount_cents, s.currency,
            s.current_period_end, a.email
       FROM meu_backup_db.commercial_subscriptions s
       JOIN meu_backup_db.commercial_accounts a ON a.id = s.account_id
      ORDER BY s.id DESC`,
  );
  const active = rows.filter((row) => row.status === 'active');
  const pastDue = rows.filter((row) => row.status === 'past_due');
  const mrrCents = active.reduce((sum, row) => sum + Number(row.amount_cents || 0), 0);
  return {
    subscriptions: rows,
    pastDue,
    mrrCents,
    activeCount: active.length,
    pastDueCount: pastDue.length,
  };
}

module.exports = {
  listCommercialContracts,
  createCustomContract,
  listCommercialSubscriptions,
};
