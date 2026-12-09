BEGIN;
ALTER TABLE establishment_faq
 ADD COLUMN IF NOT EXISTS validity_type varchar(20) NOT NULL DEFAULT 'legacy',
 ADD COLUMN IF NOT EXISTS valid_from date,
 ADD COLUMN IF NOT EXISTS valid_until date,
 ADD COLUMN IF NOT EXISTS weekdays smallint[],
 ADD COLUMN IF NOT EXISTS priority integer NOT NULL DEFAULT 0;
ALTER TABLE establishment_faq
 ADD COLUMN IF NOT EXISTS start_time time,
 ADD COLUMN IF NOT EXISTS end_time time;
COMMIT;
