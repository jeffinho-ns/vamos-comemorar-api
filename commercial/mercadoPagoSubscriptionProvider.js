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
 * Assinatura sem plano fixo. O valor vem da cotação, em reais só na borda do fornecedor.
 * Não envia card_token_id: o checkout hospedado devolve init_point quando o sandbox estiver autorizado.
 */
function buildPreapprovalBody(input) {
  const amount = Number(input.amountCents) / 100;
  return {
    reason: 'Assinatura Agilizaiapp',
    external_reference: input.externalReference,
    payer_email: input.payerEmail,
    back_url: input.backUrl,
    status: 'pending',
    auto_recurring: {
      frequency: 1,
      frequency_type: 'months',
      transaction_amount: Number(amount.toFixed(2)),
      currency_id: input.currency || 'BRL',
    },
  };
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
    const creds = assertSandboxReady();
    const transport = this.transport || fetch;
    let response;
    try {
      response = await transport(`${MP_API_BASE}${path}`, {
        method: options.method || 'GET',
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          'Content-Type': 'application/json',
          ...(options.headers || {}),
        },
        body: options.body,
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
      const error = new Error('mercado_pago_recusou');
      error.status = 502;
      error.maybeCreated = options.method === 'POST';
      throw error;
    }
    return data;
  }

  async createSubscription(input) {
    const body = buildPreapprovalBody(input);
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

  async searchByExternalReference(externalReference) {
    const data = await this.request(`/preapproval/search?external_reference=${encodeURIComponent(externalReference)}`, { method: 'GET' });
    const found = data.results && data.results[0];
    return found && found.id ? String(found.id) : null;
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
      return {
        kind: 'payment',
        externalReference: data.external_reference || '',
        paymentStatus: normalizePaymentStatus(data.status),
        amountCents: centsFromReais(data.transaction_amount),
        currency: data.currency_id || 'BRL',
        externalPaymentId: String(data.id),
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
  saasCredentials,
};
