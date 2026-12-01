-- One row per checkout attempt. Shared by future merchants via tenant_id.
-- D1 is SQLite. Pages Functions reach this table only through the DB binding.
-- There is no public HTTP API on the database.

CREATE TABLE payment_attempts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'yoco',
  checkout_id TEXT,
  payment_id TEXT,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  currency TEXT NOT NULL DEFAULT 'ZAR' CHECK (length(currency) = 3),
  status TEXT NOT NULL CHECK (status IN ('created', 'succeeded', 'failed', 'cancelled', 'abandoned')),
  provider_status TEXT,
  error_code TEXT,
  error_message TEXT,
  processing_mode TEXT CHECK (processing_mode IS NULL OR processing_mode IN ('live', 'test', 'unknown')),
  last_source TEXT CHECK (last_source IS NULL OR last_source IN ('checkout', 'return', 'webhook')),
  history TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  attempted_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, attempt_id)
);

CREATE INDEX payment_attempts_tenant_status_attempted_idx
  ON payment_attempts (tenant_id, status, attempted_at);

CREATE UNIQUE INDEX payment_attempts_tenant_checkout_uidx
  ON payment_attempts (tenant_id, checkout_id)
  WHERE checkout_id IS NOT NULL;

CREATE INDEX payment_attempts_tenant_payment_idx
  ON payment_attempts (tenant_id, payment_id)
  WHERE payment_id IS NOT NULL;
