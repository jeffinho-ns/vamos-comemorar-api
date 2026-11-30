'use strict';

const { latestPayload, saveSnapshot } = require('../biJustino/snapshotStore');
const { readAction } = require('../biJustino/appsScriptClient');
const {
  JUSTINO_ESTABLISHMENT_ID,
  mapZigClientesPayload,
} = require('./birthdayContactMapper');

const SNAPSHOT_SOURCE = 'planilha:getZigClientes';
const SNAPSHOT_ACTION = 'getZigClientes';

async function resolveOrganizationId(pool, establishmentId) {
  const placeId = Number(establishmentId);
  if (!Number.isFinite(placeId) || placeId <= 0) return null;
  const r = await pool.query(
    `SELECT organization_id
       FROM meu_backup_db.establishments
      WHERE legacy_place_id = $1 OR legacy_bar_id = $1
      ORDER BY CASE WHEN legacy_place_id = $1 THEN 0 ELSE 1 END
      LIMIT 1`,
    [placeId]
  );
  const org = Number(r.rows[0]?.organization_id);
  return Number.isFinite(org) && org > 0 ? org : null;
}

/**
 * Upsert de contato Zig sem forçar marketing_opt_in.
 * Mescla tags; preserva birth_date se a linha nova vier sem data.
 */
async function upsertZigContact(pool, contact, orgId) {
  const r = await pool.query(
    `INSERT INTO whatsapp_contacts (
       wa_id, contact_name, client_email, birth_date, last_establishment_id,
       marketing_opt_in, tags, last_seen_at, updated_at, organization_id, source_channel
     )
     VALUES ($1, $2, $3, $4::date, $5, FALSE, $6::text[], NOW(), NOW(), $7, 'WHATSAPP')
     ON CONFLICT (wa_id) DO UPDATE SET
       contact_name = COALESCE(EXCLUDED.contact_name, whatsapp_contacts.contact_name),
       client_email = COALESCE(EXCLUDED.client_email, whatsapp_contacts.client_email),
       birth_date = COALESCE(EXCLUDED.birth_date, whatsapp_contacts.birth_date),
       last_establishment_id = COALESCE(EXCLUDED.last_establishment_id, whatsapp_contacts.last_establishment_id),
       organization_id = COALESCE(whatsapp_contacts.organization_id, EXCLUDED.organization_id),
       tags = (
         SELECT ARRAY(
           SELECT DISTINCT unnest(
             COALESCE(whatsapp_contacts.tags, '{}')::text[] || COALESCE(EXCLUDED.tags, '{}')::text[]
           )
         )
       ),
       updated_at = NOW()
     RETURNING id, (xmax = 0) AS inserted`,
    [
      contact.waId,
      contact.contactName,
      contact.clientEmail,
      contact.birthDate,
      contact.lastEstablishmentId,
      contact.tags,
      orgId,
    ]
  );
  return r.rows[0];
}

async function fetchZigClientesFromAppsScript(env = process.env) {
  const payload = await readAction(SNAPSHOT_ACTION, env);
  return payload;
}

async function syncZigClientesToContacts(pool, options = {}) {
  const establishmentId = Number(options.establishmentId) || JUSTINO_ESTABLISHMENT_ID;
  const refreshFromAppsScript = options.refreshFromAppsScript !== false;

  let payload = null;
  let capturedAt = null;

  if (refreshFromAppsScript) {
    try {
      payload = await fetchZigClientesFromAppsScript(options.env || process.env);
      const saved = await saveSnapshot(pool, {
        source: SNAPSHOT_SOURCE,
        action: SNAPSHOT_ACTION,
        payload: payload || {},
      });
      capturedAt = saved?.captured_at || null;
    } catch (err) {
      console.warn(
        `[zigClientesSync] Apps Script indisponível (${err.message}); tentando último snapshot.`
      );
    }
  }

  if (!payload) {
    const snap = await latestPayload(pool, SNAPSHOT_SOURCE);
    if (!snap?.payload) {
      const error = new Error(
        'Nenhum snapshot de getZigClientes. Publique a ação no Apps Script e rode o robô/sync.'
      );
      error.statusCode = 404;
      throw error;
    }
    payload = snap.payload;
    capturedAt = snap.captured_at;
  }

  const { mapped, skipped } = mapZigClientesPayload(payload, { establishmentId });
  const orgId = await resolveOrganizationId(pool, establishmentId);

  let imported = 0;
  let updated = 0;
  for (const contact of mapped) {
    const row = await upsertZigContact(pool, contact, orgId);
    if (row?.inserted) imported += 1;
    else updated += 1;
  }

  return {
    ok: true,
    establishmentId,
    capturedAt,
    totalMapped: mapped.length,
    imported,
    updated,
    skipped: skipped.length,
    skippedSamples: skipped.slice(0, 10),
  };
}

module.exports = {
  SNAPSHOT_SOURCE,
  SNAPSHOT_ACTION,
  syncZigClientesToContacts,
  upsertZigContact,
  fetchZigClientesFromAppsScript,
};
