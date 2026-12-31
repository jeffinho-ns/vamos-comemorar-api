'use strict';

const { escapeLikePattern } = require('./likePattern');

const MAX_SAFE_ASSET_ID = Number.MAX_SAFE_INTEGER;

function positiveAssetId(value) {
  if (!/^[1-9][0-9]*$/.test(String(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 && id <= MAX_SAFE_ASSET_ID ? id : null;
}

async function findActiveMediaAsset(pool, establishmentId, assetId) {
  const houseId = Number(establishmentId);
  const id = positiveAssetId(assetId);
  if (!Number.isSafeInteger(houseId) || houseId <= 0 || !id) return null;
  const result = await pool.query(
    `SELECT id, establishment_id, storage_path, original_filename, mime_type, file_size, created_at
       FROM meu_backup_db.media_assets
      WHERE establishment_id = $1 AND id = $2 AND deleted_at IS NULL
      LIMIT 1`,
    [houseId, id]
  );
  return result.rows[0] || null;
}

async function countMatching(pool, sql, params) {
  try {
    const result = await pool.query(sql, params);
    return Number(result.rows[0]?.count || 0);
  } catch (err) {
    if (err && (err.code === '42P01' || err.code === '42703')) return 0;
    throw err;
  }
}

function usageNeedles(storagePath) {
  const path = String(storagePath || '').trim();
  return {
    path,
    encoded: encodeURIComponent(path),
    likePath: escapeLikePattern(path),
    likeEncoded: escapeLikePattern(encodeURIComponent(path)),
  };
}

function houseScope(house = {}) {
  return {
    houseId: Number(house.id) || 0,
    barId: Number(house.legacy_bar_id) || 0,
    placeId: Number(house.legacy_place_id) || 0,
  };
}

async function countMediaAssetUsage(pool, storagePath, house) {
  const needles = usageNeedles(storagePath);
  const scope = houseScope(house);
  if (!needles.path) {
    return { items: 0, bars: 0, events: 0, places: 0, total: 0 };
  }
  const pathParams = [needles.path, needles.likePath, needles.likeEncoded];
  const items = await countMatching(
    pool,
    `SELECT COUNT(*)::int AS count
       FROM meu_backup_db.menu_items
      WHERE deleted_at IS NULL
        AND ($4 = 0 OR barid = $4)
        AND (imageurl = $1 OR imageurl LIKE '%' || $2 || '%' ESCAPE '\\'
             OR imageurl LIKE '%' || $3 || '%' ESCAPE '\\')`,
    [...pathParams, scope.barId]
  );
  const bars = await countMatching(
    pool,
    `SELECT COUNT(*)::int AS count
       FROM meu_backup_db.bars b
      WHERE ($2 = 0 OR b.id = $2)
        AND (strpos(to_jsonb(b)::text, $1) > 0
          OR strpos(to_jsonb(b)::text, $3) > 0)`,
    [needles.path, scope.barId, needles.encoded]
  );
  const events = await countMatching(
    pool,
    `SELECT COUNT(*)::int AS count
       FROM meu_backup_db.eventos
      WHERE ($4 = 0 OR id_place = $4)
        AND (imagem_do_evento = $1 OR imagem_do_combo = $1
         OR imagem_do_evento LIKE '%' || $2 || '%' ESCAPE '\\'
         OR imagem_do_combo LIKE '%' || $2 || '%' ESCAPE '\\'
         OR imagem_do_evento LIKE '%' || $3 || '%' ESCAPE '\\'
         OR imagem_do_combo LIKE '%' || $3 || '%' ESCAPE '\\')`,
    [...pathParams, scope.placeId]
  );
  const executive = await countMatching(
    pool,
    `SELECT COUNT(*)::int AS count
       FROM meu_backup_db.executive_events
      WHERE ($4 = 0 OR establishment_id = $4)
        AND (logo_url = $1 OR cover_image_url = $1
         OR logo_url LIKE '%' || $2 || '%' ESCAPE '\\'
         OR cover_image_url LIKE '%' || $2 || '%' ESCAPE '\\'
         OR logo_url LIKE '%' || $3 || '%' ESCAPE '\\'
         OR cover_image_url LIKE '%' || $3 || '%' ESCAPE '\\')`,
    [...pathParams, scope.houseId]
  );
  const places = await countMatching(
    pool,
    `SELECT COUNT(*)::int AS count
       FROM meu_backup_db.places
      WHERE ($4 = 0 OR id = $4)
        AND (logo = $1
         OR logo LIKE '%' || $2 || '%' ESCAPE '\\'
         OR logo LIKE '%' || $3 || '%' ESCAPE '\\')`,
    [...pathParams, scope.placeId]
  );
  const photos = await countMatching(
    pool,
    `SELECT COUNT(*)::int AS count
       FROM meu_backup_db.photos
      WHERE ($4 = 0 OR place_id = $4)
        AND (photo = $1 OR url = $1
         OR photo LIKE '%' || $2 || '%' ESCAPE '\\'
         OR url LIKE '%' || $2 || '%' ESCAPE '\\'
         OR photo LIKE '%' || $3 || '%' ESCAPE '\\'
         OR url LIKE '%' || $3 || '%' ESCAPE '\\')`,
    [...pathParams, scope.placeId]
  );
  const usage = {
    items,
    bars,
    events: events + executive,
    places: places + photos,
  };
  return { ...usage, total: usage.items + usage.bars + usage.events + usage.places };
}

async function logicallyDeleteMediaAsset(pool, establishmentId, assetId) {
  const houseId = Number(establishmentId);
  const id = positiveAssetId(assetId);
  if (!Number.isSafeInteger(houseId) || houseId <= 0 || !id) {
    return { status: 400, error: 'Imagem inválida.' };
  }
  const result = await pool.query(
    `UPDATE meu_backup_db.media_assets
        SET deleted_at = now()
      WHERE establishment_id = $1 AND id = $2 AND deleted_at IS NULL
      RETURNING id, establishment_id, storage_path`,
    [houseId, id]
  );
  if (!result.rows[0]) return { status: 404, error: 'Imagem não encontrada.' };
  return { status: 200, asset: result.rows[0] };
}

function usageMessage(usage) {
  return `Esta imagem está em uso (${usage.total}): ${usage.items} item(ns), ${usage.bars} bar(es), ${usage.events} evento(s), ${usage.places} local(is). Remova as referências antes de excluir.`;
}

async function deleteMediaAssetIfUnused(pool, house, assetId) {
  const houseId = Number(house && house.id);
  const id = positiveAssetId(assetId);
  if (!Number.isSafeInteger(houseId) || houseId <= 0 || !id) {
    return { status: 400, error: 'Imagem inválida.' };
  }
  const client = typeof pool.connect === 'function' ? await pool.connect() : pool;
  const shouldRelease = client !== pool;
  try {
    if (shouldRelease) await client.query('BEGIN');
    const locked = await client.query(
      `SELECT id, establishment_id, storage_path
         FROM meu_backup_db.media_assets
        WHERE establishment_id = $1 AND id = $2 AND deleted_at IS NULL
        FOR UPDATE`,
      [houseId, id]
    );
    if (!locked.rows[0]) {
      if (shouldRelease) await client.query('ROLLBACK');
      return { status: 404, error: 'Imagem não encontrada.' };
    }
    const usage = await countMediaAssetUsage(client, locked.rows[0].storage_path, house);
    if (usage.total > 0) {
      if (shouldRelease) await client.query('ROLLBACK');
      return { status: 409, error: usageMessage(usage), usage };
    }
    const deleted = await logicallyDeleteMediaAsset(client, houseId, id);
    if (shouldRelease) await client.query(deleted.status === 200 ? 'COMMIT' : 'ROLLBACK');
    return deleted;
  } catch (err) {
    if (shouldRelease) {
      try { await client.query('ROLLBACK'); } catch (_) { /* conexão já encerrada */ }
    }
    throw err;
  } finally {
    if (shouldRelease) client.release();
  }
}

module.exports = {
  positiveAssetId,
  findActiveMediaAsset,
  countMediaAssetUsage,
  logicallyDeleteMediaAsset,
  deleteMediaAssetIfUnused,
};
