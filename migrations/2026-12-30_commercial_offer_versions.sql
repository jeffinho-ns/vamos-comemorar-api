BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path TO meu_backup_db, public;
-- Separate offer versions: never change legacy subscriptions or availability.
CREATE TABLE IF NOT EXISTS commercial_offer_versions (
 id BIGSERIAL PRIMARY KEY,
 offer_key VARCHAR(40) NOT NULL,
 version INTEGER NOT NULL CHECK (version > 0),
 amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
 module_keys TEXT[] NOT NULL CHECK (cardinality(module_keys) > 0),
 currency CHAR(3) NOT NULL DEFAULT 'BRL',
 billing_unit TEXT NOT NULL DEFAULT 'establishment' CHECK (billing_unit = 'establishment'),
 interval TEXT NOT NULL DEFAULT 'month' CHECK (interval = 'month'),
 checkout_enabled BOOLEAN NOT NULL DEFAULT FALSE,
 UNIQUE (offer_key, version)
);
INSERT INTO commercial_offer_versions (offer_key,version,amount_cents,module_keys) VALUES
('cardapio',1,15000,ARRAY['cardapio']),
('reservas',1,45000,ARRAY['reservas']),
('eventos',1,20000,ARRAY['eventos']),
('checkin',1,10000,ARRAY['checkin']),
('promoters',1,10000,ARRAY['promoters']),
('cortesias',1,5000,ARRAY['cortesias']),
('whatsapp',1,25000,ARRAY['whatsapp']),
('sol',1,35000,ARRAY['sol']),
('campanhas',1,30000,ARRAY['campanhas']),
('essencial',1,15000,ARRAY['cardapio']),
('gestao',1,55000,ARRAY['cardapio','reservas']),
('experiencia',1,85000,ARRAY['cardapio','reservas','eventos','checkin','promoters','cortesias']),
('completo',1,120000,ARRAY['cardapio','reservas','eventos','checkin','promoters','cortesias','whatsapp','sol','campanhas'])
ON CONFLICT (offer_key,version) DO NOTHING;
COMMIT;
