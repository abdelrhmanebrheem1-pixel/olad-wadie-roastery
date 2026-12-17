-- محمصات أولاد وديع — D1 schema (SQLite dialect)
-- Money columns are REAL (EGP, rounded to 2 decimals by the API).
-- Weight stock is stored in KILOGRAMS (decimal); package stock is a unit count.

CREATE TABLE admin_users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,              -- pbkdf2$iterations$saltB64$hashB64
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_login_at TEXT
);

CREATE TABLE admin_sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash  TEXT NOT NULL UNIQUE,         -- SHA-256 of the cookie token; raw token is never stored
  admin_id    INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at  TEXT NOT NULL,
  ip          TEXT,
  user_agent  TEXT
);
CREATE INDEX idx_sessions_admin ON admin_sessions(admin_id);
CREATE INDEX idx_sessions_expires ON admin_sessions(expires_at);

CREATE TABLE rate_limits (
  key          TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,            -- unix seconds
  count        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE categories (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_id    INTEGER REFERENCES categories(id) ON DELETE RESTRICT,   -- two levels max (enforced by API)
  name_ar      TEXT NOT NULL,
  name_en      TEXT,
  image_url    TEXT,
  image_id     TEXT,                        -- Cloudflare Images id when uploaded through the adapter
  sort_order   INTEGER NOT NULL DEFAULT 0,
  is_active    INTEGER NOT NULL DEFAULT 1,
  show_on_home INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_categories_parent ON categories(parent_id, sort_order);

CREATE TABLE products (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  name_ar              TEXT NOT NULL,
  name_en              TEXT,
  search_text          TEXT NOT NULL DEFAULT '',   -- normalized Arabic/English text for LIKE search
  description          TEXT,
  category_id          INTEGER REFERENCES categories(id) ON DELETE RESTRICT,
  sale_mode            TEXT NOT NULL DEFAULT 'weight' CHECK (sale_mode IN ('weight','package')),
  price                REAL NOT NULL CHECK (price >= 0),          -- per KG (weight) or per package
  discount_price       REAL CHECK (discount_price IS NULL OR discount_price >= 0),
  stock_qty            REAL NOT NULL DEFAULT 0,                   -- kg (weight) or packages
  min_stock            REAL NOT NULL DEFAULT 0,
  allow_negative_stock INTEGER NOT NULL DEFAULT 0,
  is_active            INTEGER NOT NULL DEFAULT 1,
  is_available         INTEGER NOT NULL DEFAULT 1,
  is_featured          INTEGER NOT NULL DEFAULT 0,
  is_best_seller       INTEGER NOT NULL DEFAULT 0,
  badge                TEXT,
  main_image_url       TEXT,
  main_image_id        TEXT,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at           TEXT,
  -- Concurrency-safe stock: any UPDATE that would oversell fails and rolls back the whole D1 batch.
  CHECK (stock_qty >= 0 OR allow_negative_stock = 1)
);
CREATE INDEX idx_products_category ON products(category_id, deleted_at, is_active);
CREATE INDEX idx_products_created ON products(created_at);
CREATE INDEX idx_products_featured ON products(is_featured) WHERE is_featured = 1;
CREATE INDEX idx_products_best ON products(is_best_seller) WHERE is_best_seller = 1;
CREATE INDEX idx_products_search ON products(search_text);

CREATE TABLE product_images (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  url        TEXT NOT NULL,
  image_id   TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_product_images_product ON product_images(product_id, sort_order);

CREATE TABLE product_units (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id     INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  unit_key       TEXT NOT NULL,             -- kg, half_kg, quarter_kg, g100, g250, g500, gram, pack, jar, box, piece, container
  label          TEXT NOT NULL,             -- Arabic label shown to the customer
  grams          REAL,                      -- NULL for fixed-package units
  step           REAL NOT NULL DEFAULT 1,   -- quantity increment in the cart
  min_qty        REAL NOT NULL DEFAULT 1,
  price_override REAL,                      -- optional explicit price for ONE of this unit (regular price)
  is_default     INTEGER NOT NULL DEFAULT 0,
  sort_order     INTEGER NOT NULL DEFAULT 0,
  UNIQUE (product_id, unit_key)
);
CREATE INDEX idx_product_units_product ON product_units(product_id, sort_order);

CREATE TABLE customers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  phone       TEXT NOT NULL UNIQUE,
  phone2      TEXT,
  address     TEXT,
  area        TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE orders (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  order_no         TEXT NOT NULL UNIQUE,
  customer_id      INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  customer_name    TEXT NOT NULL,
  phone            TEXT NOT NULL,
  phone2           TEXT,
  address          TEXT NOT NULL,
  area             TEXT,
  address_details  TEXT,
  notes            TEXT,
  payment_method   TEXT NOT NULL,
  payment_label    TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'new'
                   CHECK (status IN ('new','confirmed','preparing','ready','out_for_delivery','completed','cancelled')),
  subtotal         REAL NOT NULL,
  delivery_fee     REAL NOT NULL DEFAULT 0,
  total            REAL NOT NULL,
  stock_restored   INTEGER NOT NULL DEFAULT 0,   -- guards against duplicate restoration on cancel
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_orders_created ON orders(created_at);
CREATE INDEX idx_orders_status ON orders(status, created_at);
CREATE INDEX idx_orders_customer ON orders(customer_id);
CREATE INDEX idx_orders_phone ON orders(phone);

CREATE TABLE order_items (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id      INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id    INTEGER REFERENCES products(id) ON DELETE SET NULL,
  product_name  TEXT NOT NULL,                 -- snapshot, survives product edits/deletes
  unit_key      TEXT NOT NULL,
  unit_label    TEXT NOT NULL,
  unit_grams    REAL,
  qty           REAL NOT NULL CHECK (qty > 0),
  unit_price    REAL NOT NULL,
  line_total    REAL NOT NULL,
  stock_used    REAL NOT NULL                  -- kg for weight products, packages otherwise
);
CREATE INDEX idx_order_items_order ON order_items(order_id);
CREATE INDEX idx_order_items_product ON order_items(product_id);

CREATE TABLE order_status_history (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id   INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status     TEXT NOT NULL,
  note       TEXT,
  admin_id   INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_status_history_order ON order_status_history(order_id, id);

CREATE TABLE offers (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  title          TEXT NOT NULL,
  description    TEXT,
  label          TEXT,                         -- عرض خاص / خصم / عرض لفترة محدودة ...
  discount_type  TEXT NOT NULL CHECK (discount_type IN ('percent','fixed_price')),
  discount_value REAL NOT NULL DEFAULT 0,      -- percent (0-100) when discount_type = percent
  starts_at      TEXT,
  ends_at        TEXT,
  is_active      INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE offer_products (
  offer_id   INTEGER NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  offer_price REAL,                            -- used when discount_type = fixed_price (price per KG/package)
  PRIMARY KEY (offer_id, product_id)
);
CREATE INDEX idx_offer_products_product ON offer_products(product_id);

CREATE TABLE inventory_movements (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  type        TEXT NOT NULL CHECK (type IN ('initial','add','reduce','set','order','order_cancel')),
  qty_change  REAL NOT NULL,
  qty_after   REAL NOT NULL,
  reason      TEXT,
  order_id    INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  admin_id    INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_inventory_product ON inventory_movements(product_id, id DESC);
CREATE INDEX idx_inventory_created ON inventory_movements(created_at);

CREATE TABLE promo_banners (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT NOT NULL,
  subtitle   TEXT,
  image_url  TEXT,
  image_id   TEXT,
  link_url   TEXT,
  cta_text   TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active  INTEGER NOT NULL DEFAULT 1,
  starts_at  TEXT,
  ends_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE store_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
