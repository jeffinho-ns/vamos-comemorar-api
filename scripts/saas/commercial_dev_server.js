'use strict';

/**
 * Servidor local só da jornada comercial.
 * Não carrega workers, WhatsApp, filas nem o pool de config/database.js.
 */
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const { assertIsolatedDatabase } = require('./assert_isolated_database');
const { localDevMockGateway } = require('../../commercial/flags');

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
process.env.SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED = localDevMockGateway();
process.env.SAAS_COMMERCIAL_WEBHOOKS_ENABLED = 'on';
process.env.SAAS_COMMERCIAL_FINANCE_PORTAL_ENABLED = 'on';
process.env.SAAS_COMMERCIAL_SUBSCRIPTION_CHANGES_ENABLED = 'on';
process.env.SAAS_SELF_SERVICE_ONBOARDING_ENABLED = 'on';
process.env.SAAS_SELF_SERVICE_PROVISIONING_ENABLED = 'on';
process.env.COMMERCIAL_PRICING_PREVIEW_ENABLED = 'true';
process.env.SAAS_COMMERCIAL_DATABASE_MODE = 'isolated';

const pool = new Pool({ connectionString, max: 4 });
const app = express();
app.set('pool', pool);
app.use(cors({ origin: ['http://127.0.0.1:3020', 'http://localhost:3020'] }));
app.use(express.json());
const operational = require('../../routes/operationalPublicRead')(pool);
app.use('/api/cardapio', operational.cardapio);
app.use('/api/places', operational.places);
app.use('/api/restaurant-areas', operational.areas);
app.use('/api/restaurant-tables', operational.tables);
const reservations = require('../../routes/operationalReservations')(pool);
app.use('/api/restaurant-reservations', reservations.reservations);
app.use('/api/large-reservations', reservations.large);
app.use('/api/walk-ins', reservations.walkIns);
app.use('/api/waitlist', reservations.waitlist);
app.use('/api/restaurant-reservation-blocks', reservations.blocks);
app.use('/api/restaurant-reservation-settings', reservations.settings);
app.use('/api/admin/guest-lists', reservations.guestLists);
app.use('/api', require('../../routes/operationalSession')(pool));
app.use('/api/commercial', require('../../routes/commercialPortal')(pool));
app.use('/api/superadmin', require('../../routes/superadminCommercial')(pool));

const port = Number(process.env.COMMERCIAL_PORT || 3016);
app.listen(port, '127.0.0.1', () => {
  const gateway = process.env.SAAS_COMMERCIAL_MOCK_GATEWAY_ENABLED === 'on' ? 'mock' : 'sandbox';
  console.log(`Portal comercial local em 127.0.0.1:${port} gateway=${gateway}`);
});
