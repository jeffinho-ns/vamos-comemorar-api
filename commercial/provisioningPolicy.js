'use strict';

/**
 * Self-service não herda “null = todos os módulos” nem mesas de demonstração.
 * O contrato gerenciado permanece: null continua significando o comportamento atual.
 */

function resolveEnabledModules({ commercialMode, enabledModules, cardapioOnly = false }) {
  const explicit = Array.isArray(enabledModules)
    ? enabledModules.map((key) => String(key || '').trim()).filter(Boolean)
    : null;

  if (commercialMode !== 'self_service') {
    if (explicit && explicit.length) return { ok: true, keys: explicit, skipStarterTables: false };
    if (cardapioOnly) return { ok: true, keys: ['cardapio'], skipStarterTables: false };
    return { ok: true, keys: null, skipStarterTables: false };
  }

  const keys = explicit && explicit.length ? explicit : cardapioOnly ? ['cardapio'] : [];
  if (!keys.length) {
    return {
      ok: false,
      reason: 'Self-service exige a lista de módulos contratados.',
      keys: [],
      skipStarterTables: true,
    };
  }
  return { ok: true, keys, skipStarterTables: true };
}

module.exports = {
  resolveEnabledModules,
};
