'use strict';

/**
 * Recusa destino que não seja um Postgres local comprovado.
 * Não imprime URL, usuário ou senha.
 * Falha fechada se qualquer caminho alternativo de configuração apontar para fora.
 */

const URL_KEYS = [
  'DATABASE_URL',
  'POSTGRES_URL',
  'INTERNAL_DATABASE_URL',
  'RENDER_DATABASE_URL',
];

const HOST_KEYS = ['DB_HOST', 'PGHOST'];

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function hostnameOf(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  if (!text.includes('://')) {
    return text.split('/')[0].split(':')[0].replace(/^\[|\]$/g, '').toLowerCase();
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch (_) {
    throw new Error('URL de banco ilegível. Execução recusada.');
  }
  const host = String(parsed.hostname || '').toLowerCase();
  if (!host) throw new Error('Host de banco ausente. Execução recusada.');
  return host;
}

function assertLocalHost(host, label) {
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(`${label} não é um host local comprovado. Execução recusada.`);
  }
}

function assertIsolatedDatabase(connectionString, env = {}) {
  const candidates = [];
  if (connectionString) candidates.push(['argumento', connectionString]);
  for (const key of URL_KEYS) {
    if (env[key]) candidates.push([key, env[key]]);
  }
  for (const key of HOST_KEYS) {
    if (env[key]) candidates.push([key, env[key]]);
  }
  if (!candidates.length) {
    throw new Error('Nenhuma configuração de banco foi informada. Execução recusada.');
  }
  for (const [label, value] of candidates) {
    assertLocalHost(hostnameOf(value), label);
  }
  return true;
}

if (require.main === module) {
  try {
    assertIsolatedDatabase(process.env.DATABASE_URL, process.env);
    console.log('Destino de banco aceito como local. Nenhuma URL foi impressa.');
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { assertIsolatedDatabase, hostnameOf };
