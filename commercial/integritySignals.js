'use strict';

async function readCommercialIntegrity(db) {
  const payments = await db.query(
    `SELECT invoice_id
       FROM meu_backup_db.commercial_payments
      WHERE status = 'approved'
      GROUP BY invoice_id
     HAVING count(*) > 1`,
  );
  const organizations = await db.query(
    `SELECT s.id
       FROM meu_backup_db.commercial_subscriptions s
       JOIN meu_backup_db.commercial_provisioning_runs r ON r.subscription_id = s.id
       JOIN meu_backup_db.commercial_identity_links l ON l.account_id = s.account_id
      GROUP BY s.id
     HAVING count(DISTINCT l.organization_id) > 1`,
  );
  const failures = await db.query(
    `SELECT id
       FROM meu_backup_db.commercial_provisioning_runs
      WHERE last_error IS NOT NULL AND btrim(last_error) <> ''`,
  );
  return {
    duplicateApprovedPayments: payments.rowCount,
    duplicateOrganizations: organizations.rowCount,
    provisioningWithError: failures.rowCount,
  };
}

module.exports = { readCommercialIntegrity };
