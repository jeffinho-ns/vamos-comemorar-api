'use strict';

const PaymentProvider = require('../billing/PaymentProvider');

class MockPaymentProvider extends PaymentProvider {
  static callCount = 0;

  static resetCalls() {
    MockPaymentProvider.callCount = 0;
  }

  get key() {
    return 'mock';
  }

  async createSubscription(input) {
    MockPaymentProvider.callCount += 1;
    if (input && input.simulateTimeout) {
      const error = new Error('timeout_simulado');
      error.status = 504;
      error.maybeCreated = true;
      throw error;
    }
    return {
      provider: 'mock',
      providerSubscriptionId: `mock_sub_${input.externalReference}`,
      status: 'incomplete',
      simulated: true,
      initPoint: null,
    };
  }
}

module.exports = MockPaymentProvider;
