'use strict';

const jwt = require('jsonwebtoken');
const { getJwtSecret } = require('./jwtSecret');
const { loadUserScope, canAccessEstablishment } = require('../tenancy/tenantScope');

function inboxRoom(establishmentId) {
  return `whatsapp_inbox_est_${Number(establishmentId)}`;
}

function emitInboxUpdate(io, payload = {}) {
  if (!io || typeof io.to !== 'function') return;
  const establishmentId = Number(payload.establishmentId ?? payload.establishment_id);
  const event = { type: payload.type || 'refresh' };
  if (Number.isFinite(establishmentId) && establishmentId > 0) {
    io.to(inboxRoom(establishmentId)).emit('whatsapp_inbox_update', event);
  }
  io.to('whatsapp_inbox_admin').emit('whatsapp_inbox_update', event);
}

function readSocketToken(socket) {
  const auth = socket?.handshake?.auth || {};
  const header = socket?.handshake?.headers?.authorization || '';
  if (typeof auth.token === 'string' && auth.token.trim()) return auth.token.trim();
  if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
    return header.slice(7).trim();
  }
  return '';
}

function verifySocketUser(socket) {
  const token = readSocketToken(socket);
  if (!token) return null;
  try {
    return jwt.verify(token, getJwtSecret());
  } catch (_) {
    return null;
  }
}

async function joinInboxRooms(socket, pool) {
  const user = socket?.data?.user;
  if (!user || !pool) return [];
  const scope = await loadUserScope(pool, user);
  if (scope.isAdmin === true || user.is_super_admin === true) {
    socket.join('whatsapp_inbox_admin');
    socket.data.inboxAdmin = true;
    return ['whatsapp_inbox_admin'];
  }
  const ids = Array.isArray(scope.establishmentIds) ? scope.establishmentIds : [];
  const joined = [];
  for (const id of ids) {
    if (!canAccessEstablishment(scope, id)) continue;
    const room = inboxRoom(id);
    socket.join(room);
    joined.push(room);
  }
  return joined;
}

module.exports = {
  inboxRoom,
  emitInboxUpdate,
  verifySocketUser,
  joinInboxRooms,
};
