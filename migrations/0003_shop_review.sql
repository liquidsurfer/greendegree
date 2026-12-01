-- Upgrade a database that already applied the first version of 0002.
-- Fresh installs: run 0002 (current) and this file. 0002 creates rate_limits
-- with IF NOT EXISTS, and this file rebuilds orders so status can be
-- refund_due and customer details can be marked purged.
-- Safe to run once. A second run copies orders again and clears pii_purged_at.

CREATE TABLE orders_v2 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  order_number TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'catalog' CHECK (kind IN ('catalog', 'custom')),
  product_id TEXT,
  items TEXT NOT NULL,
  custom_spec TEXT,
  production_status TEXT,
  quote_cents INTEGER,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  address_line TEXT NOT NULL DEFAULT '',
  suburb TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  postal_code TEXT NOT NULL DEFAULT '',
  delivery_method TEXT NOT NULL DEFAULT '' CHECK (delivery_method IN ('', 'collection', 'bike', 'courier')),
  delivery_zone TEXT NOT NULL DEFAULT '',
  delivery_label TEXT NOT NULL DEFAULT '',
  delivery_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (delivery_fee_cents >= 0),
  item_title TEXT NOT NULL DEFAULT '',
  item_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (item_price_cents >= 0),
  total_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'dispatched', 'delivered', 'collected', 'cancelled', 'refund_due')),
  attempt_id TEXT,
  yoco_checkout_id TEXT,
  yoco_payment_id TEXT,
  reserved_until TEXT,
  paid_at TEXT,
  dispatched_at TEXT,
  delivered_at TEXT,
  confirmation_sent_at TEXT,
  dispatched_email_at TEXT,
  pii_purged_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, order_number),
  CHECK (
    (kind = 'catalog' AND product_id IS NOT NULL)
    OR kind = 'custom'
  )
);

INSERT INTO orders_v2 (
  id, tenant_id, order_number, kind, product_id, items, custom_spec, production_status, quote_cents,
  customer_name, customer_email, customer_phone, address_line, suburb, city, postal_code,
  delivery_method, delivery_zone, delivery_label, delivery_fee_cents, item_title, item_price_cents,
  total_cents, notes, status, attempt_id, yoco_checkout_id, yoco_payment_id, reserved_until,
  paid_at, dispatched_at, delivered_at, confirmation_sent_at, dispatched_email_at, created_at, updated_at
)
SELECT
  id, tenant_id, order_number, kind, product_id, items, custom_spec, production_status, quote_cents,
  customer_name, customer_email, customer_phone, address_line, suburb, city, postal_code,
  delivery_method, delivery_zone, delivery_label, delivery_fee_cents, item_title, item_price_cents,
  total_cents, notes, status, attempt_id, yoco_checkout_id, yoco_payment_id, reserved_until,
  paid_at, dispatched_at, delivered_at, confirmation_sent_at, dispatched_email_at, created_at, updated_at
FROM orders;

DROP TABLE orders;
ALTER TABLE orders_v2 RENAME TO orders;

CREATE INDEX orders_tenant_status_idx ON orders (tenant_id, status, created_at);
CREATE INDEX orders_tenant_attempt_idx ON orders (tenant_id, attempt_id);
CREATE INDEX orders_tenant_checkout_idx ON orders (tenant_id, yoco_checkout_id);

CREATE TABLE IF NOT EXISTS rate_limits (
  tenant_id TEXT NOT NULL,
  bucket TEXT NOT NULL,
  subject TEXT NOT NULL,
  count INTEGER NOT NULL,
  window_start TEXT NOT NULL,
  locked_until TEXT,
  PRIMARY KEY (tenant_id, bucket, subject)
);
