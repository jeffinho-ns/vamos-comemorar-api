'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { ORGANIZATIONS } = require('../fixtures/commercialOrganizations');
const {
  CATALOG_ITEMS,
  DEPENDENCIES,
  PRICE_VERSIONS,
  listPublicCatalog,
  priceVersionsFor,
} = require('../../commercial/catalogDefinition');
const { validateCatalogGraph, resolveSelection } = require('../../commercial/dependencyResolver');
const { resolveCommercialAccess, selectOrganizationScope, sameOrganization } = require('../../commercial/accessResolver');
const {
  buildGrantFromSnapshot,
  grantDoesNotExpand,
  monthlyAmountUnchanged,
  priceVersionStaysOnContract,
} = require('../../commercial/legacyGrant');
const { evaluatePublicChannel, suspensionEffect } = require('../../commercial/publicationPolicy');
const {
  flagSnapshot,
  isCommercialEntitlementsEnforced,
  localDevMockGateway,
  selfServiceProductFlags,
} = require('../../commercial/flags');
const { annotateCommercialDecision } = require('../../commercial/annotateEntitlements');
const { cachedByPool, buildUserCacheKey } = require('../../tenancy/scopeCache');
const { assertIsolatedDatabase } = require('../../scripts/saas/assert_isolated_database');

function accessOf(org, extra = {}) {
  return resolveCommercialAccess({
    commercialMode: org.commercialMode,
    legacyModules: org.legacyModules,
    legacyPermissions: org.legacyPermissions,
    subscriptionItems: org.subscriptionItems,
    subscriptionMissing: (org.subscriptionItems || []).length === 0 && org.commercialMode === 'self_service',
    ...extra,
  });
}

test('catálogo público nasce vazio e os internos não entram na vitrine', () => {
  assert.deepEqual(listPublicCatalog(), []);
  const internal = CATALOG_ITEMS.filter((item) => item.availability === 'internal').map((item) => item.key);
  assert.ok(internal.includes('justino360'));
  assert.ok(internal.includes('rh_ideia'));
  assert.ok(internal.includes('bi_justino'));
});

test('preços de referência ficam nos dados do catálogo, em centavos', () => {
  assert.equal(priceVersionsFor('cardapio')[0].amountCents, 15000);
  assert.equal(priceVersionsFor('reservas')[0].amountCents, 45000);
  assert.equal(PRICE_VERSIONS.every((version) => version.currency === 'BRL'), true);
});

test('grafo comercial real não tem ciclo', () => {
  assert.equal(validateCatalogGraph(CATALOG_ITEMS, DEPENDENCIES).ok, true);
});

test('dependência circular é rejeitada', () => {
  const items = [{ key: 'a' }, { key: 'b' }];
  const edges = [
    { itemKey: 'a', dependsOnKey: 'b', kind: 'required' },
    { itemKey: 'b', dependsOnKey: 'a', kind: 'required' },
  ];
  assert.throws(() => validateCatalogGraph(items, edges), /circular/i);
});

test('dependência paga não é concedida automaticamente', () => {
  const result = resolveSelection(['sol'], DEPENDENCIES);
  assert.equal(result.ok, false);
  assert.deepEqual(result.granted, ['sol']);
  assert.equal(result.problems.some((problem) => problem.missing === 'whatsapp'), true);
});

test('check-in aceita reservas ou eventos e cardápio não exige reservas', () => {
  assert.equal(resolveSelection(['checkin', 'reservas'], DEPENDENCIES).ok, true);
  assert.equal(resolveSelection(['checkin', 'eventos'], DEPENDENCIES).ok, true);
  assert.equal(resolveSelection(['checkin'], DEPENDENCIES).ok, false);
  assert.equal(resolveSelection(['cardapio'], DEPENDENCIES).ok, true);
  assert.equal(resolveSelection(['reservas'], DEPENDENCIES).ok, true);
});

test('organização legada mantém módulos, permissões e mensalidade', () => {
  const decision = accessOf(ORGANIZATIONS.A);
  assert.deepEqual(decision.modules, ORGANIZATIONS.A.legacyModules);
  assert.deepEqual(decision.permissions, ORGANIZATIONS.A.legacyPermissions);
  assert.equal(monthlyAmountUnchanged(180000, ORGANIZATIONS.A.monthlyAmountCents), true);
  const grant = buildGrantFromSnapshot({
    organizationModules: ORGANIZATIONS.A.legacyModules.map((key) => ({ key, isEnabled: true })),
  });
  assert.equal(grantDoesNotExpand(grant, ORGANIZATIONS.A.legacyModules), true);
  assert.equal(grant.includes('sol'), false);
});

test('cardápio self-service não recebe reservas e o inverso também', () => {
  assert.deepEqual(accessOf(ORGANIZATIONS.B).modules, ['cardapio']);
  assert.equal(accessOf(ORGANIZATIONS.B).modules.includes('reservas'), false);
  assert.deepEqual(accessOf(ORGANIZATIONS.C).modules, ['reservas']);
  assert.equal(accessOf(ORGANIZATIONS.C).modules.includes('cardapio'), false);
  assert.deepEqual(accessOf(ORGANIZATIONS.D).modules.sort(), ['cardapio', 'reservas']);
});

test('sem assinatura, pagamento pendente, lista vazia e falha de consulta negam módulo pago', () => {
  const noSubscription = resolveCommercialAccess({
    commercialMode: 'self_service',
    legacyModules: ['cardapio', 'reservas', 'whatsapp'],
    subscriptionMissing: true,
  });
  assert.deepEqual(noSubscription.modules, []);
  assert.equal(noSubscription.failClosed, true);

  const pending = accessOf(ORGANIZATIONS.E, { subscriptionMissing: false });
  assert.deepEqual(pending.modules, []);

  const empty = resolveCommercialAccess({
    commercialMode: 'self_service',
    legacyModules: ['*'],
    subscriptionItems: [],
    subscriptionMissing: false,
  });
  assert.deepEqual(empty.modules, []);

  const failed = resolveCommercialAccess({
    commercialMode: 'self_service',
    legacyModules: ['cardapio'],
    queryFailed: true,
  });
  assert.deepEqual(failed.modules, []);
});

test('suspensão não apaga histórico e bloqueia criação pública', () => {
  const suspended = accessOf(ORGANIZATIONS.G, { subscriptionMissing: false });
  assert.deepEqual(suspended.modules, []);
  const effect = suspensionEffect('reservas');
  assert.equal(effect.deleteHistory, false);
  assert.equal(effect.cancelExistingRecords, false);
  assert.equal(effect.allowRead, true);
  assert.equal(effect.allowPublicCreate, false);
});

test('escopo de organização e de estabelecimento não atravessa', () => {
  assert.equal(selectOrganizationScope([10, 20], 20).organizationId, 20);
  assert.equal(selectOrganizationScope([10], 20).ok, false);
  assert.equal(sameOrganization(10, 11), false);
  const north = ORGANIZATIONS.F.establishments[0].modules;
  const south = ORGANIZATIONS.F.establishments[1].modules;
  assert.equal(north.includes('reservas'), false);
  assert.equal(south.includes('cardapio'), false);
});

test('versão nova de preço não reescreve contrato anterior', () => {
  const contracts = [{ priceVersionId: 1 }, { priceVersionId: 2 }];
  assert.equal(priceVersionStaysOnContract(contracts, 99), true);
});

test('flags comerciais nascem desligadas e o enforcement novo não substitui o atual', () => {
  const previous = {};
  for (const name of Object.keys(flagSnapshot())) {
    previous[name] = process.env[name];
    delete process.env[name];
  }
  try {
    const snapshot = flagSnapshot();
    assert.equal(Object.values(snapshot).some(Boolean), false);
    assert.equal(isCommercialEntitlementsEnforced(), false);
    process.env.SAAS_COMMERCIAL_ENTITLEMENTS_ENABLED = 'on';
    assert.equal(isCommercialEntitlementsEnforced(), true);
    const requireModuleSource = require('fs').readFileSync(
      require('path').join(__dirname, '../../tenancy/requireModule.js'),
      'utf8',
    );
    assert.equal(requireModuleSource.includes('isCommercialEntitlementsEnforced'), false);
    assert.equal(selfServiceProductFlags().checkout, false);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('anotação com flags desligadas não consulta o banco nem muda o contrato', async () => {
  let queries = 0;
  const pool = {
    async query() {
      queries += 1;
      throw new Error('não deveria consultar');
    },
  };
  const original = { modules: ['reservas'], permissions: ['reservas:read'], organizationId: 7 };
  const annotated = await annotateCommercialDecision(pool, original);
  assert.equal(annotated, original);
  assert.equal(queries, 0);
  assert.equal(annotated.commercialMode, undefined);
});

test('shadow não substitui os módulos operacionais quando a consulta falha', async () => {
  process.env.SAAS_COMMERCIAL_ENTITLEMENTS_SHADOW_ENABLED = 'on';
  process.env.SAAS_COMMERCIAL_CATALOG_ENABLED = 'on';
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const pool = {
      async query(sql) {
        if (/commercial_mode/.test(sql)) return { rows: [{ commercial_mode: 'self_service' }] };
        throw new Error('tabela comercial ausente');
      },
    };
    const original = { modules: ['cardapio'], permissions: ['cardapio:read'], organizationId: 4 };
    const annotated = await annotateCommercialDecision(pool, original);
    assert.deepEqual(annotated.modules, ['cardapio']);
    assert.equal(annotated.commercialMode, 'self_service');
    assert.equal(warnings.some((line) => line.includes('[commercial:shadow]')), true);
    assert.equal(warnings.some((line) => line.includes('@')), false);
  } finally {
    console.warn = originalWarn;
    delete process.env.SAAS_COMMERCIAL_ENTITLEMENTS_SHADOW_ENABLED;
    delete process.env.SAAS_COMMERCIAL_CATALOG_ENABLED;
  }
});

test('cache de entitlements não devolve o valor de outro usuário', async () => {
  const pool = {};
  const first = await cachedByPool(
    pool,
    'entitlements',
    buildUserCacheKey({ id: 1, email: 'a@example.test', role: 'admin', is_super_admin: false, organization_id: 11 }),
    async () => ['cardapio'],
  );
  const second = await cachedByPool(
    pool,
    'entitlements',
    buildUserCacheKey({ id: 2, email: 'b@example.test', role: 'admin', is_super_admin: false, organization_id: 22 }),
    async () => ['reservas'],
  );
  assert.deepEqual(first, ['cardapio']);
  assert.deepEqual(second, ['reservas']);
});

test('publicação self-service não abre reserva sem configuração e o gerenciado não é decidido aqui', () => {
  const blocked = evaluatePublicChannel({
    commercialMode: 'self_service',
    channel: 'reservas',
    moduleStatus: 'active',
    provisioned: true,
    onboardingComplete: false,
    published: false,
    hasAreasAndHours: false,
  });
  assert.equal(blocked.allowPublicCreate, false);
  const managed = evaluatePublicChannel({ commercialMode: 'managed', channel: 'cardapio' });
  assert.equal(managed.applies, false);
  assert.equal(managed.allowPublicCreate, null);
});

test('servidor local não liga o mock quando o sandbox já está autorizado', () => {
  assert.equal(localDevMockGateway({ SAAS_COMMERCIAL_MP_SANDBOX_ENABLED: 'on' }), 'off');
  assert.equal(localDevMockGateway({ SAAS_COMMERCIAL_MP_SANDBOX_ENABLED: 'true' }), 'on');
  assert.equal(localDevMockGateway({}), 'on');
});

test('guarda de banco recusa host remoto e aceita localhost sem imprimir a URL', () => {
  assert.throws(() => assertIsolatedDatabase('postgres://user:secret@dpg-abc.render.com/db'), /não é um host local/);
  assert.throws(() => assertIsolatedDatabase(''), /Nenhuma configuração/);
  assert.equal(assertIsolatedDatabase('postgres://postgres:postgres@127.0.0.1:5432/local'), true);
});

test('a fundação comercial não importa serviço externo pago', () => {
  const directory = path.join(__dirname, '../../commercial');
  const sources = fs.readdirSync(directory).filter((name) => name.endsWith('.js'));
  const combined = sources.map((name) => fs.readFileSync(path.join(directory, name), 'utf8')).join('\n');
  assert.equal(/require\(['"]openai['"]\)|graph\.facebook|stripe|resend|nodemailer/.test(combined), false);
});

test('migration 026 é aditiva e não reescreve módulo de organização', () => {
  const sql = fs.readFileSync(
    path.join(__dirname, '../../migrations/saas/026_commercial_foundation.sql'),
    'utf8',
  );
  assert.equal(/DROP TABLE/i.test(sql), false);
  assert.equal(/DELETE FROM/i.test(sql), false);
  assert.equal(/UPDATE\s+organization_modules/i.test(sql), false);
  assert.equal(/UPDATE\s+subscriptions/i.test(sql), false);
  assert.equal(sql.includes('DO NOTHING'), true);
  assert.equal(sql.includes("'active', 'public'"), false);
});
