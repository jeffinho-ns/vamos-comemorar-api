'use strict';

function isMissingRelation(err) {
  return Boolean(err && (err.code === '42P01' || err.code === '42703'));
}

async function recordOrphanUpload(db, {
  runId,
  establishmentId,
  organizationId,
  storagePath,
  status,
  catalogInsertConfirmed,
}) {
  try {
    const result = await db.query(
      `INSERT INTO meu_backup_db.media_orphan_uploads
         (run_id, establishment_id, organization_id, storage_path, status, firebase_uploaded, catalog_insert_confirmed)
       VALUES ($1, $2, $3, $4, $5, TRUE, $6)
       ON CONFLICT (storage_path) DO UPDATE
         SET status = CASE
               WHEN meu_backup_db.media_orphan_uploads.status = 'catalogued' THEN 'catalogued'
               ELSE EXCLUDED.status
             END,
             catalog_insert_confirmed = CASE
               WHEN meu_backup_db.media_orphan_uploads.status = 'catalogued' THEN TRUE
               ELSE EXCLUDED.catalog_insert_confirmed
             END,
             run_id = COALESCE(meu_backup_db.media_orphan_uploads.run_id, EXCLUDED.run_id)
       RETURNING id, storage_path, status, run_id`,
      [runId, establishmentId, organizationId || null, storagePath, status, catalogInsertConfirmed]
    );
    return result.rows[0] || null;
  } catch (err) {
    if (isMissingRelation(err)) return null;
    throw err;
  }
}

async function listOrphanUploads(db, { status } = {}) {
  try {
    const sql = status
      ? `SELECT id, run_id, establishment_id, organization_id, storage_path, status,
                firebase_uploaded, catalog_insert_confirmed, created_at
           FROM meu_backup_db.media_orphan_uploads
          WHERE status = $1
          ORDER BY id`
      : `SELECT id, run_id, establishment_id, organization_id, storage_path, status,
                firebase_uploaded, catalog_insert_confirmed, created_at
           FROM meu_backup_db.media_orphan_uploads
          ORDER BY id`;
    const result = await db.query(sql, status ? [status] : []);
    return result.rows;
  } catch (err) {
    if (isMissingRelation(err)) return [];
    throw err;
  }
}

async function confirmCataloguedOrphan(db, storagePath) {
  try {
    await db.query(
      `UPDATE meu_backup_db.media_orphan_uploads
          SET status = 'catalogued',
              catalog_insert_confirmed = TRUE
        WHERE storage_path = $1
          AND status IN ('uncertain', 'pending_reconciliation')`,
      [storagePath]
    );
  } catch (err) {
    if (!isMissingRelation(err)) throw err;
  }
}

module.exports = {
  recordOrphanUpload,
  listOrphanUploads,
  confirmCataloguedOrphan,
};
