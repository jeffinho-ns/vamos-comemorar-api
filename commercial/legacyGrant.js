'use strict';

/**
 * Grant de compatibilidade. Só pode repetir o que o snapshot já habilitou.
 * Não é backfill e não é executado contra o banco nesta fase.
 */

function enabledKeys(rows) {
  return (rows || []).filter((row) => row && row.isEnabled !== false && row.key).map((row) => row.key);
}

function buildGrantFromSnapshot({ organizationModules, establishmentModules }) {
  const orgKeys = [...new Set(enabledKeys(organizationModules))];
  if (!Array.isArray(establishmentModules)) return orgKeys;
  const establishmentKeys = new Set(enabledKeys(establishmentModules));
  return orgKeys.filter((key) => establishmentKeys.has(key));
}

function grantDoesNotExpand(grantKeys, snapshotEnabledKeys) {
  const allowed = new Set(snapshotEnabledKeys || []);
  return (grantKeys || []).every((key) => allowed.has(key));
}

function monthlyAmountUnchanged(beforeCents, afterCents) {
  return Number(beforeCents) === Number(afterCents);
}

function priceVersionStaysOnContract(contracts, replacementVersionId) {
  return (contracts || []).every(
    (contract) => Number(contract.priceVersionId) !== Number(replacementVersionId),
  );
}

module.exports = {
  buildGrantFromSnapshot,
  grantDoesNotExpand,
  monthlyAmountUnchanged,
  priceVersionStaysOnContract,
};
