'use strict';

async function storeVersionedQuote(executor, draft, mode, priced) {
  const versionRow = await executor.query(
    `SELECT COALESCE(MAX(version), 0) + 1 AS version FROM meu_backup_db.commercial_quotes WHERE draft_id = $1`,
    [draft.id],
  );
  const quote = await executor.query(
    `INSERT INTO meu_backup_db.commercial_quotes
       (draft_id, version, purpose, total_cents, valid_until)
     VALUES ($1, $2, $3, $4, now() + interval '24 hours')
     RETURNING id, version, purpose, currency, total_cents, valid_until, created_at`,
    [draft.id, versionRow.rows[0].version, mode, priced.totalCents],
  );
  for (const house of priced.lines) {
    await executor.query(
      `INSERT INTO meu_backup_db.commercial_quote_houses
         (quote_id, establishment_ref, package_key, offer_key, offer_version, module_keys,
          standalone_cents, monthly_cents, discount_cents)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        quote.rows[0].id, house.reference, house.packageKey, house.offerKey, house.offerVersion,
        house.modules, house.standaloneCents, house.monthlyCents, house.discountCents,
      ],
    );
  }
  for (const line of priced.quoteLines) {
    await executor.query(
      `INSERT INTO meu_backup_db.commercial_quote_lines
         (quote_id, item_key, price_version_id, currency, interval, quantity, unit_cents, total_cents,
          establishment_ref, package_key, offer_key, offer_version, discount_cents, monthly_cents)
       VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        quote.rows[0].id, line.itemKey, line.currency, line.interval, line.quantity, line.unitCents, line.totalCents,
        line.establishmentRef, line.packageKey, line.offerKey, line.offerVersion, line.discountCents, line.monthlyCents,
      ],
    );
  }
  return { quote: quote.rows[0], lines: priced.quoteLines, houses: priced.lines };
}

async function persistSubscriptionHouses(client, subscriptionId, priced) {
  for (const house of priced.lines) {
    await client.query(
      `INSERT INTO meu_backup_db.commercial_subscription_houses
         (subscription_id, establishment_ref, package_key, offer_key, offer_version, module_keys, monthly_cents, discount_cents)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (subscription_id, establishment_ref) DO NOTHING`,
      [
        subscriptionId, house.reference, house.packageKey, house.offerKey, house.offerVersion,
        house.modules, house.monthlyCents, house.discountCents,
      ],
    );
  }
  for (const line of priced.quoteLines) {
    await client.query(
      `INSERT INTO meu_backup_db.commercial_subscription_items
         (subscription_id, item_key, unit_cents, quantity, status,
          establishment_ref, package_key, offer_key, offer_version, discount_cents, contracted_cents)
       VALUES ($1,$2,$3,$4,'pending',$5,$6,$7,$8,$9,$10)`,
      [
        subscriptionId, line.itemKey, line.unitCents, line.quantity || 1,
        line.establishmentRef, line.packageKey, line.offerKey, line.offerVersion, line.discountCents, line.monthlyCents,
      ],
    );
  }
}

module.exports = { storeVersionedQuote, persistSubscriptionHouses };
