'use strict';

const { createHmac, timingSafeEqual } = require('crypto');
const PaymentProvider = require('../billing/PaymentProvider');
const {
  isMercadoPagoSaasEnabled,
  isMercadoPagoSandboxAuthorized,
  isMercadoPagoProductionEnabled,
} = require('./flags');

const MP_API_BASE = 'https://api.mercadopago.com';
const WEBHOOK_TS_TOLERANCE_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15000;

function saasCredentials() {
  return {
    accessToken: process.env.MERCADO_PAGO_SAAS_ACCESS_TOKEN || '',
    publicKey: process.env.MERCADO_PAGO_SAAS_PUBLIC_KEY || '',
    webhookSecret: process.env.MERCADO_PAGO_SAAS_WEBHOOK_SECRET || '',
    environment: String(process.env.MERCADO_PAGO_SAAS_ENVIRONMENT || '').trim().toLowerCase(),
  };
}

function fail(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

function isMercadoPagoLiveAuthorized() {
  return String(process.env.MERCADO_PAGO_SAAS_LIVE || '').trim().toLowerCase() === 'on';
}

function assertProviderReady() {
  const creds = saasCredentials();
  if (!isMercadoPagoSaasEnabled()) {
    fail(403, 'mercado_pago_saas_desabilitado');
  }

  if (creds.environment === 'production') {
    if (!isMercadoPagoProductionEnabled() || !isMercadoPagoLiveAuthorized()) {
      fail(403, 'producao_proibida');
    }
    if (isMercadoPagoSandboxAuthorized()) {
      fail(403, 'ambientes_conflitantes');
    }
    if (!creds.accessToken || !creds.webhookSecret) {
      fail(503, 'credencial_saas_invalida');
    }
    if (creds.accessToken.startsWith('TEST-')) {
      fail(403, 'credencial_teste_em_producao');
    }
    if (process.env.MP_ACCESS_TOKEN && process.env.MP_ACCESS_TOKEN === creds.accessToken) {
      fail(503, 'credencial_de_outro_produto');
    }
    return creds;
  }

  return assertSandboxReady();
}

function assertSandboxReady() {
  const creds = saasCredentials();
  if (creds.environment === 'production' || isMercadoPagoProductionEnabled()) {
    fail(403, 'producao_proibida');
  }
  if (!isMercadoPagoSaasEnabled() || !isMercadoPagoSandboxAuthorized()) {
    fail(403, 'sandbox_nao_autorizado');
  }
  if (creds.environment !== 'sandbox' || !creds.accessToken || !creds.webhookSecret) {
    fail(503, 'credencial_saas_invalida');
  }
  if (process.env.MP_ACCESS_TOKEN && process.env.MP_ACCESS_TOKEN === creds.accessToken) {
    fail(503, 'credencial_de_outro_produto');
  }
  return creds;
}

/**
 * Porta do checkout: produção passa pela autorização explícita de produção;
 * qualquer outro ambiente mantém exatamente as regras do sandbox.
 */
function assertCheckoutReady() {
  if (saasCredentials().environment === 'production') return assertProviderReady();
  return assertSandboxReady();
}

/**
 * Assinatura sem plano fixo. O valor vem da cotação, em reais só na borda do fornecedor.
 * Não envia card_token_id: o checkout hospedado devolve init_point quando o sandbox estiver autorizado.
 */
function resolvePayerEmail(accountEmail, environment) {
  const current = String(accountEmail || '').trim();
  if (environment === 'production') {
    if (!current || current.toLowerCase().endsWith('@testuser.com')) {
      fail(400, 'email_comprador_invalido_em_producao');
    }
    return current;
  }
  return sandboxPayerEmail(current);
}

function sandboxPayerEmail(accountEmail) {
  const current = String(accountEmail || '').trim();
  if (current.toLowerCase().endsWith('@testuser.com')) return current;
  const buyer = String(process.env.MERCADO_PAGO_SAAS_BUYER_TEST_USER || '');
  const match = buyer.match(/^TESTUSER(\d+)$/i);
  if (!match) return current;
  return `test_user_${match[1]}@testuser.com`;
}

function notificationUrl() {
  const value = String(process.env.MERCADO_PAGO_SAAS_NOTIFICATION_URL || '').trim();
  if (!value.startsWith('https://')) return null;
  return value;
}

function buildPreapprovalBody(input) {
  const amount = Number(input.amountCents) / 100;
  const body = {
    reason: 'Assinatura Agilizaiapp',
    external_reference: input.externalReference,
    payer_email: input.payerEmail,
    back_url: input.backUrl,
    status: 'pending',
    auto_recurring: {
      frequency: 1,
      frequency_type: 'months',
      transaction_amount: Number(amount.toFixed(2)),
      currency_id: input.currency,
    },
  };
  if (!body.auto_recurring.currency_id) delete body.auto_recurring.currency_id;
  if (input.notificationUrl) body.notification_url = input.notificationUrl;
  return body;
}

function verifyWebhookSignature({ xSignature, xRequestId, dataId, secret, now = Date.now() }) {
  if (!secret) return { ok: false, reason: 'secret_missing' };
  if (!xSignature || !xRequestId || dataId == null || dataId === '') {
    return { ok: false, reason: 'incomplete' };
  }
  const parts = Object.fromEntries(String(xSignature).split(',').map((part) => {
    const idx = part.indexOf('=');
    if (idx < 0) return [part.trim(), ''];
    return [part.slice(0, idx).trim(), part.slice(idx + 1).trim()];
  }));
  const ts = parts.ts;
  const v1 = parts.v1;
  if (!ts || !v1) return { ok: false, reason: 'incomplete' };
  const tsNum = Number(ts);
  const tsMs = tsNum < 1e12 ? tsNum * 1000 : tsNum;
  if (!Number.isFinite(tsMs) || Math.abs(now - tsMs) > WEBHOOK_TS_TOLERANCE_MS) {
    return { ok: false, reason: 'stale_timestamp' };
  }
  const canonical = `id:${dataId};request-id:${xRequestId};ts:${ts};`;
  const expected = createHmac('sha256', secret).update(canonical).digest('hex');
  const left = Buffer.from(expected);
  const right = Buffer.from(String(v1));
  if (left.length !== right.length || !timingSafeEqual(left, right)) {
    return { ok: false, reason: 'mismatch' };
  }
  return { ok: true };
}

function centsFromReais(amount) {
  return Math.round(Number(amount) * 100);
}

function normalizePaymentStatus(status) {
  if (status === 'approved') return 'approved';
  if (status === 'rejected' || status === 'cancelled') return 'refused';
  return 'pending';
}

async function readJson(response) {
  return response.json().catch(() => ({}));
}

class MercadoPagoSubscriptionProvider extends PaymentProvider {
  constructor(transport) {
    super();
    this.transport = transport || null;
  }

  get key() {
    return 'mercadopago';
  }

  buildPreapprovalBody(input) {
    return buildPreapprovalBody(input);
  }

  async request(path, options) {
    const creds = assertProviderReady();
    const transport = this.transport || fetch;
    let response;
    try {
      const payload =
        options.body && typeof options.body !== 'string'
          ? JSON.stringify(options.body)
          : options.body;
      response = await transport(`${MP_API_BASE}${path}`, {
        method: options.method || 'GET',
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          'Content-Type': 'application/json',
          ...(options.headers || {}),
        },
        body: payload,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const wrapped = new Error('timeout_fornecedor');
      wrapped.status = 504;
      wrapped.maybeCreated = options.method === 'POST';
      wrapped.cause = error;
      throw wrapped;
    }
    const data = await readJson(response);
    if (!response.ok) {
      const definitive = response.status >= 400 && response.status < 500;
      const message = String(data.message || '');
      const error = new Error(message.includes('test users') ? 'pagador_de_teste_obrigatorio' : 'mercado_pago_recusou');
      error.status = definitive ? 409 : 502;
      error.providerHttpStatus = response.status;
      error.maybeCreated = options.method === 'POST' && !definitive;
      throw error;
    }
    return data;
  }

  async createSubscription(input) {
    const creds = assertProviderReady();
    const body = buildPreapprovalBody({
      ...input,
      payerEmail: resolvePayerEmail(input.payerEmail, creds.environment),
      notificationUrl: input.notificationUrl || notificationUrl(),
    });
    const data = await this.request('/preapproval', {
      method: 'POST',
      headers: { 'X-Idempotency-Key': input.externalReference },
      body: JSON.stringify(body),
    });
    return {
      provider: 'mercadopago',
      providerSubscriptionId: data.id ? String(data.id) : null,
      status: 'incomplete',
      simulated: false,
      initPoint: data.init_point || null,
    };
  }

  async cancelSubscription(providerSubscriptionId) {
    if (!providerSubscriptionId) {
      return { remoteCanceled: false, remoteStatus: 'missing_id', retryRequired: false };
    }
    const path = `/preapproval/${encodeURIComponent(String(providerSubscriptionId))}`;
    try {
      const data = await this.request(path, {
        method: 'PUT',
        body: JSON.stringify({ status: 'cancelled' }),
      });
      const status = String(data.status || 'cancelled').toLowerCase();
      return {
        remoteCanceled: status === 'cancelled',
        remoteStatus: status,
        retryRequired: status !== 'cancelled',
      };
    } catch (error) {
      if (error.status === 409) {
        try {
          const current = await this.request(path, { method: 'GET' });
          const currentStatus = String(current.status || '').toLowerCase();
          if (currentStatus === 'cancelled') {
            return { remoteCanceled: true, remoteStatus: 'cancelled', retryRequired: false };
          }
          return {
            remoteCanceled: false,
            remoteStatus: currentStatus || 'unknown',
            retryRequired: true,
            reason: 'mp_409_pending_settlement',
          };
        } catch (_consultErr) {
          return {
            remoteCanceled: false,
            remoteStatus: 'unknown',
            retryRequired: true,
            reason: 'mp_409_consult_failed',
          };
        }
      }
      throw error;
    }
  }

  async searchByExternalReference(externalReference) {
    const data = await this.request(`/preapproval/search?external_reference=${encodeURIComponent(externalReference)}`, { method: 'GET' });
    const matches = (data.results || []).filter((row) => row.external_reference === externalReference);
    if (matches.length > 1) fail(409, 'referencia_ambigua');
    return matches[0] && matches[0].id ? String(matches[0].id) : null;
  }

  async findApprovedPayment(externalReference) {
    const data = await this.request(
      `/v1/payments/search?external_reference=${encodeURIComponent(externalReference)}`,
      { method: 'GET' },
    );
    const matches = (data.results || []).filter((row) => (
      row.external_reference === externalReference && row.status === 'approved'
    ));
    if (matches.length > 1) fail(409, 'referencia_ambigua');
    const row = matches[0];
    if (!row || !row.id) return null;
    return { id: String(row.id) };
  }

  async consultNotification({ topic, dataId }) {
    const normalized = String(topic || '').toLowerCase();
    if (normalized === 'subscription_preapproval' || normalized === 'preapproval') {
      const data = await this.request(`/preapproval/${encodeURIComponent(dataId)}`, { method: 'GET' });
      return {
        kind: 'subscription',
        externalReference: data.external_reference || '',
        subscriptionStatus: data.status || '',
        paymentConfirmed: false,
      };
    }
    if (normalized === 'subscription_authorized_payment') {
      const invoice = await this.request(`/authorized_payments/${encodeURIComponent(dataId)}`, { method: 'GET' });
      const paymentId = invoice.payment && invoice.payment.id;
      if (!paymentId) {
        return {
          kind: 'invoice',
          externalReference: invoice.external_reference || '',
          paymentConfirmed: false,
        };
      }
      return this.consultNotification({ topic: 'payment', dataId: paymentId });
    }
    if (normalized === 'payment') {
      const data = await this.request(`/v1/payments/${encodeURIComponent(dataId)}`, { method: 'GET' });
      let externalReference = data.external_reference || '';
      const providerSubscriptionId = data.metadata && (data.metadata.preapproval_id || data.metadata.preapproval) || null;
      if (!String(externalReference).startsWith('saas:') && providerSubscriptionId) {
        const preapproval = await this.request(`/preapproval/${encodeURIComponent(providerSubscriptionId)}`, { method: 'GET' });
        if (preapproval && String(preapproval.id) === String(providerSubscriptionId) && String(preapproval.external_reference || '').startsWith('saas:')) {
          externalReference = preapproval.external_reference;
        }
      }
      return {
        kind: 'payment',
        externalReference,
        paymentStatus: normalizePaymentStatus(data.status),
        amountCents: centsFromReais(data.transaction_amount),
        currency: data.currency_id ? String(data.currency_id).trim() : null,
        externalPaymentId: String(data.id),
        providerSubscriptionId: providerSubscriptionId ? String(providerSubscriptionId) : null,
      };
    }
    return { kind: 'ignored', paymentConfirmed: false };
  }
}

module.exports = {
  MercadoPagoSubscriptionProvider,
  buildPreapprovalBody,
  verifyWebhookSignature,
  assertSandboxReady,
  assertProviderReady,
  assertCheckoutReady,
  saasCredentials,
  sandboxPayerEmail,
  resolvePayerEmail,
};
