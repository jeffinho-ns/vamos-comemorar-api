/**
 * Executa migrations/2026-11-30_birthday_campaigns.sql
 * Uso: node scripts/run_birthday_campaigns_migration.js
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const pool = require('../config/database');

async function main() {
  const file = path.join(__dirname, '..', 'migrations', '2026-11-30_birthday_campaigns.sql');
  const sql = fs.readFileSync(file, 'utf8');
  const client = await pool.connect();
  try {
    await client.query(sql);
    const cols = await client.query(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_name = 'whatsapp_contacts'
          AND column_name IN ('birth_month', 'birth_day')
        ORDER BY column_name`
    );
    const runs = await client.query(
      `SELECT to_regclass('public.birthday_campaign_runs') AS table_name`
    );
    console.log('Migration birthday_campaigns concluída.');
    console.log(
      'Colunas:',
      cols.rows.map((r) => r.column_name).join(', ') || '(nenhuma)'
    );
    console.log('Tabela birthday_campaign_runs:', runs.rows[0]?.table_name || 'ausente');
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Falha na migration:', err.message);
  process.exit(1);
});
