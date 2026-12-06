'use strict';

/**
 * Servidor local só da jornada comercial.
 * Não carrega workers, WhatsApp, filas nem o pool de config/database.js.
 */
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const { assertIsolatedDatabase } = require('./assert_isolated_database');

const connectionString = process.env.SAAS_TEST_DATABASE_URL;
assertIsolatedDatabase(connectionString, { DATABASE_URL: connectionString });
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'Phase2-Local-Portal-Secret-32chars!';
}
process.env.SAAS_COMMERCIAL_PORTAL_ENABLED = 'on';
process.env.SAAS_COMMERCIAL_DEMO_ENABLED = 'on';
process.env.SAAS_COMMERCIAL_OUTBOX_ENABLED = 'on';
process.env.SAAS_COMMERCIAL_BILLING_ENABLED = 'on';
process.env.SAAS_COMMERCIAL_CHECKOUT_ENABLED = 'on';
process.env.SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED = 'on';
process.env.SAAS_COMMERCIAL_WEBHOOKS_ENABLED = 'on';
process.env.SAAS_COMMERCIAL_FINANCE_PORTAL_ENABLED = 'on';
process.env.SAAS_COMMERCIAL_SUBSCRIPTION_CHANGES_ENABLED = 'on';

const pool = new Pool({ connectionString, max: 4 });
const app = express();
app.use(cors({ origin: ['http://127.0.0.1:3020', 'http://localhost:3020'] }));
app.use(express.json());
app.use('/api/commercial', require('../../routes/commercialPortal')(pool));

const port = Number(process.env.COMMERCIAL_PORT || 3016);
app.listen(port, '127.0.0.1', () => {
  console.log(`Portal comercial local em 127.0.0.1:${port}`);
});
