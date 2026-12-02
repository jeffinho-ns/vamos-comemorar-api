'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { cachedByPool, invalidateScopeCaches } = require('../../tenancy/scopeCache');
const { withConversationLock } = require('../../services/conversationLock');
const { queryWithRlsContext } = require('../../tenancy/scopedQuery');

test('cachedByPool deduplica chamadas simultâneas e invalida com invalidateScopeCaches', async () => {
  const pool = {};
  let calls = 0;

  const loader = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 10));
    return { allowed: [1, 7] };
  };

  const [r1, r2] = await Promise.all([
    cachedByPool(pool, 'test', 'u1', loader, 5000),
    cachedByPool(pool, 'test', 'u1', loader, 5000),
  ]);

  assert.equal(calls, 1);
  assert.deepEqual(r1, { allowed: [1, 7] });
  assert.deepEqual(r2, { allowed: [1, 7] });

  const r3 = await cachedByPool(pool, 'test', 'u1', loader, 5000);
  assert.equal(calls, 1);
  assert.deepEqual(r3, { allowed: [1, 7] });

  invalidateScopeCaches();
  await cachedByPool(pool, 'test', 'u1', loader, 5000);
  assert.equal(calls, 2);
});

test('withConversationLock serializa mesma sessão em memória sem reter pool.connect por padrão', async () => {
  delete process.env.CONVERSATION_PG_ADVISORY_LOCK;
  let connectCalled = false;
  const pool = {
    async connect() {
      connectCalled = true;
      throw new Error('não deveria chamar pool.connect por padrão');
    },
  };

  const order = [];
  await Promise.all([
    withConversationLock(pool, '5511999990000', async () => {
      order.push('start-1');
      await new Promise((r) => setTimeout(r, 25));
      order.push('end-1');
    }),
    withConversationLock(pool, '5511999990000', async () => {
      order.push('start-2');
      order.push('end-2');
    }),
  ]);

  assert.equal(connectCalled, false);
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
});

test('queryWithRlsContext combina BEGIN + set_config em um round-trip e faz COMMIT', async () => {
  const executed = [];
  const pool = {
    async connect() {
      return {
        async query(sql, params) {
          executed.push({ sql, params });
          return { rows: [{ ok: 1 }], rowCount: 1 };
        },
        release() {
          executed.push({ released: true });
        },
      };
    },
  };

  const res = await queryWithRlsContext(
    pool,
    { organizationId: 8, isAdmin: false },
    'SELECT * FROM whatsapp_conversations WHERE id = $1',
    [42]
  );

  assert.equal(res.rows[0].ok, 1);
  assert.equal(executed.length, 4); // 1: BEGIN+set_config, 2: SELECT, 3: COMMIT, 4: release
  assert.match(executed[0].sql, /^BEGIN; SELECT set_config\('app\.current_org', '8', true\)$/);
  assert.equal(executed[2].sql, 'COMMIT');
  assert.equal(executed[3].released, true);
});

test('listConversations usa CTE candidate_convs e countConversationsByEstablishment faz cache por pool', async () => {
  const inbox = require('../../services/whatsappInboxRepository');
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('GROUP BY c.establishment_id')) {
        return { rows: [{ establishment_id: 1, total: 10 }, { establishment_id: null, total: 2 }] };
      }
      return { rows: [{ id: 1, wa_id: '5511999999999' }] };
    },
  };

  const rows = await inbox.listConversations(pool, {
    limit: 250,
    userId: 7,
    establishmentId: 1,
  });
  assert.equal(rows.length, 1);
  assert.match(calls[0].sql, /WITH candidate_convs AS/);
  assert.deepEqual(calls[0].params, [7, 1, 300, 250]);

  const c1 = await inbox.countConversationsByEstablishment(pool, { allowedEstablishmentIds: [1, 7] });
  const c2 = await inbox.countConversationsByEstablishment(pool, { allowedEstablishmentIds: [7, 1] });
  assert.equal(c1.total, 12);
  assert.equal(c1.unassigned, 2);
  assert.equal(c2.byEstablishment['1'], 10);
  // 1 query de listConversations + 1 query de countConversationsByEstablishment (2a veio do cache)
  assert.equal(calls.length, 2);
});
