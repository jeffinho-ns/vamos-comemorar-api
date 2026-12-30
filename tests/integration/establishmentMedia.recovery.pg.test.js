'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { assertIsolatedDatabase } = require('../../scripts/saas/assert_isolated_database');
const {
  TEST_URL,
  prepareMediaSchema,
  seedMediaTenants,
} = require('../helpers/establishmentMediaPgHarness');
const {
  plan,
  collectRecoveryInputs,
  applyReadyAssets,
  hashPlan,
  beginRun,
  completeRun,
  rollbackRun,
  loadRun,
  loadRunAssets,
} = require('../../services/establishmentMediaRecovery');

async function withPool(t, fn) {
  assertIsolatedDatabase(TEST_URL, { MEDIA_TEST_DATABASE_URL: TEST_URL });
  const pool = new Pool({
    connectionString: TEST_URL,
    max: 2,
    options: '-c search_path=meu_backup_db,public',
  });
  try {
    await pool.query('SELECT 1');
    await prepareMediaSchema(pool);
    const migration = fs.readFileSync(
      path.join(__dirname, '../../migrations/2026-12-29_establishment_media_assets.sql'),
      'utf8'
    );
    await pool.query(migration);
    await pool.query(migration);
    await seedMediaTenants(pool);
    await fn(pool);
  } catch (err) {
    if (err && (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND')) {
      if (process.env.CI === 'true' || process.env.MEDIA_REQUIRE_PG === 'true') throw err;
      t.skip('Postgres descartavel 55432 indisponivel');
      return;
    }
    throw err;
  } finally {
    await pool.end();
  }
}

test('migration is idempotent and recovery ledger is transactional', async (t) => {
  await withPool(t, async (pool) => {
    const client = await pool.connect();
    try {
      await client.query('SET search_path TO meu_backup_db, public');
      const tables = await client.query(`
        SELECT to_regclass('meu_backup_db.media_recovery_runs') AS runs,
               to_regclass('meu_backup_db.media_orphan_uploads') AS orphans
      `);
      assert.ok(tables.rows[0].runs);
      assert.ok(tables.rows[0].orphans);

      const inventory = new Set([
        'cardapio/sitio.webp',
        'places/sitio-logo.webp',
        'events/sitio.webp',
      ]);
      await client.query('BEGIN');
      const { houses, refs, existing } = await collectRecoveryInputs(client);
      await client.query('ROLLBACK');
      const report = plan(houses, refs, inventory, existing, 'mock-bucket', null);
      const planHash = hashPlan({
        database: 'media_gallery_test',
        bucket: 'mock-bucket',
        ready: report.ready,
        pending: report.pending,
      });

      await client.query('BEGIN');
      await beginRun(client, {
        runId: 'media-recovery-beforecommit',
        database: 'media_gallery_test',
        bucket: 'mock-bucket',
        environment: 'staging',
        planHash,
      });
      await applyReadyAssets(client, report.ready.slice(0, 1), 'media-recovery-beforecommit');
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      assert.equal(await loadRun(client, 'media-recovery-beforecommit'), null);
      await client.query('ROLLBACK');

      const runId = 'media-recovery-aftercommit1';
      await client.query('BEGIN');
      await beginRun(client, {
        runId,
        database: 'media_gallery_test',
        bucket: 'mock-bucket',
        environment: 'staging',
        planHash,
      });
      const inserted = await applyReadyAssets(client, report.ready, runId);
      await completeRun(client, runId, inserted);
      await client.query('COMMIT');

      await client.query('BEGIN');
      const persisted = await loadRun(client, runId);
      assert.equal(persisted.status, 'committed');
      const ledger = await loadRunAssets(client, runId);
      assert.equal(ledger.length, inserted.length);
      await client.query('ROLLBACK');

      await client.query('BEGIN');
      await assert.rejects(() => beginRun(client, {
        runId,
        database: 'media_gallery_test',
        bucket: 'mock-bucket',
        environment: 'staging',
        planHash,
      }), /already used/);
      await client.query('ROLLBACK');

      await client.query('BEGIN');
      await assert.rejects(() => rollbackRun(client, {
        runId: 'media-recovery-wrongid01',
        database: 'media_gallery_test',
        bucket: 'mock-bucket',
      }), /not found/);
      await client.query('ROLLBACK');

      await client.query(`
        INSERT INTO media_assets (establishment_id, uploaded_by_user_id, storage_path, original_filename)
        VALUES (100, 10, 'media/establishments/100/client.webp', 'client.webp')
      `);

      await client.query('BEGIN');
      const rolled = await rollbackRun(client, {
        runId,
        database: 'media_gallery_test',
        bucket: 'mock-bucket',
      });
      await client.query('COMMIT');
      assert.ok(rolled.logicallyDeleted >= 0);

      const remainingClient = await client.query(
        `SELECT deleted_at FROM media_assets WHERE storage_path = 'media/establishments/100/client.webp'`
      );
      assert.equal(remainingClient.rows[0].deleted_at, null);

      if (inserted.length) {
        const deleted = await client.query(
          'SELECT deleted_at, uploaded_by_user_id FROM media_assets WHERE recovery_run_id = $1',
          [runId]
        );
        assert.ok(deleted.rows.every((row) => row.deleted_at));
        assert.ok(deleted.rows.every((row) => row.uploaded_by_user_id == null));
      }
    } finally {
      client.release();
    }
  });
});
