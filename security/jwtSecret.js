'use strict';

/**
 * Resolve o segredo JWT sem aceitar valor vazio ou previsível.
 * Não registra o segredo. A checagem de produção é só presença e formato.
 */

const MIN_LENGTH = 32;

const WEAK_SECRETS = new Set([
  'chave_secreta',
  'secret',
  'changeme',
  'password',
  'jwt_secret',
  'jwt-secret',
]);

function inspectJwtConfig(env = process.env) {
  const raw = env.JWT_SECRET;
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, reason: 'missing' };
  }
  const value = raw.trim();
  if (WEAK_SECRETS.has(value.toLowerCase())) return { ok: false, reason: 'predictable' };
  if (value.length < MIN_LENGTH) return { ok: false, reason: 'too_short' };
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].filter((pattern) => pattern.test(value));
  if (new Set(value).size < 8 || classes.length < 2) return { ok: false, reason: 'low_entropy' };
  return { ok: true, reason: 'acceptable' };
}

function getJwtSecret(env = process.env) {
  const inspection = inspectJwtConfig(env);
  if (!inspection.ok) {
    const error = new Error(`JWT_SECRET rejeitado: ${inspection.reason}`);
    error.code = 'JWT_CONFIG_UNSAFE';
    error.reason = inspection.reason;
    throw error;
  }
  return env.JWT_SECRET.trim();
}

function assertJwtConfigSafe(env = process.env) {
  return getJwtSecret(env);
}

module.exports = {
  MIN_LENGTH,
  inspectJwtConfig,
  getJwtSecret,
  assertJwtConfigSafe,
};
