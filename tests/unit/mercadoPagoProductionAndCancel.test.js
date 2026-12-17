const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MercadoPagoSubscriptionProvider,
  assertProviderReady,
  resolvePayerEmail,
} = require('../../commercial/mercadoPagoSubscriptionProvider');
const { cancelSubscription } = require('../../commercial/billingLedger');

const ENV_KEYS = [
  'MERCADO_PAGO_SAAS_ACCESS_TOKEN',
  'MERCADO_PAGO_SAAS_PUBLIC_KEY',
  'MERCADO_PAGO_SAAS_WEBHOOK_SECRET',
  'MERCADO_PAGO_SAAS_ENVIRONMENT',
  'MERCADO_PAGO_SAAS_ENABLED',
  'MERCADO_PAGO_SAAS_SANDBOX_ENABLED',
  'MERCADO_PAGO_SAAS_PRODUCTION_ENABLED',
  'MERCADO_PAGO_SAAS_LIVE',
  'MP_ACCESS_TOKEN',
];

function withEnv(overrides, fn) {
  const backup = {};
  for (const k of ENV_KEYS) {
    backup[k] = process.env[k];
    delete process.env[k];
  }
  Object.assign(process.env, overrides);
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const k of ENV_KEYS) {
        if (backup[k] === undefined) delete process.env[k];
        else process.env[k] = backup[k];
      }
    });
}

test('modo production exige opt-in explícito (ENABLED + PRODUCTION_ENABLED + LIVE) e rejeita token TEST-', async () => {
  await withEnv(
    {
      MERCADO_PAGO_SAAS_ENVIRONMENT: 'production',
      MERCADO_PAGO_SAAS_ENABLED: 'on',
      MERCADO_PAGO_SAAS_PRODUCTION_ENABLED: 'on',
      MERCADO_PAGO_SAAS_LIVE: 'off',
      MERCADO_PAGO_SAAS_ACCESS_TOKEN: 'APP_USR-123',
      MERCADO_PAGO_SAAS_WEBHOOK_SECRET: 'sec-123',
    },
    () => {
      assert.throws(() => assertProviderReady(), /producao_proibida/);
    },
  );

  await withEnv(
    {
      MERCADO_PAGO_SAAS_ENVIRONMENT: 'production',
      MERCADO_PAGO_SAAS_ENABLED: 'on',
      MERCADO_PAGO_SAAS_PRODUCTION_ENABLED: 'on',
      MERCADO_PAGO_SAAS_LIVE: 'on',
      MERCADO_PAGO_SAAS_ACCESS_TOKEN: 'TEST-token-nao-pode',
      MERCADO_PAGO_SAAS_WEBHOOK_SECRET: 'sec-123',
    },
    () => {
      assert.throws(() => assertProviderReady(), /credencial_teste_em_producao/);
    },
  );

  await withEnv(
    {
      MERCADO_PAGO_SAAS_ENVIRONMENT: 'production',
      MERCADO_PAGO_SAAS_ENABLED: 'on',
      MERCADO_PAGO_SAAS_PRODUCTION_ENABLED: 'on',
      MERCADO_PAGO_SAAS_LIVE: 'on',
      MERCADO_PAGO_SAAS_ACCESS_TOKEN: 'APP_USR-prod-saas-ok',
      MERCADO_PAGO_SAAS_WEBHOOK_SECRET: 'sec-prod-123',
    },
    () => {
      const creds = assertProviderReady();
      assert.equal(creds.environment, 'production');
      assert.equal(resolvePayerEmail('cliente@restaurante.com.br', 'production'), 'cliente@restaurante.com.br');
      assert.throws(() => resolvePayerEmail('test_user_123@testuser.com', 'production'), /email_comprador_invalido_em_producao/);
    },
  );
});

test('cancelSubscription cancela remotamente no Mercado Pago (200) e atualiza banco', async () => {
  await withEnv(
    {
      MERCADO_PAGO_SAAS_ENVIRONMENT: 'production',
      MERCADO_PAGO_SAAS_ENABLED: 'on',
      MERCADO_PAGO_SAAS_PRODUCTION_ENABLED: 'on',
      MERCADO_PAGO_SAAS_LIVE: 'on',
      MERCADO_PAGO_SAAS_ACCESS_TOKEN: 'APP_USR-prod-saas-ok',
      MERCADO_PAGO_SAAS_WEBHOOK_SECRET: 'sec-prod-123',
    },
    async () => {
      const calls = [];
      const provider = new MercadoPagoSubscriptionProvider(async (url, opts) => {
        calls.push({ url, method: opts.method, body: opts.body });
        return {
          ok: true,
          status: 200,
          async json() {
            return { id: 'preapp-999', status: 'cancelled' };
          },
        };
      });

      const mockPool = {
        async query(sql) {
          if (sql.includes('SELECT s.id')) {
            return {
              rows: [
                {
                  id: 10,
                  public_id: 'sub-pub-10',
                  status: 'active',
                  provider_subscription_id: 'preapp-999',
                  provider: 'mercadopago',
                },
              ],
            };
          }
          return { rows: [{ public_id: 'sub-pub-10', status: 'canceled' }] };
        },
      };

      const res = await cancelSubscription(mockPool, 77, { provider });
      assert.equal(res.status, 'canceled');
      assert.equal(res.remoteCanceled, true);
      assert.equal(res.retryRequired, false);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, 'PUT');
      assert.ok(calls[0].url.includes('/preapproval/preapp-999'));
    },
  );
});

test('cancelSubscription trata HTTP 409 do Mercado Pago sem mascarar (retryRequired=true se ainda ativo)', async () => {
  await withEnv(
    {
      MERCADO_PAGO_SAAS_ENVIRONMENT: 'production',
      MERCADO_PAGO_SAAS_ENABLED: 'on',
      MERCADO_PAGO_SAAS_PRODUCTION_ENABLED: 'on',
      MERCADO_PAGO_SAAS_LIVE: 'on',
      MERCADO_PAGO_SAAS_ACCESS_TOKEN: 'APP_USR-prod-saas-ok',
      MERCADO_PAGO_SAAS_WEBHOOK_SECRET: 'sec-prod-123',
    },
    async () => {
      const provider = new MercadoPagoSubscriptionProvider(async (_url, opts) => {
        if (opts.method === 'PUT') {
          return { ok: false, status: 409, async json() { return { message: 'conflict' }; } };
        }
        return { ok: true, status: 200, async json() { return { id: 'preapp-409', status: 'authorized' }; } };
      });

      const mockPool = {
        async query(sql) {
          if (sql.includes('SELECT s.id')) {
            return {
              rows: [
                {
                  id: 11,
                  public_id: 'sub-pub-11',
                  status: 'active',
                  provider_subscription_id: 'preapp-409',
                  provider: 'mercadopago',
                },
              ],
            };
          }
          return { rows: [{ public_id: 'sub-pub-11', status: 'canceled' }] };
        },
      };

      const res = await cancelSubscription(mockPool, 78, { provider });
      assert.equal(res.status, 'canceled');
      assert.equal(res.remoteCanceled, false);
      assert.equal(res.retryRequired, true);
      assert.equal(res.remoteReason, 'mp_409_pending_settlement');
    },
  );
});
