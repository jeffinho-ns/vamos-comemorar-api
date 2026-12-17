'use strict';

const { assertIsolatedDatabase } = require('../scripts/saas/assert_isolated_database');

function databaseMode() {
  return String(process.env.SAAS_COMMERCIAL_DATABASE_MODE || 'isolated').trim().toLowerCase();
}

async function assertIsolatedPool(pool) {
  const connectionString = pool && pool.options && pool.options.connectionString;
  assertIsolatedDatabase(connectionString, {});
  const parsed = new URL(connectionString);
  if (parsed.hostname !== '127.0.0.1' || parsed.port !== '54329') {
    throw new Error('Porta do portal comercial não é a do Postgres isolado.');
  }
  if (parsed.pathname !== '/agilizai_saas_test') {
    throw new Error('Banco do portal comercial não é o de teste.');
  }
  const identity = await pool.query('SELECT current_database() AS db, current_user AS db_user');
  if (identity.rows[0].db !== 'agilizai_saas_test' || identity.rows[0].db_user !== 'saas_test') {
    throw new Error('Sessão do portal não está no banco de teste.');
  }
}

async function assertStagingPool(pool) {
  if (String(process.env.SAAS_COMMERCIAL_STAGING_ENABLED || '').trim().toLowerCase() !== 'on') {
    throw new Error('Homologação comercial não autorizada.');
  }

  const connectionString = pool && pool.options && pool.options.connectionString;
  const expectedHost = String(process.env.SAAS_COMMERCIAL_STAGING_DATABASE_HOST || '').trim().toLowerCase();
  if (!connectionString || !expectedHost) {
    throw new Error('Banco de homologação não configurado.');
  }

  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch (_) {
    throw new Error('URL do banco de homologação inválida.');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('Protocolo do banco de homologação inválido.');
  }
  if (parsed.hostname.toLowerCase() !== expectedHost) {
    throw new Error('Host não autorizado para homologação comercial.');
  }
  if (parsed.pathname !== '/agilizai_saas_staging') {
    throw new Error('Portal comercial exige o banco agilizai_saas_staging.');
  }

  const identity = await pool.query('SELECT current_database() AS db, current_user AS db_user');
  if (!identity.rows[0] || identity.rows[0].db !== 'agilizai_saas_staging') {
    throw new Error('Sessão não está no banco de homologação autorizado.');
  }
  if (identity.rows[0].db_user !== 'saas_staging') {
    throw new Error('Homologação exige usuário PostgreSQL dedicado saas_staging.');
  }
}

async function assertProductionPool(pool) {
  const prodEnabled = String(process.env.SAAS_COMMERCIAL_PRODUCTION_ENABLED || '').trim().toLowerCase() === 'on';
  const mpLive = String(process.env.MERCADO_PAGO_SAAS_LIVE || '').trim().toLowerCase() === 'on';
  if (!prodEnabled || !mpLive) {
    throw new Error('Modo de banco comercial não autorizado. Produção permanece bloqueada.');
  }
  await pool.query('SELECT 1');
}

async function assertCommercialTestPool(pool) {
  const mode = databaseMode();
  if (mode === 'isolated') return assertIsolatedPool(pool);
  if (mode === 'staging') return assertStagingPool(pool);
  if (mode === 'production') return assertProductionPool(pool);
  throw new Error('Modo de banco comercial não autorizado. Produção permanece bloqueada.');
}

module.exports = { assertCommercialTestPool, assertIsolatedPool, assertStagingPool, assertProductionPool };
