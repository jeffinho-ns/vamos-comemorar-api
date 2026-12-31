'use strict';

const { assertTransition } = require('./journeyState');
const { priceDraft } = require('./draftPricing');
const { readStoredSelection, isVersionedSelection } = require('./draftSelection');
const { storeVersionedQuote } = require('./persistVersionedQuote');
const { priceSelection } = require('./quoteBuilder');

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

async function storeQuote(executor, draft, mode) {
  const priced = await priceSelection(executor, draft.selection, mode);
  const versionRow = await executor.query(
    `SELECT COALESCE(MAX(version), 0) + 1 AS version FROM meu_backup_db.commercial_quotes WHERE draft_id = $1`,
    [draft.id],
  );
  const version = versionRow.rows[0].version;
  const quote = await executor.query(
    `INSERT INTO meu_backup_db.commercial_quotes
       (draft_id, version, purpose, total_cents, valid_until)
     VALUES ($1, $2, $3, $4, now() + interval '24 hours')
     RETURNING id, version, purpose, currency, total_cents, valid_until, created_at`,
    [draft.id, version, mode, priced.totalCents],
  );
  for (const line of priced.lines) {
    await executor.query(
      `INSERT INTO meu_backup_db.commercial_quote_lines
         (quote_id, item_key, price_version_id, currency, interval, quantity, unit_cents, total_cents)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [quote.rows[0].id, line.itemKey, line.priceVersionId, line.currency, line.interval, line.quantity, line.unitCents, line.totalCents],
    );
  }
  return { quote: quote.rows[0], lines: priced.lines };
}

async function reviewDraft(pool, draft, mode, accountId) {
  if (!draft.account_id || Number(draft.account_id) !== Number(accountId)) refuse(404, 'rascunho_nao_encontrado');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const locked = await client.query(
      `SELECT id, account_id, status, selection
         FROM meu_backup_db.commercial_drafts WHERE id = $1 FOR UPDATE`,
      [draft.id],
    );
    const current = locked.rows[0];
    if (!current || Number(current.account_id) !== Number(accountId)) refuse(404, 'rascunho_nao_encontrado');
    const account = await client.query(
      `SELECT email_verified_at FROM meu_backup_db.commercial_accounts WHERE id = $1`,
      [accountId],
    );
    if (!account.rows[0] || !account.rows[0].email_verified_at) refuse(403, 'identidade_nao_verificada');
    const business = await client.query(
      `SELECT 1 FROM meu_backup_db.commercial_businesses WHERE account_id = $1`,
      [accountId],
    );
    if (!business.rows.length || !['business_completed', 'quote_ready', 'awaiting_checkout'].includes(current.status)) {
      refuse(409, 'empresa_pendente');
    }
    const latest = await client.query(
      `SELECT id, version, purpose, currency, total_cents, valid_until, created_at
         FROM meu_backup_db.commercial_quotes WHERE draft_id = $1
         ORDER BY version DESC LIMIT 1`,
      [draft.id],
    );
    if (latest.rows[0] && new Date(latest.rows[0].valid_until).getTime() < Date.now()) {
      refuse(409, 'cotacao_expirada');
    }
    current.selection = readStoredSelection(current.selection);
    const priced = await priceDraft(client, current.selection, mode);
    let stored;
    if (latest.rows[0]) {
      if (Number(latest.rows[0].total_cents) !== priced.totalCents) refuse(409, 'cotacao_desatualizada');
      stored = { quote: latest.rows[0], lines: priced.quoteLines || priced.lines, houses: priced.lines };
    } else if (isVersionedSelection(current.selection)) {
      stored = await storeVersionedQuote(client, current, mode, priced);
    } else {
      stored = await storeQuote(client, current, mode);
    }
    let status = current.status;
    if (status === 'business_completed') {
      assertTransition(status, 'quote_ready');
      status = 'quote_ready';
    }
    if (status === 'quote_ready') {
      assertTransition(status, 'awaiting_checkout');
      status = 'awaiting_checkout';
    }
    await client.query(
      `UPDATE meu_backup_db.commercial_drafts SET status = $2, updated_at = now() WHERE id = $1`,
      [draft.id, status],
    );
    await client.query('COMMIT');
    return { ...stored, status, activatesModules: false, provisionsOperations: false };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* transação já encerrada */ }
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { reviewDraft };
