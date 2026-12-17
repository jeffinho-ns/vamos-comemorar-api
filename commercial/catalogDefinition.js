'use strict';

/**
 * Definição de desenvolvimento do catálogo. Não é a fonte de runtime da produção
 * enquanto a migration 026 não for aplicada de propósito, em ambiente isolado.
 * availability diferente de "public" deixa o item fora da vitrine.
 * Preços em centavos. Nenhuma constante de preço deve ser espalhada nas rotas.
 */

const AVAILABILITIES = Object.freeze([
  'internal',
  'unavailable',
  'consult',
  'pilot',
  'public',
]);

const DEPENDENCY_KINDS = Object.freeze([
  'required',
  'optional',
  'alternative',
  'addon',
  'incompatible',
]);

const CATALOG_ITEMS = Object.freeze([
  item('platform', 'Conta e estabelecimentos', 'D', 'internal', 'included', true),
  item('cardapio', 'Cardápio digital', 'A', 'unavailable', 'fixed', false),
  item('reservas', 'Reservas de mesas', 'A', 'unavailable', 'fixed', false),
  item('eventos', 'Eventos e listas', 'B', 'consult', 'fixed', false),
  item('checkin', 'Check-in', 'B', 'consult', 'fixed', false),
  item('promoters', 'Promoters', 'B', 'consult', 'fixed', false),
  item('cortesias', 'Cortesias', 'C', 'unavailable', 'fixed', false),
  item('whatsapp', 'Canal WhatsApp', 'B', 'consult', 'hybrid', false),
  item('sol', 'Agente SOL', 'C', 'unavailable', 'usage', false),
  item('campanhas', 'Campanhas WhatsApp', 'C', 'unavailable', 'usage', false),
  item('relatorios', 'Relatórios', 'D', 'internal', 'included', true),
  item('justino360', 'Justino360', 'E', 'internal', 'included', false),
  item('rh_ideia', 'Ideia RH', 'E', 'internal', 'included', false),
  item('bi_justino', 'BI Justino', 'E', 'internal', 'included', false),
]);

const PRICE_VERSIONS = Object.freeze([
  price('cardapio', 15000, '2026-12-05', 'referencia-inicial'),
  price('reservas', 45000, '2026-12-05', 'referencia-inicial'),
]);

const DEPENDENCIES = Object.freeze([
  dep('sol', 'whatsapp', 'required'),
  dep('campanhas', 'whatsapp', 'required'),
  dep('promoters', 'eventos', 'required'),
  dep('cortesias', 'promoters', 'addon'),
  dep('checkin', 'reservas', 'alternative', 'checkin_channel'),
  dep('checkin', 'eventos', 'alternative', 'checkin_channel'),
  dep('whatsapp', 'reservas', 'optional'),
]);

function item(key, commercialName, category, availability, billingModel, platformEssential) {
  return Object.freeze({
    key,
    commercialName,
    description: commercialName,
    category,
    status: 'active',
    availability,
    billingModel,
    provisioningMode: platformEssential ? 'automatic' : 'assisted',
    onboardingFlowKey: key,
    suspensionPolicy: 'block_new_keep_history',
    cancellationPolicy: 'keep_history',
    platformEssential,
  });
}

function price(itemKey, amountCents, effectiveFrom, label) {
  return Object.freeze({
    itemKey,
    amountCents,
    currency: 'BRL',
    interval: 'month',
    effectiveFrom,
    label,
  });
}

function dep(itemKey, dependsOnKey, kind, alternativeGroup) {
  return Object.freeze({
    itemKey,
    dependsOnKey,
    kind,
    alternativeGroup: alternativeGroup || null,
  });
}

function listPublicCatalog(items = CATALOG_ITEMS) {
  return items.filter((entry) => entry.status === 'active' && entry.availability === 'public');
}

function priceVersionsFor(itemKey, versions = PRICE_VERSIONS) {
  return versions.filter((version) => version.itemKey === itemKey);
}

module.exports = {
  AVAILABILITIES,
  DEPENDENCY_KINDS,
  CATALOG_ITEMS,
  PRICE_VERSIONS,
  DEPENDENCIES,
  listPublicCatalog,
  priceVersionsFor,
};
