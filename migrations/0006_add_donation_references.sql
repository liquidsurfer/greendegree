-- Donation references for /donate (lib/donation-reference.js).
-- Additive only: one new table, one nullable column and an index, so it is
-- safe on a live payment_attempts table that already has rows.
--
-- donation_references: one row per short reference (GD-7K4M) handed to a
--   donor when they reach the pay step, for every way of paying. SnapScan and
--   bank-transfer donors type it into their app as the payment reference, so
--   Anne can match it against her statement by hand.
--   A row here is NOT a donation and never counts as money received: nothing
--   in the ledger totals reads this table. amount_cents is what the donor had
--   chosen on screen when the reference was made, not what arrived.
--   donor_name / donor_contact are optional and erased after the same
--   retention period as payment_attempts (lib/donor-retention.js).
--   link_secret_hash: SHA-256 (hex) of a random secret handed only to the
--   browser that made the reference. Linking a card attempt to the reference
--   needs the secret, so knowing the short public code isn't enough. The
--   secret itself is never stored, shown or logged.
--
-- payment_attempts.donation_reference: the reference a card attempt was made
--   under. Written once by /api/donor right after /api/charge creates the row,
--   with the same 15-minute guard as donor details. charge.js never touches it.
--   One reference can have several card attempts (a retry after a failure).
--
-- Apply after 0005. Until it runs, /api/reference answers 503 and /donate
-- falls back to "Use your name as the reference"; card payments are unaffected.

CREATE TABLE IF NOT EXISTS donation_references (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  reference TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  currency TEXT NOT NULL DEFAULT 'ZAR' CHECK (length(currency) = 3),
  donor_name TEXT,
  donor_contact TEXT,
  link_secret_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, reference)
);

CREATE INDEX IF NOT EXISTS donation_references_tenant_created_idx
  ON donation_references (tenant_id, created_at);

ALTER TABLE payment_attempts ADD COLUMN donation_reference TEXT;

CREATE INDEX IF NOT EXISTS payment_attempts_tenant_reference_idx
  ON payment_attempts (tenant_id, donation_reference)
  WHERE donation_reference IS NOT NULL;
