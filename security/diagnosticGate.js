'use strict';

const jwt = require('jsonwebtoken');
const { getJwtSecret } = require('./jwtSecret');

/**
 * Diagnósticos que falam com Cloudinary ou Firebase ficam fechados
 * até ENABLE_DIAGNOSTIC_ROUTES=on e um JWT de superadmin.
 * Não revela configuração nem chama o provedor quando recusa.
 */
function denyDiagnostic(req, res) {
  if (process.env.ENABLE_DIAGNOSTIC_ROUTES !== 'on') {
    res.status(404).json({ success: false, error: 'not_found' });
    return true;
  }
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) {
    res.status(403).json({ success: false, error: 'forbidden' });
    return true;
  }
  try {
    const user = jwt.verify(token, getJwtSecret());
    if (!user || user.is_super_admin !== true) {
      res.status(403).json({ success: false, error: 'forbidden' });
      return true;
    }
  } catch (_) {
    res.status(403).json({ success: false, error: 'forbidden' });
    return true;
  }
  return false;
}

module.exports = { denyDiagnostic };
