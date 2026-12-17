'use strict';

const { DEPENDENCY_KINDS } = require('./catalogDefinition');

const EDGE_KINDS = new Set(['required', 'addon', 'alternative']);

function validateCatalogGraph(items, dependencies) {
  const keys = new Set((items || []).map((entry) => entry.key));
  if (keys.size !== (items || []).length) {
    throw new Error('Catálogo com identificador duplicado.');
  }

  for (const edge of dependencies || []) {
    if (!DEPENDENCY_KINDS.includes(edge.kind)) {
      throw new Error(`Tipo de dependência inválido: ${edge.kind}`);
    }
    if (!keys.has(edge.itemKey) || !keys.has(edge.dependsOnKey)) {
      throw new Error('Dependência aponta para item inexistente.');
    }
    if (edge.itemKey === edge.dependsOnKey) {
      throw new Error(`Dependência circular trivial em ${edge.itemKey}.`);
    }
  }

  const adjacency = new Map();
  for (const edge of dependencies || []) {
    if (!EDGE_KINDS.has(edge.kind)) continue;
    if (!adjacency.has(edge.itemKey)) adjacency.set(edge.itemKey, []);
    adjacency.get(edge.itemKey).push(edge.dependsOnKey);
  }

  const color = new Map();
  function visit(node, trail) {
    const state = color.get(node) || 0;
    if (state === 1) {
      throw new Error(`Dependência circular: ${trail.concat(node).join(' -> ')}`);
    }
    if (state === 2) return;
    color.set(node, 1);
    for (const next of adjacency.get(node) || []) visit(next, trail.concat(node));
    color.set(node, 2);
  }

  for (const key of keys) visit(key, []);
  return { ok: true, items: keys.size, dependencies: (dependencies || []).length };
}

/**
 * Valida uma seleção explícita. Não acrescenta item pago que o cliente não escolheu.
 */
function resolveSelection(selectedKeys, dependencies) {
  const selected = new Set(selectedKeys || []);
  const problems = [];
  const alternatives = new Map();

  for (const edge of dependencies || []) {
    if (!selected.has(edge.itemKey)) continue;
    if (edge.kind === 'required' || edge.kind === 'addon') {
      if (!selected.has(edge.dependsOnKey)) {
        problems.push({
          itemKey: edge.itemKey,
          kind: edge.kind,
          missing: edge.dependsOnKey,
        });
      }
    }
    if (edge.kind === 'alternative') {
      const group = `${edge.itemKey}:${edge.alternativeGroup || 'default'}`;
      if (!alternatives.has(group)) alternatives.set(group, []);
      alternatives.get(group).push(edge.dependsOnKey);
    }
    if (edge.kind === 'incompatible' && selected.has(edge.dependsOnKey)) {
      problems.push({
        itemKey: edge.itemKey,
        kind: 'incompatible',
        conflictsWith: edge.dependsOnKey,
      });
    }
  }

  for (const [group, options] of alternatives) {
    if (!options.some((key) => selected.has(key))) {
      problems.push({
        itemKey: group.split(':')[0],
        kind: 'alternative',
        needsOneOf: options,
      });
    }
  }

  return {
    ok: problems.length === 0,
    selected: [...selected],
    granted: [...selected],
    problems,
  };
}

module.exports = {
  validateCatalogGraph,
  resolveSelection,
};
