'use strict';

const { priceSelection } = require('./quoteBuilder');
const { isVersionedSelection } = require('./draftSelection');
const { isVersionedJourneyEnabled } = require('./versionedJourneyFlags');
const { priceDraftSelection } = require('./versionedQuote');

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

async function priceDraft(pool, selection, mode) {
  if (isVersionedSelection(selection)) {
    if (!isVersionedJourneyEnabled()) refuse(409, 'jornada_nova_desligada');
    return priceDraftSelection(pool, selection);
  }
  if (!Array.isArray(selection) || !selection.length) refuse(400, 'selecao_vazia');
  return priceSelection(pool, selection, mode);
}

module.exports = { priceDraft };
