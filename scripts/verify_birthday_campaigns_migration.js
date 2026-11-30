require('dotenv').config();
const pool = require('../config/database');

async function main() {
  const tables = await pool.query(
    `SELECT table_schema, table_name
       FROM information_schema.tables
      WHERE table_name = 'birthday_campaign_runs'`
  );
  const indexes = await pool.query(
    `SELECT indexname FROM pg_indexes WHERE indexname LIKE '%birth%'`
  );
  const cols = await pool.query(
    `SELECT column_name, is_generated
       FROM information_schema.columns
      WHERE table_name = 'whatsapp_contacts'
        AND column_name IN ('birth_month', 'birth_day')
      ORDER BY column_name`
  );
  console.log('tables', tables.rows);
  console.log('indexes', indexes.rows);
  console.log('cols', cols.rows);
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await pool.end();
  });
