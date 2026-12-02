const { createHash } = require('crypto');

const sessionChains = new Map();

function hashSessionKey(sessionKey) {
  const digest = createHash('sha256').update(String(sessionKey)).digest();
  return digest.readInt32BE(0);
}

function enqueueSessionTask(sessionKey, task) {
  const key = String(sessionKey || '').trim();
  if (!key) {
    return task();
  }

  const previous = sessionChains.get(key) || Promise.resolve();
  const current = previous
    .catch(() => undefined)
    .then(() => task());

  sessionChains.set(key, current);

  return current.finally(() => {
    if (sessionChains.get(key) === current) {
      sessionChains.delete(key);
    }
  });
}

/**
 * Serializa processamento por sessão (wa_id) no processo Node via fila em memória.
 *
 * IMPORTANTE (Produção / PG_POOL_MAX=12):
 * Por padrão NÃO seguramos `pool.connect()` + `pg_advisory_lock` durante todo o turno,
 * porque o turno aguarda chamadas externas longas (OpenAI gpt-5.5 2s–15s + Meta/Wame)
 * e faz `pool.query()` internamente — reter 1 conexão por conversa causava auto-deadlock
 * esgotando o pool em picos de WhatsApp.
 *
 * Para ambientes multi-instância com pool amplo, `CONVERSATION_PG_ADVISORY_LOCK=true`
 * reativa o advisory lock de sessão no PostgreSQL.
 */
const TASK_SAFETY_TIMEOUT_MS = Math.max(
  Number(process.env.CONVERSATION_LOCK_TASK_TIMEOUT_MS || 60000),
  10000
);

function withSafetyTimeout(promiseFactory, key) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`[conversationLock] timeout de segurança atingido para sessão ${key}`));
    }, TASK_SAFETY_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
  });

  return Promise.race([Promise.resolve().then(promiseFactory), timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function withConversationLock(pool, sessionKey, task) {
  const key = String(sessionKey || '').trim();
  if (!key) {
    return task();
  }

  const usePgAdvisoryLock = process.env.CONVERSATION_PG_ADVISORY_LOCK === 'true' && pool;

  return enqueueSessionTask(key, async () => {
    if (!usePgAdvisoryLock) {
      return withSafetyTimeout(() => task(null), key);
    }

    let client;
    const lockKey = hashSessionKey(key);
    try {
      client = await pool.connect();
      await client.query('SELECT pg_advisory_lock($1)', [lockKey]);
      return await withSafetyTimeout(() => task(client), key);
    } finally {
      if (client) {
        try {
          await client.query('SELECT pg_advisory_unlock($1)', [lockKey]);
        } catch (unlockError) {
          console.warn('[conversationLock] falha ao liberar advisory lock:', unlockError.message);
        }
        client.release();
      }
    }
  });
}

module.exports = {
  withConversationLock,
};
