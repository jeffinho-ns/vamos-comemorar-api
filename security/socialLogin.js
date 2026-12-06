'use strict';

const express = require('express');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const { getJwtSecret } = require('./jwtSecret');
const { buildTokenPayload } = require('../tenancy/jwtClaims');
const { isUserOrganizationSuspended } = require('../tenancy/organizationSuspension');

/**
 * O e-mail do corpo não identifica ninguém.
 * A sessão só sai depois da verificação criptográfica do idToken.
 */
async function verifyGoogleIdToken(idToken) {
  const audience = process.env.GOOGLE_CLIENT_ID;
  if (!audience) {
    const error = new Error('provider_not_configured');
    error.status = 503;
    throw error;
  }
  const client = new OAuth2Client(audience);
  const ticket = await client.verifyIdToken({ idToken, audience });
  const payload = ticket.getPayload() || {};
  if (!payload.email || payload.email_verified === false) {
    const error = new Error('provider_token_invalid');
    error.status = 401;
    throw error;
  }
  return {
    email: String(payload.email).trim().toLowerCase(),
    name: payload.name || null,
    emailVerified: true,
    provider: 'google',
  };
}

async function authenticateSocialLogin({ pool, body, verifyIdToken }) {
  const idToken = body && (body.idToken || body.id_token);
  if (!idToken || typeof verifyIdToken !== 'function') {
    const error = new Error('provider_token_required');
    error.status = 401;
    throw error;
  }

  let identity;
  try {
    identity = await verifyIdToken(idToken);
  } catch (err) {
    if (err && err.status) throw err;
    const error = new Error('provider_token_invalid');
    error.status = 401;
    throw error;
  }
  if (!identity || identity.emailVerified !== true || !identity.email) {
    const error = new Error('provider_token_invalid');
    error.status = 401;
    throw error;
  }

  const email = String(identity.email).trim().toLowerCase();
  const provider = identity.provider || 'google';
  const found = await pool.query(
    `SELECT id, email, role, COALESCE(is_super_admin, FALSE) AS is_super_admin, name
       FROM users
      WHERE LOWER(email) = LOWER($1)
      LIMIT 1`,
    [email],
  );

  let user = found.rows[0];
  if (!user) {
    const inserted = await pool.query(
      `INSERT INTO users (name, email, role, provider)
       VALUES ($1, $2, 'Cliente', $3)
       RETURNING id, email, role, COALESCE(is_super_admin, FALSE) AS is_super_admin, name`,
      [identity.name || email, email, provider],
    );
    user = inserted.rows[0];
  }

  if (!user.is_super_admin && (await isUserOrganizationSuspended(pool, user.id))) {
    const error = new Error('organization_suspended');
    error.status = 403;
    throw error;
  }

  const payload = await buildTokenPayload(pool, {
    id: user.id,
    email: user.email,
    role: user.role || 'Cliente',
    is_super_admin: user.is_super_admin,
  });
  const token = jwt.sign(payload, getJwtSecret(), { expiresIn: '7d' });
  return {
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    },
  };
}

function createSocialRouter({ pool, verifyIdToken }) {
  const router = express.Router();
  async function respond(req, res) {
    try {
      const result = await authenticateSocialLogin({ pool, body: req.body, verifyIdToken });
      res.json(result);
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) console.error('Erro ao autenticar:', error);
      res.status(status).json({ message: error.message || 'Erro no servidor' });
    }
  }
  router.post('/google', respond);
  router.post('/login', respond);
  return router;
}

module.exports = {
  verifyGoogleIdToken,
  authenticateSocialLogin,
  createSocialRouter,
};
