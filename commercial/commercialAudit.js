'use strict';

const COMMERCIAL_AUDIT_TYPES = Object.freeze([
  'commercial_offer_version',
  'commercial_usage_policy',
  'commercial_contract',
]);

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

function commercialAuditPayload({ actionType, resourceId, reason, extra, actor }) {
  if (!COMMERCIAL_AUDIT_TYPES.includes(actionType)) refuse(400, 'auditoria_invalida');
  return {
    userId: actor && actor.id ? actor.id : null,
    userName: (actor && (actor.name || actor.email)) || 'superadmin',
    userEmail: (actor && actor.email) || null,
    userRole: (actor && actor.role) || 'admin',
    actionType,
    actionDescription: reason || actionType,
    resourceType: 'commercial',
    resourceId: Number.isInteger(Number(resourceId)) ? Number(resourceId) : null,
    additionalData: { ...(extra || {}), reason: reason || null },
  };
}

async function recordCommercialAudit(pool, input) {
  const payload = commercialAuditPayload(input);
  await pool.query(
    `INSERT INTO action_logs (
       user_id, user_name, user_email, user_role,
       action_type, action_description, resource_type, resource_id,
       request_method, request_url, status, additional_data
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'success',$11::jsonb)`,
    [
      payload.userId,
      payload.userName,
      payload.userEmail,
      payload.userRole,
      payload.actionType,
      payload.actionDescription,
      payload.resourceType,
      payload.resourceId,
      input.method || null,
      input.url || null,
      JSON.stringify(payload.additionalData),
    ],
  );
  return payload;
}

async function listCommercialAudit(pool, { limit = 50 } = {}) {
  const size = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const { rows } = await pool.query(
    `SELECT id, user_id, user_name, user_email, user_role, action_type, action_description,
            resource_type, resource_id, status, additional_data, created_at
       FROM action_logs
      WHERE action_type = ANY($1::text[])
      ORDER BY created_at DESC
      LIMIT $2`,
    [COMMERCIAL_AUDIT_TYPES, size],
  );
  return rows;
}

module.exports = {
  COMMERCIAL_AUDIT_TYPES,
  commercialAuditPayload,
  recordCommercialAudit,
  listCommercialAudit,
};
