SET search_path TO meu_backup_db, public;

CREATE TABLE IF NOT EXISTS restaurant_reservations (
  id SERIAL PRIMARY KEY,
  client_name VARCHAR(160) NOT NULL,
  client_phone VARCHAR(40),
  client_email VARCHAR(160),
  data_nascimento_cliente DATE,
  reservation_date DATE NOT NULL,
  reservation_time TIME NOT NULL,
  number_of_people INTEGER NOT NULL,
  area_id INTEGER,
  table_number VARCHAR(80),
  status VARCHAR(40) NOT NULL DEFAULT 'NOVA',
  origin VARCHAR(40),
  notes TEXT,
  created_by INTEGER,
  establishment_id INTEGER NOT NULL,
  evento_id INTEGER,
  blocks_entire_area BOOLEAN NOT NULL DEFAULT FALSE,
  area_display_name VARCHAR(160),
  event_type VARCHAR(80),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
