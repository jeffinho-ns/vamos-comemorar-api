'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { getJwtSecret } = require('../security/jwtSecret');

const outbox = [];

function hashSecret(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

function validPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 10 && digits.length <= 13;
}

function validPassword(value) {
  const text = String(value || '');
  return text.length >= 10 && /[A-Za-z]/.test(text) && /\d/.test(text);
}

const COMMERCIAL_AUD = 'agilizai-commercial';
const COMMERCIAL_ISS = 'agilizai-commercial';

function signSession(account) {
  return jwt.sign(
    {
      token_use: 'commercial_portal',
      accountId: account.id,
      email: account.email,
      sv: Number(account.session_version || 1),
    },
    getJwtSecret(),
    { expiresIn: '12h', audience: COMMERCIAL_AUD, issuer: COMMERCIAL_ISS },
  );
}

function readSession(token) {
  try {
    const payload = jwt.verify(token, getJwtSecret(), {
      audience: COMMERCIAL_AUD,
      issuer: COMMERCIAL_ISS,
    });
    if (!payload || payload.token_use !== 'commercial_portal' || !payload.accountId || payload.sv == null) {
      return null;
    }
    return payload;
  } catch (_) {
    return null;
  }
}

async function issueToken(pool, accountId, purpose) {
  const token = crypto.randomBytes(24).toString('base64url');
  await pool.query(
    `INSERT INTO meu_backup_db.commercial_email_tokens (account_id, purpose, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + interval '30 minutes')`,
    [accountId, purpose, hashSecret(token)],
  );
  return token;
}

function rememberMail(message) {
  outbox.push({ ...message, at: new Date().toISOString() });
  if (outbox.length > 50) outbox.shift();
}

function readOutbox(email) {
  return outbox.filter((item) => item.to === String(email || '').trim().toLowerCase());
}

let mailTransport = null;

/**
 * O núcleo comercial não importa provedor de e-mail. Quem monta as rotas injeta o transporte.
 */
function setMailTransport(transport) {
  mailTransport = typeof transport === 'function' ? transport : null;
}

async function dispatchMail(message) {
  rememberMail(message);
  if (!mailTransport) return { delivered: false, reason: 'sem_transporte' };
  return mailTransport(message);
}

module.exports = {
  hashSecret,
  validEmail,
  validPhone,
  validPassword,
  signSession,
  readSession,
  issueToken,
  rememberMail,
  readOutbox,
  setMailTransport,
  dispatchMail,
};
