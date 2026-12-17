'use strict';

/**
 * Entrega real dos e-mails da jornada comercial (verificação e recuperação de senha).
 * Na demonstração nada é enviado: o código fica só no simulador local.
 * Nunca lança: quem chama decide o que fazer com { delivered, reason }.
 * O código nunca vai para o log.
 */

const { isCommercialDemoEnabled } = require('../commercial/flags');

const DEFAULT_FROM = '"Agilizaiapp" <reservas@grupoideiaum.com.br>';
const TOKEN_TTL_MINUTES = 30;

const COPY = Object.freeze({
  verify: {
    subject: 'Seu código de verificação — Agilizaiapp',
    title: 'Confirme seu e-mail',
    lead: 'Use o código abaixo na tela de contratação para confirmar seu e-mail e continuar.',
  },
  reset: {
    subject: 'Recuperação de senha — Agilizaiapp',
    title: 'Recupere sua senha',
    lead: 'Use o código abaixo na tela de entrada do portal comercial para definir uma nova senha.',
  },
});

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function mailFrom() {
  return String(process.env.SAAS_COMMERCIAL_MAIL_FROM || '').trim() || DEFAULT_FROM;
}

function buildCommercialMail(message) {
  const copy = COPY[message.purpose] || COPY.verify;
  const token = String(message.token || '');
  const footer = `O código vale por ${TOKEN_TTL_MINUTES} minutos e só pode ser usado uma vez. Se você não pediu, ignore este e-mail.`;
  return {
    from: mailFrom(),
    to: [String(message.to || '').trim().toLowerCase()],
    subject: copy.subject,
    text: `${copy.title}\n\n${copy.lead}\n\n${token}\n\n${footer}`,
    html: `
      <div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#0f172a;">
        <h1 style="font-size:22px;margin:0 0 12px;">${escapeHtml(copy.title)}</h1>
        <p style="font-size:15px;line-height:1.5;margin:0 0 20px;">${escapeHtml(copy.lead)}</p>
        <p style="font-family:'Courier New',monospace;font-size:18px;word-break:break-all;background:#fff7ed;border:1px solid #fed7aa;border-radius:12px;padding:16px;margin:0 0 20px;">${escapeHtml(token)}</p>
        <p style="font-size:13px;line-height:1.5;color:#64748b;margin:0;">${escapeHtml(footer)}</p>
      </div>`,
  };
}

function defaultClient() {
  if (!process.env.RESEND_API_KEY) return null;
  const { Resend } = require('resend');
  return new Resend(process.env.RESEND_API_KEY);
}

async function deliverCommercialMail(message, options = {}) {
  if (isCommercialDemoEnabled()) return { delivered: false, reason: 'demonstracao' };
  const client = options.client || defaultClient();
  if (!client) {
    console.error('[commercial-mail] RESEND_API_KEY ausente; e-mail não enviado', { purpose: message.purpose });
    return { delivered: false, reason: 'provedor_ausente' };
  }
  try {
    const { error } = await client.emails.send(buildCommercialMail(message));
    if (error) {
      console.error('[commercial-mail] provedor recusou o envio', {
        purpose: message.purpose,
        providerMessage: String(error.message || error.name || 'erro').slice(0, 200),
      });
      return { delivered: false, reason: 'provedor_recusou' };
    }
    return { delivered: true };
  } catch (error) {
    console.error('[commercial-mail] falha ao enviar', {
      purpose: message.purpose,
      cause: String((error && error.message) || 'erro').slice(0, 200),
    });
    return { delivered: false, reason: 'falha_envio' };
  }
}

module.exports = { buildCommercialMail, deliverCommercialMail };
