'use strict';

const jwt = require('jsonwebtoken');
const { getJwtSecret } = require('../security/jwtSecret');

/**
 * Autenticação opcional: se houver Bearer válido, popula req.user;
 * se não houver token (ou for inválido), segue anônimo.
 */
function optionalAuth(req, res, next) {
  const authHeader = req.headers.authorization || req.headers.Authorization;
  const token =
    authHeader && String(authHeader).startsWith('Bearer ')
      ? String(authHeader).slice(7).trim()
      : null;

  if (!token) return next();

  let secret;
  try {
    secret = getJwtSecret();
  } catch (_) {
    return next();
  }

  jwt.verify(token, secret, (err, user) => {
    if (!err && user && user.token_use !== 'commercial_portal') req.user = user;
    next();
  });
}

module.exports = optionalAuth;
