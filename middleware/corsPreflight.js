'use strict';

function createCorsPreflight(config) {
  const cors = (config && config.server && config.server.cors) || {};
  const allowedOrigins = cors.origin || [];
  return function corsPreflight(req, res, next) {
    if (req.method === 'OPTIONS') {
      const origin = req.headers.origin;
      if (origin && allowedOrigins.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader(
          'Access-Control-Allow-Methods',
          (cors.methods || ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']).join(', ')
        );
        res.setHeader(
          'Access-Control-Allow-Headers',
          (cors.allowedHeaders || ['Content-Type', 'Authorization', 'X-Requested-With', 'Content-Length']).join(', ')
        );
        res.setHeader('Access-Control-Max-Age', String(cors.maxAge || 86400));
      }
      return res.status(204).end();
    }
    return next();
  };
}

module.exports = { createCorsPreflight };
