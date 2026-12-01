require('dotenv').config();
const pool = require('../config/database');

async function main() {
  const justino = 1;

  const reservas = await pool.query(
    `SELECT
       COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE data_nascimento_cliente IS NOT NULL)::int AS com_nascimento,
       COUNT(*) FILTER (
         WHERE data_nascimento_cliente IS NOT NULL
           AND NULLIF(regexp_replace(COALESCE(client_phone, ''), '\\D', '', 'g'), '') IS NOT NULL
       )::int AS com_nascimento_e_fone,
       COUNT(*) FILTER (
         WHERE data_nascimento_cliente IS NOT NULL
           AND EXTRACT(MONTH FROM data_nascimento_cliente::date) = EXTRACT(MONTH FROM (NOW() AT TIME ZONE 'America/Sao_Paulo'))
           AND NULLIF(regexp_replace(COALESCE(client_phone, ''), '\\D', '', 'g'), '') IS NOT NULL
       )::int AS mes_atual_com_fone
     FROM restaurant_reservations
     WHERE establishment_id = $1
       AND (status IS NULL OR LOWER(status) NOT IN ('cancelado', 'cancelled', 'canceled'))`,
    [justino]
  );

  const contacts = await pool.query(
    `SELECT
       COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE birth_date IS NOT NULL)::int AS com_nascimento,
       COUNT(*) FILTER (WHERE birth_date IS NOT NULL AND marketing_opt_in = TRUE)::int AS nascimento_opt_in,
       COUNT(*) FILTER (
         WHERE birth_date IS NOT NULL
           AND marketing_opt_in = TRUE
           AND EXTRACT(MONTH FROM birth_date) = EXTRACT(MONTH FROM (NOW() AT TIME ZONE 'America/Sao_Paulo'))
       )::int AS mes_atual_opt_in
     FROM whatsapp_contacts
     WHERE last_establishment_id = $1`,
    [justino]
  );

  console.log('restaurant_reservations (Justino):', reservas.rows[0]);
  console.log('whatsapp_contacts (Justino):', contacts.rows[0]);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await pool.end();
  });
