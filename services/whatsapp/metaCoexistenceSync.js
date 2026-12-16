'use strict';

/**
 * Pede à Meta o sync de coexistência direto pela Cloud API (sem Wame).
 * A Meta aceita só 1x por onboarding e dentro de ~24h da conexão;
 * os lotes chegam depois no webhook (field=history / smb_app_state_sync).
 */

const SYNC_TYPES = ['smb_app_state_sync', 'history'];

async function requestSync(phoneNumberId, accessToken, syncType) {
  const res = await fetch(`https://graph.facebook.com/v20.0/${phoneNumberId}/smb_app_data`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ messaging_product: 'whatsapp', sync_type: syncType }),
  });
  const body = await res.json().catch(() => ({}));
  return {
    sync_type: syncType,
    ok: res.ok,
    status: res.status,
    request_id: body?.request_id || null,
    error: res.ok ? null : body?.error?.message || `HTTP ${res.status}`,
  };
}

async function requestCoexistenceSync(line) {
  const phoneNumberId = String(line?.phone_number_id || '').trim();
  const accessToken = String(line?.access_token || '').trim() || process.env.WHATSAPP_ACCESS_TOKEN;
  if (!phoneNumberId || !accessToken) {
    const error = new Error('A casa precisa de Phone number ID e token para pedir o histórico.');
    error.statusCode = 400;
    throw error;
  }
  const results = [];
  for (const syncType of SYNC_TYPES) {
    results.push(await requestSync(phoneNumberId, accessToken, syncType));
  }
  return results;
}

module.exports = { requestCoexistenceSync };
