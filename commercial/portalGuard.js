'use strict';

const { assertIsolatedDatabase } = require('../scripts/saas/assert_isolated_database');

async function assertCommercialTestPool(pool) {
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

module.exports = { assertCommercialTestPool };
