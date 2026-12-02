'use strict';

/**
 * Impede que erros transitórios (pool Postgres, rede) matem o processo em produção.
 * Sem isso, um `await pool.connect()` fora de try/catch vira uncaught e o Render derruba a API.
 */

function isTransientDbError(err) {
  if (!err) return false;
  const msg = String(err.message || err);
  const code = err.code || err.errno || '';
  return (
    /timeout exceeded when trying to connect/i.test(msg) ||
    /Connection terminated/i.test(msg) ||
    /terminating connection/i.test(msg) ||
    /ECONNRESET/i.test(msg) ||
    /ECONNREFUSED/i.test(msg) ||
    /ETIMEDOUT/i.test(msg) ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET' ||
    code === '57P01' ||
    code === '53300'
  );
}

function installProcessGuards() {
  if (global.__agilizaiProcessGuardsInstalled) return;
  global.__agilizaiProcessGuardsInstalled = true;

  process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    if (isTransientDbError(err)) {
      console.error('[processGuards] unhandledRejection (DB transitório — processo segue):', err.message);
      return;
    }
    console.error('[processGuards] unhandledRejection:', err.stack || err.message || err);
  });

  process.on('uncaughtException', (err) => {
    if (isTransientDbError(err)) {
      console.error('[processGuards] uncaughtException (DB transitório — processo segue):', err.message);
      return;
    }
    console.error('[processGuards] uncaughtException:', err && err.stack ? err.stack : err);
    // Não encerra: em produção é preferível degradar a request a derrubar o atendimento inteiro.
  });
}

module.exports = {
  installProcessGuards,
  isTransientDbError,
};
