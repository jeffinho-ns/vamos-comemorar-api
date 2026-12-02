'use strict';

const { latestPayload, saveSnapshot } = require('../biJustino/snapshotStore');
const { readAction } = require('../biJustino/appsScriptClient');
const {
  JUSTINO_ESTABLISHMENT_ID,
  mapZigClientesPayload,
} = require('./birthdayContactMapper');

const SNAPSHOT_SOURCE = 'planilha:getZigClientes';
const DIRECT_SNAPSHOT_SOURCE = 'zig:direct-ingest';
const SNAPSHOT_ACTION = 'getZigClientes';
const MAX_INGEST_ITEMS = 5000;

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

async function ingestZigClientesItems(pool, rawPayload, options = {}) {
  const establishmentId = Number(options.establishmentId) || JUSTINO_ESTABLISHMENT_ID;
  const source = String(options.source || 'robo-zigpay-direct').trim().slice(0, 80) || 'robo-zigpay-direct';
  const rawList = Array.isArray(rawPayload?.items)
    ? rawPayload.items
    : Array.isArray(rawPayload?.rows)
      ? rawPayload.rows
      : Array.isArray(rawPayload)
        ? rawPayload
        : [];

  if (rawList.length === 0) {
    const err = new Error('Envie items[] com ao menos 1 cliente da Zig.');
    err.statusCode = 400;
    throw err;
  }
  if (rawList.length > MAX_INGEST_ITEMS) {
    const err = new Error(`Limite de ${MAX_INGEST_ITEMS} clientes por lote. Envie em blocos menores.`);
    err.statusCode = 400;
    throw err;
  }

  const { mapped, skipped } = mapZigClientesPayload(rawList, {
    establishmentId,
    tags: options.tags,
  });

  // Deduplica por waId no mesmo lote (prefere registro que tenha birthDate/nome preenchidos)
  const dedupedByWa = new Map();
  for (const contact of mapped) {
    const prev = dedupedByWa.get(contact.waId);
    if (!prev) {
      dedupedByWa.set(contact.waId, contact);
    } else {
      dedupedByWa.set(contact.waId, {
        ...prev,
        contactName: contact.contactName || prev.contactName,
        clientEmail: contact.clientEmail || prev.clientEmail,
        birthDate: contact.birthDate || prev.birthDate,
        tags: [...new Set([...prev.tags, ...contact.tags])],
      });
    }
  }
  const uniqueContacts = Array.from(dedupedByWa.values());

  let capturedAt = new Date().toISOString();
  if (options.saveSnapshot !== false) {
    try {
      const saved = await saveSnapshot(pool, {
        source: DIRECT_SNAPSHOT_SOURCE,
        action: 'ingestZigClientes',
        payload: {
          establishment_id: establishmentId,
          source,
          count: uniqueContacts.length,
          received: rawList.length,
        },
      });
      if (saved?.captured_at) capturedAt = saved.captured_at;
    } catch (snapErr) {
      console.warn('[zigClientesSync] snapshot direto falhou (seguindo upsert):', snapErr.message);
    }
  }

  const orgId = await resolveOrganizationId(pool, establishmentId);
  let imported = 0;
  let updated = 0;
  let withBirthDate = 0;

  for (const contact of uniqueContacts) {
    if (contact.birthDate) withBirthDate += 1;
    const row = await upsertZigContact(pool, contact, orgId);
    if (row?.inserted) imported += 1;
    else updated += 1;
  }

  return {
    ok: true,
    establishmentId,
    source,
    capturedAt,
    totalReceived: rawList.length,
    totalMapped: uniqueContacts.length,
    withBirthDate,
    imported,
    updated,
    skipped: skipped.length,
    skippedSamples: skipped.slice(0, 10),
  };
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
      const directSnap = await latestPayload(pool, DIRECT_SNAPSHOT_SOURCE).catch(() => null);
      if (directSnap?.captured_at) {
        return {
          ok: true,
          establishmentId,
          source: DIRECT_SNAPSHOT_SOURCE,
          capturedAt: directSnap.captured_at,
          totalMapped: Number(directSnap.payload?.count || 0),
          imported: 0,
          updated: 0,
          skipped: 0,
          message: 'Base Zig já sincronizada via envio direto do robô (sem Google Apps Script).',
        };
      }
      const error = new Error(
        'Nenhum envio da Zig recebido ainda. Rode o robô de clientes da Zig (envio direto para a API).'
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
  DIRECT_SNAPSHOT_SOURCE,
  SNAPSHOT_ACTION,
  MAX_INGEST_ITEMS,
  syncZigClientesToContacts,
  ingestZigClientesItems,
  upsertZigContact,
  fetchZigClientesFromAppsScript,
};
