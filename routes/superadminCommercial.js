'use strict';

const express = require('express');
const { superAdminRouter } = require('../middleware/requireSuperAdmin');
const { listOffersWithHistory, createOfferVersion } = require('../commercial/offerVersionAdmin');
const { listUsagePolicies, patchUsagePolicy } = require('../commercial/usagePolicyAdmin');
const {
  listCommercialContracts,
  createCustomContract,
  listCommercialSubscriptions,
} = require('../commercial/customContractsAdmin');
const { listCommercialAudit } = require('../commercial/commercialAudit');

function requestMeta(req) {
  return { method: req.method, url: req.originalUrl };
}

function sendError(res, err) {
  const status = err && err.status ? err.status : 500;
  const error = status === 500 ? 'Erro ao processar operação comercial.' : (err.message || 'requisicao_invalida');
  return res.status(status).json({ success: false, error });
}

module.exports = (pool) => {
  const router = express.Router();
  superAdminRouter(router);

  router.get('/commercial/offers', async (_req, res) => {
    try {
      res.json({ success: true, data: await listOffersWithHistory(pool) });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post('/commercial/offers', async (req, res) => {
    try {
      const created = await createOfferVersion(pool, req.body, req.user, requestMeta(req));
      res.status(201).json({ success: true, data: created });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.get('/commercial/usage-policies', async (_req, res) => {
    try {
      res.json({ success: true, data: await listUsagePolicies(pool) });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.patch('/commercial/usage-policies/:id', async (req, res) => {
    try {
      const updated = await patchUsagePolicy(pool, req.params.id, req.body, req.user, requestMeta(req));
      res.json({ success: true, data: updated });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.get('/commercial/contracts', async (_req, res) => {
    try {
      res.json({ success: true, data: await listCommercialContracts(pool) });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post('/commercial/contracts', async (req, res) => {
    try {
      const created = await createCustomContract(pool, req.body, req.user, requestMeta(req));
      res.status(201).json({ success: true, data: created });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.get('/commercial/audit', async (req, res) => {
    try {
      const data = await listCommercialAudit(pool, { limit: req.query.limit });
      res.json({ success: true, data });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.get('/commercial/subscriptions', async (_req, res) => {
    try {
      const commercial = await listCommercialSubscriptions(pool);
      let legacy = null;
      try {
        const billing = require('../billing/billingService');
        legacy = await billing.getDashboardMetrics(pool);
      } catch (_) {
        legacy = null;
      }
      res.json({ success: true, data: { ...commercial, legacy } });
    } catch (err) {
      sendError(res, err);
    }
  });

  return router;
};
