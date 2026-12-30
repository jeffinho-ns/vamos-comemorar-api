'use strict';

const { validateEmail } = require('./emailValidator');

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$/;
const DB_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BUCKET = /^[A-Za-z0-9][A-Za-z0-9._-]{1,221}$/;
const PLAN_HASH = /^[a-f0-9]{64}$/;

function fail(code, message) {
  return { ok: false, code, message };
}

function validateRunId(value) {
  const runId = String(value || '').trim();
  if (!runId) return fail('RUN_ID_REQUIRED', 'Identificador de execução ausente.');
  if (!RUN_ID.test(runId)) return fail('RUN_ID_INVALID', 'Identificador de execução inválido.');
  return { ok: true, normalized: runId };
}

function validateDatabaseName(value) {
  const name = String(value || '').trim();
  if (!name) return fail('DATABASE_NAME_REQUIRED', 'Nome do banco esperado ausente.');
  if (!DB_NAME.test(name)) return fail('DATABASE_NAME_INVALID', 'Nome do banco esperado inválido.');
  return { ok: true, normalized: name };
}

function validateBucketName(value) {
  const bucket = String(value || '').trim();
  if (!bucket) return fail('BUCKET_REQUIRED', 'Bucket esperado ausente.');
  if (!BUCKET.test(bucket)) return fail('BUCKET_INVALID', 'Bucket esperado inválido.');
  return { ok: true, normalized: bucket };
}

function validatePlanHash(value) {
  const hash = String(value || '').trim().toLowerCase();
  if (!hash) return fail('PLAN_HASH_REQUIRED', 'Hash do plano aprovado ausente.');
  if (!PLAN_HASH.test(hash)) return fail('PLAN_HASH_INVALID', 'Hash do plano aprovado inválido.');
  return { ok: true, normalized: hash };
}

function validateApproverEmail(value) {
  if (value == null || String(value).trim() === '') {
    return fail('APPROVER_REQUIRED', 'Aprovação do plano exige e-mail do responsável.');
  }
  return validateEmail(value);
}

function assertValid(result) {
  if (!result.ok) {
    const error = new Error(result.message);
    error.code = result.code;
    throw error;
  }
  return result.normalized;
}

module.exports = {
  validateRunId,
  validateDatabaseName,
  validateBucketName,
  validatePlanHash,
  validateApproverEmail,
  assertValid,
};
