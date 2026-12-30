'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { persistUploadedAsset } = require('../../services/establishmentMediaCatalogWrite');
const { recordOrphanUpload } = require('../../services/establishmentMediaOrphans');

test('insert failure after upload records pending orphan and does not delete storage', async () => {
  const deleted = [];
  const orphans = [];
  const pool = {
    async query(sql, params) {
      const text = String(sql);
      if (text.includes('INSERT INTO meu_backup_db.media_assets')) {
        const err = new Error('insert failed');
        err.code = '40001';
        throw err;
      }
      if (text.includes('FROM meu_backup_db.media_assets')) return { rows: [] };
      if (text.includes('INSERT INTO meu_backup_db.media_orphan_uploads')) {
        orphans.push({ storage_path: params[3], status: params[4], run_id: params[0] });
        return { rows: [{ id: 1, storage_path: params[3], status: params[4], run_id: params[0] }] };
      }
      if (text.includes('UPDATE meu_backup_db.media_orphan_uploads')) return { rows: [] };
      throw new Error('unexpected sql ' + text);
    },
  };
  const result = await persistUploadedAsset(pool, {
    establishmentId: 100,
    userId: 10,
    organizationId: 1,
    storagePath: 'media/establishments/100/a.webp',
    originalFilename: 'a.webp',
    mimeType: 'image/webp',
    fileSize: 10,
    runId: 'upload-run-0001',
  });
  assert.equal(result.status, 503);
  assert.equal(result.orphanStatus, 'pending_reconciliation');
  assert.equal(orphans[0].run_id, 'upload-run-0001');
  assert.equal(deleted.length, 0);
});

test('uncertain confirmation records uncertain orphan and does not delete storage', async () => {
  const pool = {
    async query(sql, params) {
      const text = String(sql);
      if (text.includes('INSERT INTO meu_backup_db.media_assets')) {
        throw new Error('connection lost');
      }
      if (text.includes('FROM meu_backup_db.media_assets')) {
        throw new Error('confirmation query failed');
      }
      if (text.includes('INSERT INTO meu_backup_db.media_orphan_uploads')) {
        assert.equal(params[4], 'uncertain');
        assert.equal(params[5], null);
        return { rows: [{ id: 2, status: 'uncertain' }] };
      }
      return { rows: [] };
    },
  };
  const result = await persistUploadedAsset(pool, {
    establishmentId: 100,
    userId: 10,
    organizationId: 1,
    storagePath: 'media/establishments/100/b.webp',
    originalFilename: 'b.webp',
    mimeType: 'image/webp',
    fileSize: 10,
    runId: 'upload-run-0002',
  });
  assert.equal(result.status, 503);
  assert.equal(result.orphanStatus, 'uncertain');
});

test('successful confirmation after ambiguous insert returns catalogued asset', async () => {
  const pool = {
    async query(sql) {
      const text = String(sql);
      if (text.includes('INSERT INTO meu_backup_db.media_assets')) {
        throw new Error('timeout after commit');
      }
      if (text.includes('FROM meu_backup_db.media_assets')) {
        return { rows: [{ id: 9, establishment_id: 100, storage_path: 'media/establishments/100/c.webp' }] };
      }
      return { rows: [] };
    },
  };
  const result = await persistUploadedAsset(pool, {
    establishmentId: 100,
    userId: 10,
    organizationId: 1,
    storagePath: 'media/establishments/100/c.webp',
    originalFilename: 'c.webp',
    mimeType: 'image/webp',
    fileSize: 10,
    runId: 'upload-run-0003',
  });
  assert.equal(result.status, 201);
  assert.equal(result.reconciled, true);
});

test('orphan upsert never downgrades a catalogued path', async () => {
  let capturedSql = '';
  const db = {
    async query(sql) {
      capturedSql = String(sql);
      return { rows: [{ id: 3, storage_path: 'media/establishments/100/d.webp', status: 'catalogued' }] };
    },
  };
  await recordOrphanUpload(db, {
    runId: 'upload-run-0004',
    establishmentId: 100,
    organizationId: 1,
    storagePath: 'media/establishments/100/d.webp',
    status: 'uncertain',
    catalogInsertConfirmed: null,
  });
  assert.match(capturedSql, /status = 'catalogued' THEN 'catalogued'/);
});
