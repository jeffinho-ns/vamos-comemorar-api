'use strict';

/**
 * Cache curto em memória por instância de pool + deduplicação de promises em voo.
 *
 * Usar WeakMap(pool -> Map) garante:
 * 1) Em produção (pool singleton), evita repetir 10–18 queries de permissões/escopo
 *    a cada poll de 4s–20s ou abertura simultânea de abas.
 * 2) Em testes unitários (cada teste cria um mock de pool), nunca vaza estado entre testes.
 */

const poolCaches = new WeakMap();
let cacheGeneration = 1;

const DEFAULT_SCOPE_TTL_MS = Math.max(
  Number(process.env.TENANT_SCOPE_CACHE_TTL_MS || 30000),
  0
);
const MAX_ENTRIES_PER_POOL = 500;

function getPoolMap(pool) {
  if (!pool || (typeof pool !== 'object' && typeof pool !== 'function')) {
    return null;
  }
  let record = poolCaches.get(pool);
  if (!record || record.generation !== cacheGeneration) {
    record = { generation: cacheGeneration, entries: new Map() };
    poolCaches.set(pool, record);
  }
  return record.entries;
}

async function cachedByPool(pool, namespace, rawKey, loader, ttlMs = DEFAULT_SCOPE_TTL_MS) {
  if (!rawKey || ttlMs <= 0) {
    return loader();
  }
  const map = getPoolMap(pool);
  if (!map) {
    return loader();
  }

  const fullKey = `${namespace}:${process.env.SAAS_MODE || ''}:${rawKey}`;
  const now = Date.now();
  const existing = map.get(fullKey);

  if (existing) {
    if (existing.inFlight) {
      return existing.inFlight;
    }
    if (existing.expiresAt > now) {
      return existing.value;
    }
    map.delete(fullKey);
  }

  if (map.size >= MAX_ENTRIES_PER_POOL) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }

  const inFlight = Promise.resolve()
    .then(loader)
    .then((value) => {
      map.set(fullKey, { value, expiresAt: Date.now() + ttlMs, inFlight: null });
      return value;
    })
    .catch((err) => {
      map.delete(fullKey);
      throw err;
    });

  map.set(fullKey, { value: undefined, expiresAt: 0, inFlight });
  return inFlight;
}

function invalidateScopeCaches() {
  cacheGeneration += 1;
}

function buildUserCacheKey(user) {
  if (!user || !user.id) return null;
  return [
    user.id,
    String(user.role || '').toLowerCase(),
    String(user.email || '').toLowerCase(),
    user.is_super_admin === true ? 'sa1' : 'sa0',
    user.organization_id ?? '',
    user.active_organization_id ?? '',
  ].join('|');
}

module.exports = {
  cachedByPool,
  invalidateScopeCaches,
  buildUserCacheKey,
};
