-- "Recheck with Yoco" on /admin/payments (lib/payment-recheck.js).
-- Additive only: one nullable column and one new table, so it is safe on a
-- live payment_attempts table that already has rows.
--
-- payment_attempts.rechecked_at: when we last asked Yoco about this open
-- checkout. Only used to take turns (never-asked rows first, then the longest
-- ago), so a few checkouts that stay open at Yoco can't starve the rest.
-- Writing it never changes status, updated_at or history.
--
-- payment_recheck_runs: one row per tenant. started_at throttles the automatic
-- recheck (at most once per 5 minutes across all Worker isolates); the rest is
-- what the admin page shows as "last rechecked".
--
-- Apply after 0003. Until it runs, the recheck does nothing and the admin page
-- says so; /donate, confirm and the webhook don't use either.

ALTER TABLE payment_attempts ADD COLUMN rechecked_at TEXT;

CREATE TABLE IF NOT EXISTS payment_recheck_runs (
  tenant_id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  trigger_kind TEXT CHECK (trigger_kind IS NULL OR trigger_kind IN ('auto', 'button')),
  checked INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  unanswered INTEGER NOT NULL DEFAULT 0
);
