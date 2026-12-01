require('dotenv').config();
const pool = require('../config/database');

pool
  .query(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_name = 'restaurant_reservations'
        AND column_name IN ('updated_at', 'created_at', 'client_phone', 'data_nascimento_cliente', 'status', 'id')
      ORDER BY 1`
  )
  .then((r) => {
    console.log(r.rows);
    return pool.end();
  })
  .catch(async (e) => {
    console.error(e);
    await pool.end();
    process.exit(1);
  });
