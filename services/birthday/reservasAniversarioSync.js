'use strict';

const {
  JUSTINO_ESTABLISHMENT_ID,
  mapZigClienteRow,
} = require('./birthdayContactMapper');
const { resolveBirthMonth } = require('./birthdayAudience');
const { upsertZigContact } = require('./zigClientesSync');

async function resolveOrganizationId(pool, establishmentId) {
  const placeId = Number(establishmentId);
  if (!Number.isFinite(placeId) || placeId <= 0) return null;
  const r = await pool.query(
    `SELECT organization_id
       FROM meu_backup_db.establishments
      WHERE legacy_place_id = $1 OR legacy_bar_id = $1
      ORDER BY CASE WHEN legacy_place_id = $1 THEN 0 ELSE 1 END
      LIMIT 1`,
    [placeId]
  );
  const org = Number(r.rows[0]?.organization_id);
  return Number.isFinite(org) && org > 0 ? org : null;
}

/**
 * Puxa aniversariantes do mês a partir de restaurant_reservations (Seu Justino).
 * Não força marketing_opt_in. Tags: reserva, aniversario, aniversario-MM.
 */
async function syncReservasAniversarioToContacts(pool, options = {}) {
  const establishmentId = Number(options.establishmentId) || JUSTINO_ESTABLISHMENT_ID;
  const birthMonth = resolveBirthMonth(options.month);

  const result = await pool.query(
    `SELECT DISTINCT ON (
       regexp_replace(COALESCE(client_phone, ''), '\\D', '', 'g')
     )
       client_name AS nome,
       client_phone AS telefone,
       client_email AS email,
       data_nascimento_cliente::date AS data_nascimento
     FROM restaurant_reservations
     WHERE establishment_id = $1
       AND data_nascimento_cliente IS NOT NULL
       AND NULLIF(regexp_replace(COALESCE(client_phone, ''), '\\D', '', 'g'), '') IS NOT NULL
       AND EXTRACT(MONTH FROM data_nascimento_cliente::date)::int = $2
       AND (
         status IS NULL
         OR LOWER(TRIM(status)) NOT IN ('cancelado', 'cancelled', 'canceled')
       )
     ORDER BY
       regexp_replace(COALESCE(client_phone, ''), '\\D', '', 'g'),
       updated_at DESC NULLS LAST,
       id DESC`,
    [establishmentId, birthMonth]
  );

  const orgId = await resolveOrganizationId(pool, establishmentId);
  const monthTag = `aniversario-${String(birthMonth).padStart(2, '0')}`;

  let imported = 0;
  let updated = 0;
  let skipped = 0;

  for (const row of result.rows) {
    const mapped = mapZigClienteRow(
      {
        nome: row.nome,
        telefone: row.telefone,
        email: row.email,
        data_nascimento: row.data_nascimento,
      },
      {
        establishmentId,
        tags: ['reserva', 'aniversario', monthTag],
      }
    );
    if (!mapped.ok || !mapped.birthDate) {
      skipped += 1;
      continue;
    }

    const saved = await upsertZigContact(pool, mapped, orgId);
    if (saved?.inserted) imported += 1;
    else updated += 1;
  }

  return {
    ok: true,
    source: 'restaurant_reservations',
    establishmentId,
    birthMonth,
    totalFound: result.rows.length,
    totalMapped: imported + updated,
    imported,
    updated,
    skipped,
  };
}

module.exports = {
  syncReservasAniversarioToContacts,
};
