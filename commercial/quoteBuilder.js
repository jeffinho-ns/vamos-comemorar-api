'use strict';

const { resolveSelection } = require('./dependencyResolver');
const { loadCatalog } = require('./catalogQuery');

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

async function priceSelection(pool, keys, mode) {
  const catalog = await loadCatalog(pool, mode === 'demonstration' ? 'demonstration' : 'contract');
  const byKey = new Map(catalog.map((item) => [item.key, item]));
  const unique = [...new Set(keys || [])];
  if (!unique.length) refuse(400, 'selecao_vazia');

  for (const key of unique) {
    const item = byKey.get(key);
    if (!item) refuse(403, 'modulo_nao_contratavel');
    if (!item.selectable) refuse(409, 'modulo_indisponivel');
    if (!item.price) refuse(409, 'preco_ausente');
  }

  const dependencies = catalog.flatMap((item) => item.dependencies.map((edge) => ({
    itemKey: item.key,
    dependsOnKey: edge.dependsOnKey,
    kind: edge.kind,
    alternativeGroup: edge.alternativeGroup,
  })));
  const resolved = resolveSelection(unique, dependencies);
  if (!resolved.ok) refuse(409, 'dependencia_nao_resolvida');

  const lines = unique.map((key) => {
    const item = byKey.get(key);
    return {
      itemKey: key,
      name: item.name,
      priceVersionId: item.price.priceVersionId,
      currency: item.price.currency,
      interval: item.price.interval,
      quantity: 1,
      unitCents: item.price.unitCents,
      totalCents: item.price.unitCents,
    };
  });
  const totalCents = lines.reduce((sum, line) => sum + line.totalCents, 0);
  return { lines, totalCents, currency: 'BRL', interval: 'month' };
}

module.exports = { priceSelection };
