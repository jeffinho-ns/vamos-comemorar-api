-- Campanhas de aniversário (Seu Justino / Zig)
-- birth_month/day aceleram filtro mensal; birthday_campaign_runs evita disparo duplicado.

ALTER TABLE whatsapp_contacts
  ADD COLUMN IF NOT EXISTS birth_month smallint
    GENERATED ALWAYS AS (
      CASE WHEN birth_date IS NULL THEN NULL
           ELSE EXTRACT(MONTH FROM birth_date)::smallint
      END
    ) STORED;

ALTER TABLE whatsapp_contacts
  ADD COLUMN IF NOT EXISTS birth_day smallint
    GENERATED ALWAYS AS (
      CASE WHEN birth_date IS NULL THEN NULL
           ELSE EXTRACT(DAY FROM birth_date)::smallint
      END
    ) STORED;

CREATE INDEX IF NOT EXISTS idx_whatsapp_contacts_birth_month_est
  ON whatsapp_contacts (last_establishment_id, birth_month)
  WHERE birth_date IS NOT NULL;

CREATE TABLE IF NOT EXISTS birthday_campaign_runs (
  id BIGSERIAL PRIMARY KEY,
  establishment_id INTEGER NOT NULL,
  year_month CHAR(7) NOT NULL,
  campaign_id INTEGER,
  batch_id INTEGER,
  status TEXT NOT NULL DEFAULT 'prepared',
  audience_count INTEGER NOT NULL DEFAULT 0,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (establishment_id, year_month)
);

CREATE INDEX IF NOT EXISTS idx_birthday_campaign_runs_status
  ON birthday_campaign_runs (status, year_month);
