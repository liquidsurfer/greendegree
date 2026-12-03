-- Refunds from Yoco refund.succeeded webhooks (full or partial).
-- Additive only: a new table and a new column with a default, so it is safe on
-- a live payment_attempts table that already has rows.
--
-- payment_refunds holds one row per Yoco refund id. The unique key makes a
-- redelivered event a no-op. payment_attempts.refunded_cents is recomputed from
-- this table in the same D1 batch. Status stays 'succeeded';
-- net received = amount_cents - refunded_cents.
--
-- Normal donations don't touch either one, so code deployed before this runs
-- keeps working. Only refund webhooks fail (503), and Yoco retries them for
-- about 28 hours.

CREATE TABLE IF NOT EXISTS payment_refunds (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  refund_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  checkout_id TEXT,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  refundable_cents INTEGER,
  event_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, refund_id)
);

CREATE INDEX IF NOT EXISTS payment_refunds_tenant_attempt_idx
  ON payment_refunds (tenant_id, attempt_id);

ALTER TABLE payment_attempts
  ADD COLUMN refunded_cents INTEGER NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0);
