-- "New donation" email to donations@greendegree.org (lib/donation-notify.js).
-- Additive only: one nullable column, so it is safe on a live table with rows.
--
-- payment_attempts.notified_at: when the email for this paid attempt was sent.
-- The webhook claims it with a guarded UPDATE (only while NULL) before sending,
-- so Yoco redelivering payment.succeeded never sends a second email.
--
-- The UPDATE below marks every donation already paid before this ran as
-- notified, so a late or replayed webhook for an old payment stays quiet.
--
-- Apply after 0006 (donation references); the two touch different columns.
-- Until it runs, the webhook records payments as before and sends no emails (the claim fails and is logged as donation_notify_skipped).

ALTER TABLE payment_attempts ADD COLUMN notified_at TEXT;

UPDATE payment_attempts SET notified_at = updated_at WHERE status = 'succeeded';
