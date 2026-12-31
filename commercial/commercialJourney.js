'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { assertTransition } = require('./journeyState');
const { priceSelection } = require('./quoteBuilder');
const { priceDraft } = require('./draftPricing');
const { readStoredSelection } = require('./draftSelection');
const { reviewDraft } = require('./reviewDraft');
const { assertPilotEmail, isFinancePortalEnabled } = require('./flags');
const { financeForAccount } = require('./billingCore');
const { readOnboarding } = require('./onboardingCore');
const {
  hashSecret,
  validEmail,
  validPhone,
  validPassword,
  signSession,
  issueToken,
  dispatchMail,
  readOutbox,
  readSession,
} = require('./commercialMail');

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

/**
 * Emite o código e entrega por e-mail. Falha de entrega não derruba o cadastro:
 * fica registrada no log com a conta, e um novo pedido reenvia o código.
 */
async function sendJourneyMail(pool, accountId, email, purpose) {
  const token = await issueToken(pool, accountId, purpose);
  const result = await dispatchMail({ to: email, purpose, token });
  if (!result.delivered && result.reason !== 'demonstracao') {
    console.error('[commercial] e-mail da jornada não entregue', { accountId, purpose, reason: result.reason });
  }
  return result;
}

async function setStatus(client, draft, next) {
  assertTransition(draft.status, next);
  await client.query(
    `UPDATE meu_backup_db.commercial_drafts SET status = $2, updated_at = now() WHERE id = $1`,
    [draft.id, next],
  );
  draft.status = next;
}

async function createDraft(pool) {
  const secret = crypto.randomBytes(24).toString('base64url');
  const created = await pool.query(
    `INSERT INTO meu_backup_db.commercial_drafts (public_id, secret_hash, expires_at)
     VALUES ($1, $2, now() + interval '7 days')
     RETURNING public_id, status, expires_at`,
    [crypto.randomUUID(), hashSecret(secret)],
  );
  return { ...created.rows[0], secret };
}

async function loadDraft(pool, publicId, secret) {
  const found = await pool.query(
    `SELECT id, public_id, secret_hash, account_id, status, selection, expires_at
       FROM meu_backup_db.commercial_drafts WHERE public_id = $1`,
    [publicId],
  );
  const draft = found.rows[0];
  const presented = hashSecret(secret);
  const stored = String(draft ? draft.secret_hash : '');
  const sameSecret = draft && presented.length === stored.length
    && crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(stored));
  if (!sameSecret) refuse(404, 'rascunho_nao_encontrado');
  if (new Date(draft.expires_at).getTime() < Date.now() || draft.status === 'expired') {
    await pool.query(
      `UPDATE meu_backup_db.commercial_drafts SET status = 'expired', updated_at = now() WHERE id = $1 AND status <> 'expired'`,
      [draft.id],
    );
    refuse(410, 'rascunho_expirado');
  }
  draft.selection = readStoredSelection(draft.selection);
  return draft;
}

async function saveSelection(pool, draft, keys) {
  await pool.query(
    `UPDATE meu_backup_db.commercial_drafts SET selection = $2::jsonb, updated_at = now() WHERE id = $1`,
    [draft.id, JSON.stringify(keys)],
  );
  draft.selection = keys;
  return draft;
}

async function signup(pool, input) {
  const email = String(input.email || '').trim().toLowerCase();
  const name = String(input.fullName || '').trim();
  if (!name || name.length < 3) refuse(400, 'nome_invalido');
  if (!validEmail(email) || !validPhone(input.phone)) refuse(400, 'contato_invalido');
  if (!validPassword(input.password) || input.password !== input.passwordConfirmation) refuse(400, 'senha_invalida');
  if (input.acceptTerms !== true) refuse(400, 'termos_obrigatorios');
  assertPilotEmail(email);

  const existing = await pool.query(
    `SELECT id, email_verified_at FROM meu_backup_db.commercial_accounts WHERE email = $1`,
    [email],
  );
  if (existing.rows.length) {
    // Conta ainda não verificada: reenvia o código para quem perdeu o primeiro e-mail.
    // A resposta é idêntica nos dois casos para não revelar se o e-mail já existe.
    if (!existing.rows[0].email_verified_at) {
      await sendJourneyMail(pool, existing.rows[0].id, email, 'verify');
    }
    return { ok: true, message: 'Se o e-mail puder receber o cadastro, enviamos a verificação.', next: 'email_pending' };
  }

  const passwordHash = await bcrypt.hash(input.password, 10);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const account = await client.query(
      `INSERT INTO meu_backup_db.commercial_accounts
         (full_name, email, phone, password_hash, terms_accepted_at)
       VALUES ($1, $2, $3, $4, now()) RETURNING id, email`,
      [name, email, String(input.phone).replace(/\D/g, ''), passwordHash],
    );
    const draft = input.draft && input.draft.publicId && input.draft.secret
      ? await loadDraft(pool, input.draft.publicId, input.draft.secret)
      : null;
    if (draft && !draft.account_id) {
      await setStatus(client, draft, 'account_created');
      await setStatus(client, draft, 'email_pending');
      await client.query(
        `UPDATE meu_backup_db.commercial_drafts SET account_id = $2, updated_at = now() WHERE id = $1`,
        [draft.id, account.rows[0].id],
      );
    }
    await client.query('COMMIT');
    await sendJourneyMail(pool, account.rows[0].id, email, 'verify');
    return { ok: true, message: 'Se o e-mail puder receber o cadastro, enviamos a verificação.', next: 'email_pending' };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function consumeToken(pool, rawToken, purpose) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      `SELECT t.id, t.account_id, t.expires_at, t.used_at, a.email, a.full_name, a.session_version
         FROM meu_backup_db.commercial_email_tokens t
         JOIN meu_backup_db.commercial_accounts a ON a.id = t.account_id
        WHERE t.token_hash = $1 AND t.purpose = $2
        FOR UPDATE OF t`,
      [hashSecret(rawToken || ''), purpose],
    );
    const row = found.rows[0];
    if (!row) refuse(401, 'token_invalido');
    if (row.used_at) refuse(401, 'token_reutilizado');
    if (new Date(row.expires_at).getTime() < Date.now()) refuse(401, 'token_expirado');
    const consumed = await client.query(
      `UPDATE meu_backup_db.commercial_email_tokens
          SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING id`,
      [row.id],
    );
    if (!consumed.rows[0]) refuse(401, 'token_reutilizado');
    await client.query('COMMIT');
    return row;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* transação já encerrada */ }
    throw error;
  } finally {
    client.release();
  }
}

async function verifyEmail(pool, rawToken) {
  const row = await consumeToken(pool, rawToken, 'verify');
  await pool.query(
    `UPDATE meu_backup_db.commercial_accounts SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1`,
    [row.account_id],
  );
  const drafts = await pool.query(
    `SELECT id, status FROM meu_backup_db.commercial_drafts WHERE account_id = $1 AND status = 'email_pending'`,
    [row.account_id],
  );
  for (const draft of drafts.rows) {
    assertTransition(draft.status, 'email_verified');
    assertTransition('email_verified', 'business_pending');
    await pool.query(
      `UPDATE meu_backup_db.commercial_drafts SET status = 'business_pending', updated_at = now() WHERE id = $1`,
      [draft.id],
    );
  }
  const token = signSession({ id: row.account_id, email: row.email, session_version: row.session_version });
  return { token, account: { id: row.account_id, email: row.email, name: row.full_name } };
}

async function login(pool, email, password) {
  const found = await pool.query(
    `SELECT id, email, full_name, password_hash, email_verified_at, session_version
       FROM meu_backup_db.commercial_accounts WHERE email = $1`,
    [String(email || '').trim().toLowerCase()],
  );
  const account = found.rows[0];
  const matches = account ? await bcrypt.compare(String(password || ''), account.password_hash) : false;
  if (!account || !matches) refuse(401, 'credenciais_invalidas');
  if (!account.email_verified_at) refuse(403, 'email_nao_verificado');
  return {
    token: signSession(account),
    account: { id: account.id, email: account.email, name: account.full_name },
  };
}

async function requestReset(pool, email) {
  const found = await pool.query(
    `SELECT id, email FROM meu_backup_db.commercial_accounts WHERE email = $1 AND email_verified_at IS NOT NULL`,
    [String(email || '').trim().toLowerCase()],
  );
  if (found.rows[0]) {
    await sendJourneyMail(pool, found.rows[0].id, found.rows[0].email, 'reset');
  }
  return { ok: true, message: 'Se a conta existir, enviamos as instruções.' };
}

async function resetPassword(pool, rawToken, password) {
  if (!validPassword(password)) refuse(400, 'senha_invalida');
  const row = await consumeToken(pool, rawToken, 'reset');
  const passwordHash = await bcrypt.hash(password, 10);
  await pool.query(
    `UPDATE meu_backup_db.commercial_accounts
        SET password_hash = $2, session_version = session_version + 1
      WHERE id = $1`,
    [row.account_id, passwordHash],
  );
  return { ok: true };
}

function normalizeDocument(kind, number) {
  if (!number) return { kind: null, number: null };
  const digits = String(number).replace(/\D/g, '');
  if (kind === 'cpf' && digits.length === 11) return { kind, number: digits };
  if (kind === 'cnpj' && digits.length === 14) return { kind, number: digits };
  refuse(400, 'documento_invalido');
}

const CEP = Object.freeze({
  '01310100': { addressLine: 'Avenida Paulista', city: 'São Paulo', state: 'SP' },
  '22041080': { addressLine: 'Avenida Atlântica', city: 'Rio de Janeiro', state: 'RJ' },
});

function lookupCep(postalCode) {
  const digits = String(postalCode || '').replace(/\D/g, '');
  if (digits.length !== 8) refuse(400, 'cep_invalido');
  return CEP[digits] || null;
}

async function saveBusiness(pool, accountId, body) {
  const legalName = String(body.legalName || '').trim();
  const establishmentName = String(body.establishmentName || '').trim();
  const segment = String(body.segment || '').trim();
  if (legalName.length < 2 || establishmentName.length < 2 || !segment) refuse(400, 'empresa_incompleta');
  const document = normalizeDocument(body.documentKind || null, body.documentNumber || null);
  const address = body.postalCode ? lookupCep(body.postalCode) : null;
  if (body.postalCode && !address && String(body.postalCode).replace(/\D/g, '').length !== 8) {
    refuse(400, 'cep_invalido');
  }
  await pool.query(
    `INSERT INTO meu_backup_db.commercial_businesses
       (account_id, legal_name, trade_name, document_kind, document_number, segment, phone, email,
        postal_code, address_line, city, state, establishment_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (account_id) DO UPDATE SET
       legal_name = EXCLUDED.legal_name,
       trade_name = EXCLUDED.trade_name,
       document_kind = EXCLUDED.document_kind,
       document_number = EXCLUDED.document_number,
       segment = EXCLUDED.segment,
       phone = EXCLUDED.phone,
       email = EXCLUDED.email,
       postal_code = EXCLUDED.postal_code,
       address_line = EXCLUDED.address_line,
       city = EXCLUDED.city,
       state = EXCLUDED.state,
       establishment_name = EXCLUDED.establishment_name`,
    [
      accountId, legalName, body.tradeName || null, document.kind, document.number, segment,
      body.phone || null, body.email || null,
      body.postalCode ? String(body.postalCode).replace(/\D/g, '') : null,
      (address && address.addressLine) || body.addressLine || null,
      (address && address.city) || body.city || null,
      (address && address.state) || body.state || null,
      establishmentName,
    ],
  );
  await pool.query(
    `UPDATE meu_backup_db.commercial_drafts
        SET status = 'business_completed', updated_at = now()
      WHERE account_id = $1 AND status = 'business_pending'`,
    [accountId],
  );
  return { ok: true, cepMock: Boolean(address), officialIdentityCheck: false };
}

async function hasOperationalAccess(pool, accountId) {
  const found = await pool.query(
    `SELECT l.user_id, a.email
       FROM meu_backup_db.commercial_identity_links l
       JOIN meu_backup_db.commercial_accounts a ON a.id = l.account_id
       JOIN meu_backup_db.commercial_provisioning_runs r
         ON r.account_id = l.account_id
        AND r.organization_id = l.organization_id
        AND r.status = 'completed'
       JOIN meu_backup_db.commercial_grants g
         ON g.organization_id = l.organization_id AND g.is_enabled = TRUE
      WHERE l.account_id = $1 AND l.link_kind = 'owner_explicit'
      LIMIT 1`,
    [accountId],
  );
  const row = found.rows[0];
  if (!row) return false;
  if (row.user_id) return true;
  const occupied = await pool.query(
    `SELECT id FROM public.users WHERE lower(email) = lower($1) LIMIT 1`,
    [row.email],
  );
  return !occupied.rows[0];
}

async function portalSnapshot(pool, accountId) {
  const account = await pool.query(
    `SELECT id, full_name, email, phone, email_verified_at IS NOT NULL AS email_verified
       FROM meu_backup_db.commercial_accounts WHERE id = $1`,
    [accountId],
  );
  if (!account.rows[0]) refuse(401, 'sessao_invalida');
  const business = await pool.query(
    `SELECT legal_name, trade_name, document_kind, segment, city, state, establishment_name
       FROM meu_backup_db.commercial_businesses WHERE account_id = $1`,
    [accountId],
  );
  const draft = await pool.query(
    `SELECT public_id, status, selection, expires_at
       FROM meu_backup_db.commercial_drafts WHERE account_id = $1
       ORDER BY id DESC LIMIT 1`,
    [accountId],
  );
  const quote = draft.rows[0]
    ? await pool.query(
      `SELECT q.version, q.purpose, q.total_cents, q.currency, q.valid_until, q.created_at
         FROM meu_backup_db.commercial_quotes q
         JOIN meu_backup_db.commercial_drafts d ON d.id = q.draft_id
        WHERE d.account_id = $1
        ORDER BY q.id DESC LIMIT 1`,
      [accountId],
    )
    : { rows: [] };
  const checkout = await pool.query(
    `SELECT public_id, status, provider
       FROM meu_backup_db.commercial_checkouts
      WHERE account_id = $1
      ORDER BY id DESC
      LIMIT 1`,
    [accountId],
  );
  let billing = { invoices: [], payments: [], note: 'Nenhuma cobrança foi criada.' };
  if (isFinancePortalEnabled()) {
    const finance = await financeForAccount(pool, accountId);
    if (finance.subscription) {
      billing = {
        invoices: finance.invoices,
        payments: finance.payments,
        subscription: finance.subscription,
        items: finance.items,
        pendingChange: finance.pendingChange,
        note: 'Fatura comercial. Não é documento fiscal.',
        simulated: (checkout.rows[0]?.provider || 'mock') !== 'mercadopago',
      };
    }
  }
  const selection = draft.rows[0] ? draft.rows[0].selection : null;
  const houses = selection && !Array.isArray(selection) && Array.isArray(selection.establishments)
    ? selection.establishments
    : [];
  return {
    account: account.rows[0],
    business: business.rows[0] || null,
    draft: draft.rows[0] || null,
    checkout: checkout.rows[0] || null,
    quote: quote.rows[0] || null,
    billing,
    houses,
    onboarding: await readOnboarding(pool, accountId),
    operationalAccess: await hasOperationalAccess(pool, accountId),
  };
}

async function changePassword(pool, accountId, currentPassword, nextPassword) {
  if (!validPassword(nextPassword)) refuse(400, 'senha_invalida');
  const found = await pool.query(
    `SELECT password_hash FROM meu_backup_db.commercial_accounts WHERE id = $1`,
    [accountId],
  );
  const matches = found.rows[0] && await bcrypt.compare(String(currentPassword || ''), found.rows[0].password_hash);
  if (!matches) refuse(401, 'credenciais_invalidas');
  const updated = await pool.query(
    `UPDATE meu_backup_db.commercial_accounts
        SET password_hash = $2, session_version = session_version + 1
      WHERE id = $1
      RETURNING id, email, session_version`,
    [accountId, await bcrypt.hash(nextPassword, 10)],
  );
  return { ok: true, token: signSession(updated.rows[0]) };
}

module.exports = {
  createDraft,
  loadDraft,
  saveSelection,
  signup,
  verifyEmail,
  login,
  requestReset,
  resetPassword,
  saveBusiness,
  lookupCep,
  reviewDraft,
  priceSelection,
  priceDraft,
  portalSnapshot,
  changePassword,
  readSession,
  readOutbox,
};
