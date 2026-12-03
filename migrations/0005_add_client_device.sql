-- Coarse device note per payment attempt, for the "copy for Yoco" evidence pack
-- on /admin/payments. Additive only: two nullable columns, safe on a live table.
--
-- client_device: a short summary built from a fixed vocabulary, e.g.
--   "iPhone, iOS 18, Safari" or "Android phone, Instagram in-app browser".
--   Never the raw user agent, never an IP address.
-- client_apple_pay: 1 when the page said Apple Pay is available on the device,
--   0 when not, NULL when unknown.
--
-- Written once, by /api/device, shortly after /api/charge creates the row
-- (see lib/client-device.js). charge.js and the ledger never touch them.
-- Kept as long as the donation record; the donor-details retention job
-- (lib/donor-retention.js) leaves them alone.
--
-- Numbered 0005 because feature/yoco-recheck uses 0004. The two are
-- independent, so they can be applied in either order. Until this runs,
-- /api/device saves nothing and the admin page shows "device: not recorded".

ALTER TABLE payment_attempts ADD COLUMN client_device TEXT;
ALTER TABLE payment_attempts ADD COLUMN client_apple_pay INTEGER CHECK (client_apple_pay IS NULL OR client_apple_pay IN (0, 1));
