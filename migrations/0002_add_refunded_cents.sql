-- Money Yoco has refunded on an attempt (refund.succeeded webhooks, full or partial).
-- Status stays 'succeeded'; net received = amount_cents - refunded_cents.
-- Apply before deploying the code that writes it. Until then refund webhooks
-- get a 503 and Yoco retries them for about 28 hours.

ALTER TABLE payment_attempts
  ADD COLUMN refunded_cents INTEGER NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0);
