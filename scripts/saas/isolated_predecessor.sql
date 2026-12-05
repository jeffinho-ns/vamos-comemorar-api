-- Schema mínimo para validar a 026 num banco vazio de teste.
-- Não é migration de produção e não copia dado de cliente.
CREATE SCHEMA IF NOT EXISTS meu_backup_db;

CREATE TABLE IF NOT EXISTS public.users (
  id SERIAL PRIMARY KEY,
  email VARCHAR(255),
  organization_id INTEGER
);
