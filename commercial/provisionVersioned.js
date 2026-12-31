'use strict';

const { provisionOperationalEstablishment, seedEstablishmentModules, normalizeEstablishmentSlug } = require('../billing/provisioningOperational');
const { seedHouseUsagePolicies } = require('./usagePolicy');

const COMMERCIAL_MODULES = Object.freeze([
  ['cardapio', 'Cardápio'],
  ['reservas', 'Reservas'],
  ['eventos', 'Eventos'],
  ['checkin', 'Check-in'],
  ['promoters', 'Promoters'],
  ['cortesias', 'Cortesias'],
  ['whatsapp', 'WhatsApp'],
  ['sol', 'SOL'],
  ['campanhas', 'Campanhas'],
]);

async function ensureCommercialModules(client) {
  for (const [key, name] of COMMERCIAL_MODULES) {
    await client.query(
      `INSERT INTO meu_backup_db.modules (key, name, is_active)
       VALUES ($1, $2, TRUE)
       ON CONFLICT (key) DO NOTHING`,
      [key, name],
    );
  }
}

async function loadContractedHouses(client, subscriptionId) {
  const houses = await client.query(
    `SELECT establishment_ref, package_key, offer_key, offer_version, module_keys, monthly_cents, discount_cents, establishment_id
       FROM meu_backup_db.commercial_subscription_houses
      WHERE subscription_id = $1
      ORDER BY id`,
    [subscriptionId],
  );
  return houses.rows;
}

async function findExistingHouse(client, organizationId, reference, publicId) {
  const slug = `${normalizeEstablishmentSlug(reference).slice(0, 90) || 'est'}-${String(publicId).slice(0, 8)}`;
  const found = await client.query(
    `SELECT id FROM meu_backup_db.establishments WHERE organization_id = $1 AND slug = $2`,
    [organizationId, slug],
  );
  return { slug, establishmentId: found.rows[0] ? found.rows[0].id : null };
}

async function createHouse(client, { organizationId, organizationName, reference, publicId }) {
  const existing = await findExistingHouse(client, organizationId, reference, publicId);
  if (existing.establishmentId) return existing;
  const org = { id: organizationId, name: organizationName };
  const legacy = await client.query(
    `SELECT to_regclass('meu_backup_db.places') AS places, to_regclass('meu_backup_db.bars') AS bars,
            to_regclass('public.places') AS public_places, to_regclass('public.bars') AS public_bars`,
  );
  const hasOperationalTables = (legacy.rows[0].places && legacy.rows[0].bars)
    || (legacy.rows[0].public_places && legacy.rows[0].public_bars);
  if (hasOperationalTables) {
    const operational = await provisionOperationalEstablishment(client, {
      org,
      slug: existing.slug,
      establishmentName: reference,
      skipOperationalSeeds: true,
    });
    return { slug: existing.slug, establishmentId: operational.establishmentId };
  }
  const created = await client.query(
    `INSERT INTO meu_backup_db.establishments (organization_id, slug, name, status, config)
     VALUES ($1,$2,$3,'active','{}'::jsonb)
     RETURNING id`,
    [organizationId, existing.slug, reference],
  );
  return { slug: existing.slug, establishmentId: created.rows[0].id };
}

async function grantHouseModules(client, { organizationId, establishmentId, moduleKeys }) {
  await seedEstablishmentModules(client, establishmentId, moduleKeys);
  for (const key of moduleKeys) {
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
}

async function provisionContractedHouses(client, {
  runId, organizationId, organizationName, subscriptionId, publicId,
}) {
  await ensureCommercialModules(client);
  const contracted = await loadContractedHouses(client, subscriptionId);
  if (!contracted.length) return null;
  const establishments = [];
  for (const house of contracted) {
    const created = await createHouse(client, {
      organizationId,
      organizationName,
      reference: house.establishment_ref,
      publicId,
    });
    const modules = Array.isArray(house.module_keys) ? house.module_keys : [];
    await grantHouseModules(client, {
      organizationId,
      establishmentId: created.establishmentId,
      moduleKeys: modules,
    });
    await seedHouseUsagePolicies(client, {
      organizationId,
      establishmentId: created.establishmentId,
      moduleKeys: modules,
    });
    await client.query(
      `UPDATE meu_backup_db.commercial_subscription_houses
          SET establishment_id = $3
        WHERE subscription_id = $1 AND establishment_ref = $2`,
      [subscriptionId, house.establishment_ref, created.establishmentId],
    );
    await client.query(
      `INSERT INTO meu_backup_db.commercial_provisioning_houses
         (run_id, establishment_ref, establishment_id, module_keys)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (run_id, establishment_ref) DO UPDATE
         SET establishment_id = EXCLUDED.establishment_id, module_keys = EXCLUDED.module_keys`,
      [runId, house.establishment_ref, created.establishmentId, modules],
    );
    establishments.push({
      reference: house.establishment_ref,
      establishmentId: created.establishmentId,
      modules,
      packageKey: house.package_key,
    });
  }
  return establishments;
}

module.exports = {
  loadContractedHouses,
  provisionContractedHouses,
  ensureCommercialModules,
};
