-- Optional donor details from /donate: a name and one contact (email or phone).
-- Additive only: two nullable columns, so it is safe on a live table with rows.
--
-- Both stay NULL for anonymous donors and for rows the webhook recovered.
-- Written once, by /api/donor, shortly after /api/charge creates the row
-- (see lib/donor-details.js). charge.js and the ledger never touch them.
--
-- Apply after 0002. Code that reads these columns (/admin/payments) needs this
-- migration first; /donate keeps taking payments either way.

ALTER TABLE payment_attempts ADD COLUMN donor_name TEXT;
ALTER TABLE payment_attempts ADD COLUMN donor_contact TEXT;
