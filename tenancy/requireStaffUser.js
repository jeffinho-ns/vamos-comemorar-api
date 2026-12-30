'use strict';

/**
 * Rotas administrativas de reservas/check-in exigem usuário autenticado.
 * Formulários públicos (criar reserva, capacidade, waitlist do cliente)
 * não usam este guard.
 */
function requireStaffUser(req, res, next) {
  if (!req.user || !req.user.id) {
    return res.status(403).json({
      success: false,
      error: 'Token é necessário',
      message: 'Token é necessário',
    });
  }
  return next();
}

module.exports = requireStaffUser;
