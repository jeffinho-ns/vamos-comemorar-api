'use strict';

const { isVersionedSelection, readStoredSelection } = require('./draftSelection');
const { priceDraft } = require('./draftPricing');
const { seedEstablishmentModules } = require('../billing/provisioningOperational');
const { seedHouseUsagePolicies } = require('./usagePolicy');

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

function storedChangeSelection(raw) {
  return readStoredSelection(raw);
}

function ignoreClientTotal(body) {
  const input = body && typeof body === 'object' ? { ...body } : {};
  delete input.totalCents;
  delete input.total_cents;
  return input;
}

function nextCycleAmountCents({ pendingAmountCents, currentAmountCents, hasPending }) {
  if (!hasPending) return Number(currentAmountCents);
  return Number(pendingAmountCents);
}

async function loadOrganizationId(client, accountId) {
  const linked = await client.query(
    `SELECT organization_id FROM meu_backup_db.commercial_identity_links WHERE account_id = $1 LIMIT 1`,
    [accountId],
  );
  if (linked.rows[0]) return linked.rows[0].organization_id;
  const run = await client.query(
    `SELECT r.organization_id
       FROM meu_backup_db.commercial_provisioning_runs r
       JOIN meu_backup_db.commercial_subscriptions s ON s.id = r.subscription_id
      WHERE s.account_id = $1
      ORDER BY r.id DESC LIMIT 1`,
    [accountId],
  );
  return run.rows[0] ? run.rows[0].organization_id : null;
}

async function syncGrant(client, { organizationId, establishmentId, moduleKey, enabled }) {
  if (!organizationId || !establishmentId) return;
  const updated = await client.query(
    `UPDATE meu_backup_db.commercial_grants
        SET is_enabled = $4
      WHERE organization_id = $1 AND establishment_id = $2 AND module_key = $3`,
    [organizationId, establishmentId, moduleKey, enabled],
  );
  if (!updated.rowCount && enabled) {
    await client.query(
      `INSERT INTO meu_backup_db.commercial_grants
         (organization_id, module_key, establishment_id, is_enabled, source)
       VALUES ($1,$2,$3, TRUE, 'self_service_payment')`,
      [organizationId, moduleKey, establishmentId],
    );
  }
}

async function applyVersionedHouses(client, { subscriptionId, accountId, priced }) {
  const organizationId = await loadOrganizationId(client, accountId);
  const current = await client.query(
    `SELECT establishment_ref, establishment_id, module_keys
       FROM meu_backup_db.commercial_subscription_houses
      WHERE subscription_id = $1`,
    [subscriptionId],
  );
  const wanted = new Set(priced.lines.map((line) => line.reference));
  for (const house of current.rows) {
    if (wanted.has(house.establishment_ref)) continue;
    await client.query(
      `UPDATE meu_backup_db.commercial_subscription_houses
          SET status = 'canceled' WHERE subscription_id = $1 AND establishment_ref = $2`,
      [subscriptionId, house.establishment_ref],
    );
    const previousModules = Array.isArray(house.module_keys) ? house.module_keys : [];
    for (const moduleKey of previousModules) {
      await syncGrant(client, {
        organizationId,
        establishmentId: house.establishment_id,
        moduleKey,
        enabled: false,
      });
    }
    await client.query(
      `UPDATE meu_backup_db.commercial_subscription_items
          SET status = 'canceled'
        WHERE subscription_id = $1 AND establishment_ref = $2`,
      [subscriptionId, house.establishment_ref],
    );
  }

  for (const house of priced.lines) {
    const existing = current.rows.find((row) => row.establishment_ref === house.reference);
    await client.query(
      `INSERT INTO meu_backup_db.commercial_subscription_houses
         (subscription_id, establishment_ref, package_key, offer_key, offer_version,
          module_keys, monthly_cents, discount_cents, establishment_id, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active')
       ON CONFLICT (subscription_id, establishment_ref) DO UPDATE
         SET package_key = EXCLUDED.package_key,
             offer_key = EXCLUDED.offer_key,
             offer_version = EXCLUDED.offer_version,
             module_keys = EXCLUDED.module_keys,
             monthly_cents = EXCLUDED.monthly_cents,
             discount_cents = EXCLUDED.discount_cents,
             status = 'active'`,
      [
        subscriptionId, house.reference, house.packageKey, house.offerKey, house.offerVersion,
        house.modules, house.monthlyCents, house.discountCents,
        existing ? existing.establishment_id : null,
      ],
    );
    const establishmentId = existing && existing.establishment_id;
    const previous = existing && Array.isArray(existing.module_keys) ? existing.module_keys : [];
    const nextModules = house.modules || [];
    if (establishmentId) {
      await seedEstablishmentModules(client, establishmentId, nextModules);
      for (const moduleKey of previous) {
        if (!nextModules.includes(moduleKey)) {
          await syncGrant(client, { organizationId, establishmentId, moduleKey, enabled: false });
        }
      }
      for (const moduleKey of nextModules) {
        await syncGrant(client, { organizationId, establishmentId, moduleKey, enabled: true });
      }
      if (organizationId) {
        await seedHouseUsagePolicies(client, {
          organizationId,
          establishmentId,
          moduleKeys: nextModules,
        });
      }
    }
    await client.query(
      `UPDATE meu_backup_db.commercial_subscription_items
          SET status = 'canceled'
        WHERE subscription_id = $1 AND establishment_ref = $2
          AND NOT (item_key = ANY($3::text[]))`,
      [subscriptionId, house.reference, nextModules],
    );
  }

  for (const line of priced.quoteLines) {
    const updated = await client.query(
      `UPDATE meu_backup_db.commercial_subscription_items
          SET unit_cents = $4, package_key = $5, offer_key = $6, offer_version = $7,
              discount_cents = $8, contracted_cents = $9, status = 'active'
        WHERE subscription_id = $1
          AND COALESCE(establishment_ref, '') = $2
          AND item_key = $3`,
      [
        subscriptionId, line.establishmentRef, line.itemKey, line.unitCents,
        line.packageKey, line.offerKey, line.offerVersion, line.discountCents, line.monthlyCents,
      ],
    );
    if (!updated.rowCount) {
      await client.query(
        `INSERT INTO meu_backup_db.commercial_subscription_items
           (subscription_id, item_key, unit_cents, quantity, status,
            establishment_ref, package_key, offer_key, offer_version, discount_cents, contracted_cents)
         VALUES ($1,$2,$3,$4,'active',$5,$6,$7,$8,$9,$10)`,
        [
          subscriptionId, line.itemKey, line.unitCents, line.quantity || 1,
          line.establishmentRef, line.packageKey, line.offerKey, line.offerVersion,
          line.discountCents, line.monthlyCents,
        ],
      );
    }
  }
}

async function applyLegacyKeys(client, { subscriptionId, priced }) {
  const keys = priced.lines.map((line) => line.itemKey);
  await client.query(
    `UPDATE meu_backup_db.commercial_subscription_items
        SET status = 'canceled'
      WHERE subscription_id = $1 AND NOT (item_key = ANY($2::text[]))`,
    [subscriptionId, keys],
  );
  for (const line of priced.lines) {
    const updated = await client.query(
      `UPDATE meu_backup_db.commercial_subscription_items
          SET unit_cents = $3, status = 'active'
        WHERE subscription_id = $1 AND item_key = $2 AND establishment_ref IS NULL`,
      [subscriptionId, line.itemKey, line.unitCents],
    );
    if (!updated.rowCount) {
      await client.query(
        `INSERT INTO meu_backup_db.commercial_subscription_items
           (subscription_id, item_key, unit_cents, quantity, status)
         VALUES ($1,$2,$3,$4,'active')`,
        [subscriptionId, line.itemKey, line.unitCents, line.quantity || 1],
      );
    }
  }
}

async function applyPendingChange(client, subscription) {
  const pending = await client.query(
    `SELECT id, requested_keys, amount_cents
       FROM meu_backup_db.commercial_change_requests
      WHERE subscription_id = $1 AND status = 'pending'
      ORDER BY id DESC
      LIMIT 1
      FOR UPDATE`,
    [subscription.id],
  );
  if (!pending.rows[0]) {
    return { applied: false, amountCents: Number(subscription.amount_cents) };
  }
  const selection = storedChangeSelection(pending.rows[0].requested_keys);
  const priced = await priceDraft(client, selection, 'contract');
  if (Number(priced.totalCents) !== Number(pending.rows[0].amount_cents)) {
    refuse(409, 'cotacao_desatualizada');
  }
  if (isVersionedSelection(selection)) {
    await applyVersionedHouses(client, {
      subscriptionId: subscription.id,
      accountId: subscription.account_id,
      priced,
    });
  } else {
    await applyLegacyKeys(client, { subscriptionId: subscription.id, priced });
  }
  await client.query(
    `UPDATE meu_backup_db.commercial_subscriptions SET amount_cents = $2 WHERE id = $1`,
    [subscription.id, priced.totalCents],
  );
  await client.query(
    `UPDATE meu_backup_db.commercial_change_requests
        SET status = 'applied', applied_at = now()
      WHERE id = $1 AND status = 'pending'`,
    [pending.rows[0].id],
  );
  await client.query(
    `UPDATE meu_backup_db.commercial_change_requests
        SET status = 'canceled'
      WHERE subscription_id = $1 AND status = 'pending' AND id <> $2`,
    [subscription.id, pending.rows[0].id],
  );
  return { applied: true, amountCents: priced.totalCents };
}

module.exports = {
  storedChangeSelection,
  ignoreClientTotal,
  nextCycleAmountCents,
  applyPendingChange,
};
