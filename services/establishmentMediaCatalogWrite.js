'use strict';

const { recordOrphanUpload, confirmCataloguedOrphan } = require('./establishmentMediaOrphans');

async function findActiveAsset(pool, establishmentId, storagePath) {
  const result = await pool.query(
    `SELECT id, establishment_id, storage_path, original_filename, mime_type, file_size, created_at
       FROM meu_backup_db.media_assets
      WHERE establishment_id = $1
        AND storage_path = $2
        AND deleted_at IS NULL
      LIMIT 1`,
    [establishmentId, storagePath]
  );
  return result.rows[0] || null;
}

async function persistUploadedAsset(pool, {
  establishmentId,
  userId,
  organizationId,
  storagePath,
  originalFilename,
  mimeType,
  fileSize,
  runId,
}) {
  try {
    const result = await pool.query(
      `INSERT INTO meu_backup_db.media_assets
        (establishment_id, uploaded_by_user_id, storage_path, original_filename, mime_type, file_size)
        VALUES ($1,$2,$3,$4,$5,$6)
        RETURNING id, establishment_id, storage_path, original_filename, mime_type, file_size, created_at`,
      [establishmentId, userId, storagePath, originalFilename, mimeType, fileSize]
    );
    try {
      await confirmCataloguedOrphan(pool, storagePath);
    } catch (_) {
      /* tabela de órfãos ainda pode não existir */
    }
    return { status: 201, asset: result.rows[0] };
  } catch (err) {
    let confirmed = null;
    let existing = null;
    try {
      existing = await findActiveAsset(pool, establishmentId, storagePath);
      confirmed = Boolean(existing);
    } catch (_) {
      confirmed = null;
    }
    if (existing) {
      return { status: 201, asset: existing, reconciled: true };
    }
    const orphanStatus = confirmed === false ? 'pending_reconciliation' : 'uncertain';
    try {
      await recordOrphanUpload(pool, {
        runId: runId || ('upload-' + Date.now()),
        establishmentId,
        organizationId,
        storagePath,
        status: orphanStatus,
        catalogInsertConfirmed: confirmed,
      });
    } catch (recordErr) {
      console.error('[media] orphan record failed', storagePath, recordErr && recordErr.message);
    }
    console.error('[media] upload catalog failed', storagePath, err && err.message, { orphanStatus });
    return {
      status: 503,
      error: 'Não foi possível confirmar o cadastro da imagem.',
      orphanStatus,
    };
  }
}

module.exports = {
  persistUploadedAsset,
  findActiveAsset,
};
