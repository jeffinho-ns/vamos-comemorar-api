'use strict';

const { IMAGE } = require('./establishmentMediaNormalize');

const DEFAULT_PREFIXES = [
  'cardapio/',
  'events/',
  'cardapio-agilizaiapp/',
  'media/establishments/',
  'places/',
  'executive-events/',
];

function requireInventoryEnv(env = process.env) {
  if (env.MEDIA_INVENTORY_MODE === 'mock') {
    return { mode: 'mock', bucket: env.MEDIA_INVENTORY_BUCKET || 'mock-bucket' };
  }
  const bucket = env.MEDIA_INVENTORY_BUCKET;
  const expected = env.MEDIA_INVENTORY_BUCKET_NAME || bucket;
  const email = env.MEDIA_INVENTORY_CLIENT_EMAIL;
  const key = env.MEDIA_INVENTORY_PRIVATE_KEY;
  const projectId = env.MEDIA_INVENTORY_PROJECT_ID;
  if (!bucket || !expected || !email || !key || !projectId) {
    throw new Error(
      'Inventário Firebase exige MEDIA_INVENTORY_MODE=mock ou identidade Storage Object Viewer ' +
      '(MEDIA_INVENTORY_PROJECT_ID, MEDIA_INVENTORY_CLIENT_EMAIL, MEDIA_INVENTORY_PRIVATE_KEY, MEDIA_INVENTORY_BUCKET).'
    );
  }
  if (bucket !== expected) throw new Error('Bucket de inventário divergente.');
  return { mode: 'live', bucket, email, key, projectId };
}

function createMockBucket(objects, bucketName = 'mock-bucket') {
  const names = [...objects];
  return {
    name: bucketName,
    async getFiles(options = {}) {
      const prefix = options.prefix || '';
      const maxResults = options.maxResults || 1000;
      const start = options.pageToken ? Number(options.pageToken) : 0;
      const filtered = names.filter((name) => name.startsWith(prefix)).sort();
      const slice = filtered.slice(start, start + maxResults);
      const nextIndex = start + slice.length;
      const next = nextIndex < filtered.length ? { pageToken: String(nextIndex) } : null;
      return [slice.map((name) => ({ name })), next];
    },
  };
}

async function listBucketObjects(bucket, { prefixes = DEFAULT_PREFIXES, pageSize = 500 } = {}) {
  const objects = [];
  for (const prefix of prefixes) {
    let options = { prefix, autoPaginate: false, maxResults: pageSize };
    while (options) {
      const [files, next] = await bucket.getFiles(options);
      for (const file of files) {
        if (file && file.name && IMAGE.test(file.name)) objects.push(file.name);
      }
      options = next && next.pageToken ? { ...options, pageToken: next.pageToken } : null;
    }
  }
  return objects;
}

function createLiveBucket(config) {
  const admin = require('firebase-admin');
  const appName = 'media-inventory-readonly';
  const existing = admin.apps.find((app) => app && app.name === appName);
  const app = existing || admin.initializeApp({
    credential: admin.credential.cert({
      projectId: config.projectId,
      clientEmail: config.email,
      privateKey: String(config.key).replace(/\\n/g, '\n'),
    }),
    storageBucket: config.bucket,
  }, appName);
  return app.storage().bucket(config.bucket);
}

async function inventoryStorage(env = process.env, mockObjects = []) {
  const config = requireInventoryEnv(env);
  const bucket = config.mode === 'mock' ? createMockBucket(mockObjects, config.bucket) : createLiveBucket(config);
  if (bucket.name !== config.bucket) throw new Error('Bucket resolvido divergente.');
  const objects = await listBucketObjects(bucket);
  return { mode: config.mode, bucket: config.bucket, objects, count: objects.length };
}

module.exports = {
  DEFAULT_PREFIXES,
  requireInventoryEnv,
  createMockBucket,
  listBucketObjects,
  inventoryStorage,
};
