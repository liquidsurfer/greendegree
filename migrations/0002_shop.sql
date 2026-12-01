-- Shop catalogue, orders, and admin logins for one tenant.
-- Pages Functions reach these tables only through the DB binding.
-- PAYMENTS_TENANT_ID defaults to 'greendegree' (see lib/payment-ledger.js).
--
-- kind = 'catalog' is the live one-of-a-kind shop.
-- kind = 'custom' is reserved for a later "design a bag" request:
--   customer picks fabrics and style, the owner quotes, the maker sews.
--   custom_spec holds { style, fabrics, notes, photoKeys }.
--   production_status holds new | quoted | accepted | cutting | sewing | ready | handed_over.
--   quote_cents is the owner's price and must never be returned to the maker role.
-- Nothing in this release writes kind = 'custom'.

CREATE TABLE products (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_cents INTEGER NOT NULL CHECK (price_cents > 0),
  status TEXT NOT NULL CHECK (status IN ('available', 'reserved', 'sold', 'hidden')),
  sold_at TEXT,
  reserved_until TEXT,
  reserved_order_id TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, slug)
);

CREATE INDEX products_tenant_status_idx ON products (tenant_id, status, sort);

CREATE TABLE product_images (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX product_images_product_idx ON product_images (tenant_id, product_id, sort_order);

CREATE TABLE orders (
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

CREATE INDEX orders_tenant_status_idx ON orders (tenant_id, status, created_at);
CREATE INDEX orders_tenant_attempt_idx ON orders (tenant_id, attempt_id);
CREATE INDEX orders_tenant_checkout_idx ON orders (tenant_id, yoco_checkout_id);

-- Optional named logins. The two day-to-day passwords can instead live in
-- ADMIN_PASSWORD (owner) and MAKER_PASSWORD (maker) on the Pages project.
CREATE TABLE admin_users (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'maker')),
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_iters INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, name)
);

-- Login and checkout counters. subject is a hash, not an IP address.
CREATE TABLE IF NOT EXISTS rate_limits (
  tenant_id TEXT NOT NULL,
  bucket TEXT NOT NULL,
  subject TEXT NOT NULL,
  count INTEGER NOT NULL,
  window_start TEXT NOT NULL,
  locked_until TEXT,
  PRIMARY KEY (tenant_id, bucket, subject)
);
