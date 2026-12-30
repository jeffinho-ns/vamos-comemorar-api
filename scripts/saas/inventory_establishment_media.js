'use strict';

/**
 * Inventário READ-ONLY do bucket.
 * Não baixa objetos, não altera metadata, não gera token público e não apaga/move.
 */

const fs = require('node:fs');
const { inventoryStorage, requireInventoryEnv } = require('../../services/establishmentMediaInventory');

async function main() {
  const env = process.env;
  requireInventoryEnv(env);
  let mockObjects = [];
  if (env.MEDIA_INVENTORY_MODE === 'mock' && env.MEDIA_MOCK_INVENTORY_FILE) {
    const parsed = JSON.parse(fs.readFileSync(env.MEDIA_MOCK_INVENTORY_FILE, 'utf8'));
    mockObjects = Array.isArray(parsed) ? parsed : parsed.objects || [];
  }
  const report = await inventoryStorage(env, mockObjects);
  console.log(JSON.stringify({
    mode: 'inventory_read_only',
    storageMode: report.mode,
    bucket: report.bucket,
    count: report.count,
    objects: report.objects,
  }, null, 2));
}

module.exports = { requireInventoryEnv };
if (require.main === module) {
  main().catch((err) => {
    console.error('Inventory failed:', err.message);
    process.exitCode = 1;
  });
}
