'use strict';

/**
 * Organizações fictícias para teste de caracterização comercial.
 * Não representam clientes reais e não devem ser inseridas em produção.
 */

const ORGANIZATIONS = Object.freeze({
  A: {
    name: 'Org A Legado',
    commercialMode: 'managed',
    monthlyAmountCents: 180000,
    legacyModules: ['reservas', 'cardapio', 'whatsapp', 'eventos'],
    legacyPermissions: ['reservas:read', 'cardapio:read', 'whatsapp:read', 'eventos:read'],
    subscriptionItems: [],
  },
  B: {
    name: 'Org B Cardápio',
    commercialMode: 'self_service',
    monthlyAmountCents: 15000,
    legacyModules: ['cardapio'],
    legacyPermissions: ['cardapio:read', 'cardapio:update'],
    subscriptionItems: [{ key: 'cardapio', status: 'active', priceVersionId: 1 }],
  },
  C: {
    name: 'Org C Reservas',
    commercialMode: 'self_service',
    monthlyAmountCents: 45000,
    legacyModules: ['reservas'],
    legacyPermissions: ['reservas:read', 'reservas:create'],
    subscriptionItems: [{ key: 'reservas', status: 'active', priceVersionId: 2 }],
  },
  D: {
    name: 'Org D Cardápio e reservas',
    commercialMode: 'self_service',
    monthlyAmountCents: 60000,
    legacyModules: ['cardapio', 'reservas'],
    legacyPermissions: ['cardapio:read', 'reservas:read'],
    subscriptionItems: [
      { key: 'cardapio', status: 'active', priceVersionId: 1 },
      { key: 'reservas', status: 'active', priceVersionId: 2 },
    ],
  },
  E: {
    name: 'Org E Pagamento pendente',
    commercialMode: 'self_service',
    monthlyAmountCents: 15000,
    legacyModules: [],
    legacyPermissions: [],
    subscriptionItems: [{ key: 'cardapio', status: 'pending_payment', priceVersionId: 1 }],
  },
  F: {
    name: 'Org F Multi estabelecimento',
    commercialMode: 'managed',
    monthlyAmountCents: 250000,
    establishments: [
      { slug: 'casa-norte', modules: ['cardapio'] },
      { slug: 'casa-sul', modules: ['reservas'] },
    ],
    legacyModules: ['cardapio', 'reservas'],
    legacyPermissions: ['cardapio:read', 'reservas:read'],
    subscriptionItems: [],
  },
  G: {
    name: 'Org G Suspensa',
    commercialMode: 'self_service',
    monthlyAmountCents: 45000,
    legacyModules: ['reservas'],
    legacyPermissions: ['reservas:read'],
    subscriptionItems: [{ key: 'reservas', status: 'suspended', priceVersionId: 2 }],
  },
});

module.exports = { ORGANIZATIONS };
