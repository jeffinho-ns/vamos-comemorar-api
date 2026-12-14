-- PostgreSQL migration: support typed operational service orders.
-- Run against the same database used by the production API.

ALTER TABLE operational_details
  ADD COLUMN IF NOT EXISTS os_type VARCHAR(30);

ALTER TABLE operational_details
  ADD COLUMN IF NOT EXISTS os_number VARCHAR(50);

CREATE INDEX IF NOT EXISTS idx_operational_details_os_type
  ON operational_details (os_type);
