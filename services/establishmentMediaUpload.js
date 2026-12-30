'use strict';

const {
  resolveActorBarIds,
  actorCanAccessOperationalId,
} = require('./establishmentMediaLegacyGuard');
const { resolveActorScope, loadActorHouses } = require('../tenancy/orgIsolation');
const {
  normalizeSharedMediaFolder,
  establishmentIdFromMediaFolder,
} = require('./establishmentMediaFolders');

async function unlinkQuiet(filePath, fsPromises) {
  if (!filePath) return;
  try {
    await fsPromises.unlink(filePath);
  } catch (_) {
    /* arquivo temporário */
  }
}

async function resolveLegacyUploadTarget(pool, req) {
  const folder = req.body.folder || 'cardapio-agilizaiapp';
  const safeFolder = normalizeSharedMediaFolder(folder);
  if (!safeFolder) {
    return { status: 400, error: 'Pasta de upload não permitida para o acervo compartilhado.' };
  }

  const folderEstablishmentId = establishmentIdFromMediaFolder(safeFolder);
  if (folderEstablishmentId && !(await actorCanAccessOperationalId(pool, req, folderEstablishmentId))) {
    return { status: 403, error: 'Acesso negado ao estabelecimento.' };
  }

  const entityRaw = req.body.entityId;
  let entityId = null;
  if (entityRaw != null && String(entityRaw).trim() !== '') {
    entityId = Number(entityRaw);
    if (!Number.isFinite(entityId) || entityId <= 0 || !(await actorCanAccessOperationalId(pool, req, entityId))) {
      return { status: 403, error: 'entityId fora do escopo do ator.' };
    }
  }

  const mediaScope = await resolveActorBarIds(pool, req.user);
  let organizationId = req.tenant?.primaryOrganizationId
    || (mediaScope.organizationIds && mediaScope.organizationIds[0])
    || null;
  let barId = null;

  if (entityId) {
    try {
      const houses = await loadActorHouses(pool, await resolveActorScope(pool, req.user));
      const matches = (houses || []).filter((house) =>
        [house.id, house.legacy_place_id, house.legacy_bar_id].map(Number).includes(entityId),
      );
      if (matches.length === 1) {
        organizationId = organizationId || matches[0].organization_id || null;
        const mappedBar = Number(matches[0].legacy_bar_id);
        barId = Number.isFinite(mappedBar) && mappedBar > 0 ? mappedBar : entityId;
      }
    } catch (_) {
      /* schema incompleto */
    }
    if (barId == null && Array.isArray(mediaScope.barIds) && mediaScope.barIds.includes(entityId)) {
      barId = entityId;
    }
  } else {
    try {
      const seed = Array.isArray(mediaScope.barIds) ? mediaScope.barIds : [];
      if (seed.length) {
        const houses = await pool.query(
          `SELECT DISTINCT legacy_bar_id
             FROM meu_backup_db.establishments
            WHERE legacy_bar_id IS NOT NULL
              AND (legacy_bar_id = ANY($1::int[]) OR legacy_place_id = ANY($1::int[]) OR id = ANY($1::int[]))`,
          [seed]
        );
        if (houses.rows.length === 1) barId = Number(houses.rows[0].legacy_bar_id);
      }
    } catch (_) {
      /* schema incompleto */
    }
  }

  return { status: 200, safeFolder, entityId, organizationId, barId };
}

async function insertCardapioImage(pool, imageData, organizationId, barId) {
  try {
    return await pool.query(
      `INSERT INTO cardapio_images (filename, original_name, file_size, mime_type, url, type, entity_id, entity_type, organization_id, bar_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [
        imageData.filename,
        imageData.originalName,
        imageData.fileSize,
        imageData.mimeType,
        imageData.url,
        imageData.type,
        imageData.entityId,
        imageData.entityType,
        organizationId,
        barId,
      ]
    );
  } catch (insertErr) {
    if (!insertErr || insertErr.code !== '42703') throw insertErr;
    return pool.query(
      `INSERT INTO cardapio_images (filename, original_name, file_size, mime_type, url, type, entity_id, entity_type)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [
        imageData.filename,
        imageData.originalName,
        imageData.fileSize,
        imageData.mimeType,
        imageData.url,
        imageData.type,
        imageData.entityId,
        imageData.entityType,
      ]
    );
  }
}

module.exports = {
  unlinkQuiet,
  resolveLegacyUploadTarget,
  insertCardapioImage,
};
