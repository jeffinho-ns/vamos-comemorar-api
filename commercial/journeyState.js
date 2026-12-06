'use strict';

const TRANSITIONS = Object.freeze({
  draft: ['account_created', 'abandoned', 'expired'],
  account_created: ['email_pending', 'abandoned', 'expired'],
  email_pending: ['email_verified', 'abandoned', 'expired'],
  email_verified: ['business_pending'],
  business_pending: ['business_completed', 'abandoned', 'expired'],
  business_completed: ['quote_ready', 'abandoned', 'expired'],
  quote_ready: ['awaiting_checkout', 'quote_ready', 'abandoned', 'expired'],
  awaiting_checkout: ['quote_ready', 'awaiting_provisioning', 'abandoned', 'expired'],
  awaiting_provisioning: ['abandoned', 'expired'],
  abandoned: [],
  expired: [],
});

function assertTransition(from, to) {
  const allowed = TRANSITIONS[from] || [];
  if (!allowed.includes(to)) {
    const error = new Error('transicao_invalida');
    error.status = 409;
    throw error;
  }
  return to;
}

module.exports = { TRANSITIONS, assertTransition };
