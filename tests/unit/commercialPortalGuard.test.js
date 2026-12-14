'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertCommercialTestPool, assertIsolatedPool, assertStagingPool } = require('../../commercial/portalGuard');

function fakePool(connectionString, dbName, userName = 'saas_staging') {
  return {
    options: { connectionString },
    async query() {
      return { rows: [{ db: dbName, db_user: userName }] };
    },
  };
}

test('portal comercial permanece restrito ao Postgres isolado por padrão', async () => {
  const previous = process.env.SAAS_COMMERCIAL_DATABASE_MODE;
  delete process.env.SAAS_COMMERCIAL_DATABASE_MODE;
  try {
    await assertIsolatedPool(fakePool('postgres://saas_test:pw@127.0.0.1:54329/agilizai_saas_test', 'agilizai_saas_test', 'saas_test'));
    await assert.rejects(
      () => assertCommercialTestPool(fakePool('postgres://u:p@db.example.test:5432/agilizai_saas_staging', 'agilizai_saas_staging')),
      /não é um host local/,
    );
  } finally {
    if (previous === undefined) delete process.env.SAAS_COMMERCIAL_DATABASE_MODE;
    else process.env.SAAS_COMMERCIAL_DATABASE_MODE = previous;
  }
});

test('modo production ou desconhecido é sempre recusado pelo portal comercial', async () => {
  const previous = process.env.SAAS_COMMERCIAL_DATABASE_MODE;
  try {
    for (const mode of ['production', 'prod', 'unknown']) {
      process.env.SAAS_COMMERCIAL_DATABASE_MODE = mode;
      await assert.rejects(
        () => assertCommercialTestPool(fakePool('postgres://u:p@db.example.test:5432/agilizai_saas_staging', 'agilizai_saas_staging')),
        /Modo de banco comercial não autorizado/,
      );
    }
  } finally {
    if (previous === undefined) delete process.env.SAAS_COMMERCIAL_DATABASE_MODE;
    else process.env.SAAS_COMMERCIAL_DATABASE_MODE = previous;
  }
});

test('staging exige opt-in, hostname exato, database e usuário dedicados', async () => {
  const names = ['SAAS_COMMERCIAL_DATABASE_MODE', 'SAAS_COMMERCIAL_STAGING_ENABLED', 'SAAS_COMMERCIAL_STAGING_DATABASE_HOST'];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    process.env.SAAS_COMMERCIAL_DATABASE_MODE = 'staging';
    process.env.SAAS_COMMERCIAL_STAGING_ENABLED = 'off';
    process.env.SAAS_COMMERCIAL_STAGING_DATABASE_HOST = 'staging.example.test';
    const pool = fakePool('postgres://saas_staging:pw@staging.example.test:5432/agilizai_saas_staging', 'agilizai_saas_staging');
    await assert.rejects(() => assertCommercialTestPool(pool), /não autorizada/);

    process.env.SAAS_COMMERCIAL_STAGING_ENABLED = 'on';
    await assert.doesNotReject(() => assertCommercialTestPool(pool));
    await assert.rejects(
      () => assertStagingPool(fakePool('postgres://u:p@wrong.example.test:5432/agilizai_saas_staging', 'agilizai_saas_staging')),
      /Host não autorizado/,
    );
    await assert.rejects(
      () => assertStagingPool(fakePool('postgres://u:p@staging.example.test:5432/production', 'production')),
      /exige o banco agilizai_saas_staging/,
    );
    await assert.rejects(
      () => assertStagingPool(fakePool('postgres://u:p@staging.example.test:5432/agilizai_saas_staging', 'agilizai_saas_staging', 'postgres')),
      /usuário PostgreSQL dedicado/,
    );
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
