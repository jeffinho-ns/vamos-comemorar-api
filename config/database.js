'use strict';

const { Pool } = require('pg');
const { requireDatabaseUrl } = require('./resolveDatabaseUrl');

const connectionString = requireDatabaseUrl();
const isLocalDatabase = /localhost|127\.0\.0\.1/i.test(connectionString);

// Pool moderado: 20+ conexões + coletor pesado piorava contenção no Postgres.
const poolMax = Math.min(
  Math.max(Number(process.env.PG_POOL_MAX || 16), 5),
  25
);
const poolConnectTimeout = Math.min(
  Math.max(Number(process.env.PG_POOL_CONNECTION_TIMEOUT_MS || 15000), 5000),
  30000
);

const pool = new Pool({
  connectionString,
  max: poolMax,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: poolConnectTimeout,
  allowExitOnIdle: false,
  ssl: !isLocalDatabase ? { rejectUnauthorized: false } : false,
  options:
    '-c search_path=meu_backup_db,public -c timezone=America/Sao_Paulo',
});

pool.on('error', (err) => {
  // Cliente ocioso morrendo não pode virar crash do processo.
  console.error('[pg-pool] erro em cliente idle:', err && err.message ? err.message : err);
});

console.log(
  `[pg-pool] max=${poolMax} connectionTimeoutMs=${poolConnectTimeout}`
);

const { wrapPoolWithTenantRls } = require('../tenancy/poolRlsWrap');
wrapPoolWithTenantRls(pool);

module.exports = pool;
