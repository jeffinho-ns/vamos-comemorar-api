'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { inspectJwtConfig, getJwtSecret } = require('../../security/jwtSecret');
const { selectActiveOrganization } = require('../../tenancy/activeOrganization');
const { resolveEnabledModules } = require('../../commercial/provisioningPolicy');
const { decidePublicAccess } = require('../../commercial/publicationGate');
const { promoterActionAllowed } = require('../../commercial/promoterActionPolicy');
const { emitInboxUpdate, inboxRoom } = require('../../security/inboxRealtime');
const { assertIsolatedDatabase } = require('../../scripts/saas/assert_isolated_database');
const { resolveEntitlements } = require('../../tenancy/entitlements');

const STRONG = 'local-test-secret-not-used-in-production-32';

test('JWT ausente, curto ou previsível é recusado sem devolver o valor', () => {
  assert.equal(inspectJwtConfig({}).ok, false);
  assert.equal(inspectJwtConfig({ JWT_SECRET: 'curto' }).reason, 'too_short');
  assert.equal(inspectJwtConfig({ JWT_SECRET: 'chave_secreta' }).reason, 'predictable');
  assert.equal(inspectJwtConfig({ JWT_SECRET: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }).reason, 'low_entropy');
  assert.throws(() => getJwtSecret({ JWT_SECRET: '' }), /JWT_SECRET rejeitado/);
  assert.equal(inspectJwtConfig({ JWT_SECRET: STRONG }).ok, true);
  assert.equal(getJwtSecret({ JWT_SECRET: STRONG }), STRONG);
});

test('duas organizações não dependem da ordem das memberships', () => {
  const first = selectActiveOrganization({
    organizationIds: [10, 20],
    tokenOrganizationId: 20,
  });
  const swapped = selectActiveOrganization({
    organizationIds: [20, 10],
    tokenOrganizationId: 20,
  });
  assert.equal(first.organizationId, 20);
  assert.equal(swapped.organizationId, 20);
  const ambiguous = selectActiveOrganization({ organizationIds: [10, 20] });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.reason, 'context_required');
  const single = selectActiveOrganization({ organizationIds: [10], tokenOrganizationId: 99 });
  assert.equal(single.organizationId, 10);
  const outsider = selectActiveOrganization({
    organizationIds: [10, 20],
    requestedOrganizationId: 30,
    tokenOrganizationId: 30,
  });
  assert.equal(outsider.ok, false);
});

test('resolvedor usa a organização do token e não a primeira membership', async () => {
  function poolFor(order) {
    return {
      async query(sql) {
        if (/role_permissions/i.test(sql)) {
          return { rows: [{ key: 'cardapio:read', role_key: 'account_admin' }] };
        }
        if (/memberships/i.test(sql)) {
          return {
            rows: order.map((id) => ({
              organization_id: id,
              establishment_id: null,
              legacy_place_id: null,
              legacy_bar_id: null,
            })),
          };
        }
        if (/subscriptions/i.test(sql)) return { rows: [{ status: 'active' }] };
        if (/organization_modules/i.test(sql)) return { rows: [{ key: 'cardapio' }] };
        if (/establishment_modules/i.test(sql)) return { rows: [] };
        if (/establishments/i.test(sql)) return { rows: [] };
        if (/user_establishment_permissions/i.test(sql)) return { rows: [] };
        throw new Error(`query inesperada: ${sql}`);
      },
    };
  }
  const user = {
    id: 50,
    email: 'duas-orgs@teste.local',
    role: 'admin',
    is_super_admin: false,
    organization_id: 20,
  };
  const a = await resolveEntitlements(poolFor([10, 20]), user);
  const b = await resolveEntitlements(poolFor([20, 10]), user);
  assert.equal(a.organizationId, 20);
  assert.equal(b.organizationId, 20);
  const missing = await resolveEntitlements(poolFor([10, 20]), { ...user, organization_id: null });
  assert.equal(missing.contextRequired, true);
  assert.deepEqual(missing.modules, []);
});

test('falha de assinatura não vira regra comercial do cliente gerenciado', async () => {
  const previous = process.env.SAAS_COMMERCIAL_ENTITLEMENTS_ENABLED;
  delete process.env.SAAS_COMMERCIAL_ENTITLEMENTS_ENABLED;
  const pool = {
    async query(sql) {
      if (/role_permissions/i.test(sql)) return { rows: [{ key: 'cardapio:read', role_key: 'account_admin' }] };
      if (/memberships/i.test(sql)) {
        return { rows: [{ organization_id: 3, establishment_id: null, legacy_place_id: 1, legacy_bar_id: null }] };
      }
      if (/subscriptions/i.test(sql)) throw new Error('billing indisponível');
      if (/organization_modules/i.test(sql)) return { rows: [{ key: 'cardapio' }] };
      if (/establishment_modules/i.test(sql)) return { rows: [] };
      if (/establishments/i.test(sql)) return { rows: [{ legacy_place_id: 1, legacy_bar_id: null }] };
      if (/user_establishment_permissions/i.test(sql)) return { rows: [] };
      throw new Error(sql);
    },
  };
  const ent = await resolveEntitlements(pool, {
    id: 9,
    email: 'a@teste.local',
    role: 'admin',
    organization_id: 3,
  });
  assert.deepEqual(ent.modules, ['cardapio']);
  if (previous === undefined) delete process.env.SAAS_COMMERCIAL_ENTITLEMENTS_ENABLED;
  else process.env.SAAS_COMMERCIAL_ENTITLEMENTS_ENABLED = previous;
});

test('falha de assinatura com enforcement ligado não concede módulo', async () => {
  const previous = process.env.SAAS_COMMERCIAL_ENTITLEMENTS_ENABLED;
  process.env.SAAS_COMMERCIAL_ENTITLEMENTS_ENABLED = 'on';
  const pool = {
    async query(sql) {
      if (/role_permissions/i.test(sql)) return { rows: [] };
      if (/memberships/i.test(sql)) {
        return { rows: [{ organization_id: 4, establishment_id: null, legacy_place_id: 1, legacy_bar_id: null }] };
      }
      if (/subscriptions/i.test(sql)) throw new Error('billing indisponível');
      if (/establishments/i.test(sql)) return { rows: [{ legacy_place_id: 1, legacy_bar_id: null }] };
      if (/user_establishment_permissions/i.test(sql)) return { rows: [] };
      throw new Error(sql);
    },
  };
  try {
    await assert.rejects(
      () => resolveEntitlements(pool, { id: 11, email: 'b@teste.local', role: 'admin', organization_id: 4 }),
      /billing indisponível/,
    );
  } finally {
    if (previous === undefined) delete process.env.SAAS_COMMERCIAL_ENTITLEMENTS_ENABLED;
    else process.env.SAAS_COMMERCIAL_ENTITLEMENTS_ENABLED = previous;
  }
});

test('self-service sem módulos explícitos não habilita tudo nem cria mesa', () => {
  const missing = resolveEnabledModules({ commercialMode: 'self_service', enabledModules: null });
  assert.equal(missing.ok, false);
  assert.equal(missing.skipStarterTables, true);
  const empty = resolveEnabledModules({ commercialMode: 'self_service', enabledModules: [] });
  assert.equal(empty.ok, false);
  const managed = resolveEnabledModules({ commercialMode: 'managed', enabledModules: null });
  assert.equal(managed.ok, true);
  assert.equal(managed.keys, null);
  assert.equal(managed.skipStarterTables, false);
  const bought = resolveEnabledModules({ commercialMode: 'self_service', enabledModules: ['cardapio'] });
  assert.deepEqual(bought.keys, ['cardapio']);
  assert.equal(bought.skipStarterTables, true);
});

test('publicação preserva gerenciado e esconde self-service não publicado ou suspenso', async () => {
  const managed = {
    async query() {
      return { rows: [{ commercial_mode: 'managed', config: {}, organization_status: 'active' }] };
    },
  };
  const hidden = {
    async query() {
      return { rows: [{ commercial_mode: 'self_service', config: {}, organization_status: 'active' }] };
    },
  };
  const suspended = {
    async query() {
      return {
        rows: [{
          commercial_mode: 'self_service',
          config: { publication: { reservas: true } },
          organization_status: 'suspended',
        }],
      };
    },
  };
  const legacy = {
    async query() {
      const error = new Error('column commercial_mode does not exist');
      error.code = '42703';
      throw error;
    },
  };
  assert.equal((await decidePublicAccess(managed, { establishmentId: 7, channel: 'cardapio' })).allow, true);
  assert.equal((await decidePublicAccess(hidden, { establishmentId: 80, channel: 'cardapio' })).allow, false);
  assert.equal((await decidePublicAccess(suspended, { establishmentId: 80, channel: 'reservas' })).reason, 'organization_suspended');
  assert.equal((await decidePublicAccess(legacy, { establishmentId: 7, channel: 'reservas' })).allow, true);
});

test('guarda de banco recusa caminho alternativo e alias remoto', () => {
  assert.throws(
    () => assertIsolatedDatabase('postgres://saas_test:x@127.0.0.1:54329/agilizai_saas_test', {
      POSTGRES_URL: 'postgres://user:secret@dpg-abc.render.com/prod',
    }),
    /POSTGRES_URL/,
  );
  assert.throws(
    () => assertIsolatedDatabase('postgres://saas_test:x@localhost.attacker.test/db', {}),
    /argumento/,
  );
  assert.doesNotThrow(() => assertIsolatedDatabase(
    'postgres://saas_test:saas_test_local_only@127.0.0.1:54329/agilizai_saas_test',
    { DB_HOST: 'localhost' },
  ));
});

test('evento da inbox não volta para a sala global e não carrega wa_id', () => {
  const seen = [];
  const io = {
    to(room) {
      return { emit(_event, payload) { seen.push({ room, payload }); } };
    },
  };
  emitInboxUpdate(io, { type: 'refresh', establishmentId: 7, wa_id: '5511999999999' });
  assert.deepEqual(seen.map((item) => item.room), [inboxRoom(7), 'whatsapp_inbox_admin']);
  assert.equal(JSON.stringify(seen).includes('5511'), false);
  emitInboxUpdate(io, { type: 'refresh' });
  assert.equal(seen.some((item) => item.room === 'whatsapp_inbox'), false);
});

test('quem tem o módulo de promoters sem a permissão da ação é recusado', () => {
  const entitlements = { modules: ['promoters'], permissions: ['eventos:read'], legacyScoped: false };
  assert.equal(promoterActionAllowed(entitlements, 'delete'), false);
  assert.equal(promoterActionAllowed({ ...entitlements, permissions: ['promoters:read'] }, 'read'), true);
  assert.equal(promoterActionAllowed({ modules: ['promoters'], legacyScoped: true }, 'delete'), false);
});
