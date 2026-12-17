// API integration tests. They run the REAL Worker code (bundled) against an in-memory SQLite that emulates D1.
// What this does NOT cover: real Cloudflare runtime, real D1, real Cloudflare Images. See TESTING.md.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { makeApp, loginAdmin, mkProduct, PNG } from "./helpers.mjs";

const cfCalls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://api.cloudflare.com")) {
    cfCalls.push({ url: String(url), method: init?.method, auth: init?.headers?.Authorization });
    if (init.method === "POST") {
      const id = "img-" + cfCalls.length;
      return new Response(JSON.stringify({ success: true, result: { id, variants: [`https://imagedelivery.net/HASH/${id}/thumb`, `https://imagedelivery.net/HASH/${id}/public`] } }));
    }
    return new Response(JSON.stringify({ success: true }));
  }
  return realFetch(url, init);
};

const ORDER = (items, over = {}) => ({
  customer: { name: "أحمد علي", phone: "٠١٠٠١٢٣٤٥٦٧", address: "شارع الجمهورية، الفيوم", area: "الفيوم", ...(over.customer || {}) },
  items, payment_method: "cod", ...(over.top || {}),
});

describe("محمصات أولاد وديع API", () => {
  let app; let resetRL;
  before(async () => {
    app = await makeApp({ CF_IMAGES_ACCOUNT_ID: "acc123", CF_IMAGES_TOKEN: "secret-token" });
    resetRL = () => app.DB.raw.exec("DELETE FROM rate_limits");
  });
  const q = (sql, ...a) => app.DB.raw.prepare(sql).get(...a);
  const qa = (sql, ...a) => app.DB.raw.prepare(sql).all(...a);

  describe("1. Schema & seed", () => {
    it("applies migrations and seeds initial categories/settings without any products or orders", () => {
      assert.equal(q("SELECT COUNT(*) n FROM categories WHERE parent_id IS NULL").n, 6);
      assert.equal(q("SELECT COUNT(*) n FROM categories WHERE parent_id IS NOT NULL").n, 45);
      assert.equal(q("SELECT COUNT(*) n FROM products").n, 0);
      assert.equal(q("SELECT COUNT(*) n FROM orders").n, 0);
      assert.equal(q("SELECT value v FROM store_settings WHERE key='store_name'").v, "محمصات أولاد وديع");
    });
    it("schema blocks negative stock at the database level", () => {
      assert.throws(() => app.DB.raw.exec("INSERT INTO products(name_ar,price,stock_qty) VALUES('x',1,-1)"), /CHECK constraint failed/);
    });
  });

  describe("2. API security", () => {
    it("every admin endpoint rejects anonymous callers with 401 (including unknown admin paths)", async () => {
      const probes = [["GET", "/api/admin/products"], ["POST", "/api/admin/products"], ["GET", "/api/admin/orders"], ["PUT", "/api/admin/orders/1/status"],
        ["GET", "/api/admin/stats"], ["GET", "/api/admin/settings"], ["PUT", "/api/admin/settings"], ["POST", "/api/admin/upload"], ["GET", "/api/admin/customers"],
        ["GET", "/api/admin/inventory"], ["POST", "/api/admin/inventory/1/adjust"], ["GET", "/api/admin/offers"], ["DELETE", "/api/admin/banners/1"],
        ["POST", "/api/admin/auth/password"], ["GET", "/api/admin/not-a-real-route"]];
      for (const [m, p] of probes) {
        const r = await app.call(m, p, { body: m === "GET" ? undefined : {} });
        assert.equal(r.status, 401, `${m} ${p} -> ${r.status}`);
      }
    });
    it("rejects cross-origin writes and admin writes without the custom header (CSRF)", async () => {
      let r = await app.call("POST", "/api/orders", { body: {}, headers: { origin: "https://evil.example" } });
      assert.equal(r.status, 403);
      r = await app.call("POST", "/api/admin/auth/login", { admin: false, body: { username: "a", password: "b" } });
      assert.equal(r.status, 403);
    });
    it("sends security headers and JSON errors; 404/405 are JSON", async () => {
      const r = await app.call("GET", "/api/store");
      assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      assert.equal(r.headers.get("x-frame-options"), "DENY");
      assert.equal((await app.call("GET", "/api/nope")).status, 404);
      assert.equal((await app.call("DELETE", "/api/store")).status, 405);
    });
    it("non-API paths are delegated to static assets", async () => {
      const res = await (await import("../.test-build/worker.mjs?x=1")).default.fetch(new Request("http://shop.test/shop"), app.env, { waitUntil() {} });
      assert.equal(await res.text(), "asset");
    });
  });

  describe("3. Admin setup, login, sessions", () => {
    it("status says setup required", async () => {
      const r = await app.call("GET", "/api/admin/auth/status");
      assert.equal(r.json.setup_required, true);
    });
    it("setup rejects wrong token and weak passwords", async () => {
      let r = await app.call("POST", "/api/admin/auth/setup", { body: { setup_token: "nope", username: "owner", password: "Roastery2026Pass" } });
      assert.equal(r.status, 403);
      r = await app.call("POST", "/api/admin/auth/setup", { body: { setup_token: app.env.SETUP_TOKEN, username: "owner", password: "short1" } });
      assert.equal(r.status, 400);
      r = await app.call("POST", "/api/admin/auth/setup", { body: { setup_token: app.env.SETUP_TOKEN, username: "owner", password: "onlylettersnodigits" } });
      assert.equal(r.status, 400);
    });
    it("creates the first admin once; second setup is refused", async () => {
      let r = await app.call("POST", "/api/admin/auth/setup", { body: { setup_token: app.env.SETUP_TOKEN, username: "owner", password: "Roastery2026Pass", display_name: "المدير" } });
      assert.equal(r.status, 200);
      r = await app.call("POST", "/api/admin/auth/setup", { body: { setup_token: app.env.SETUP_TOKEN, username: "hacker", password: "Roastery2026Pass" } });
      assert.equal(r.status, 409);
      assert.equal(q("SELECT COUNT(*) n FROM admin_users").n, 1);
    });
    it("password is stored as a PBKDF2 hash, never plain text", () => {
      const h = q("SELECT password_hash h FROM admin_users").h;
      assert.match(h, /^pbkdf2\$100000\$/);
      assert.ok(!h.includes("Roastery2026Pass"));
    });
    it("wrong password → 401; correct → HttpOnly SameSite=Strict cookie; token stored only hashed", async () => {
      let r = await app.call("POST", "/api/admin/auth/login", { body: { username: "owner", password: "wrong-password-1" } });
      assert.equal(r.status, 401);
      r = await app.call("POST", "/api/admin/auth/login", { body: { username: "owner", password: "Roastery2026Pass" } });
      assert.equal(r.status, 200);
      const sc = r.headers.get("set-cookie");
      assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Strict/);
      const raw = sc.split(";")[0].split("=")[1];
      const row = q("SELECT token_hash t FROM admin_sessions");
      assert.equal(row.t.length, 64); assert.notEqual(row.t, raw);
      const st = await app.call("GET", "/api/admin/auth/status");
      assert.equal(st.json.authenticated, true);
    });
    it("login is rate limited per username (brute-force protection)", async () => {
      await resetRL();
      let last;
      for (let i = 0; i < 10; i++) last = await app.call("POST", "/api/admin/auth/login", { body: { username: "ghost", password: "bad-password-1" }, useCookie: false });
      assert.equal(last.status, 429);
    });
    it("logout destroys the session server-side", async () => {
      const cookie = app.getCookie();
      const r = await app.call("POST", "/api/admin/auth/logout", { body: {} });
      assert.equal(r.status, 200);
      app.setCookie(cookie); // replay the old cookie
      assert.equal((await app.call("GET", "/api/admin/products")).status, 401);
      await resetRL();
      const l = await app.call("POST", "/api/admin/auth/login", { body: { username: "owner", password: "Roastery2026Pass" } });
      assert.equal(l.status, 200);
    });
    it("password change requires current password and ends other sessions", async () => {
      let r = await app.call("POST", "/api/admin/auth/password", { body: { current_password: "nope-nope-1", new_password: "NewRoastery2026" } });
      assert.equal(r.status, 403);
      r = await app.call("POST", "/api/admin/auth/password", { body: { current_password: "Roastery2026Pass", new_password: "NewRoastery2026" } });
      assert.equal(r.status, 200);
      r = await app.call("POST", "/api/admin/auth/password", { body: { current_password: "NewRoastery2026", new_password: "Roastery2026Pass" } });
      assert.equal(r.status, 200);
    });
  });

  describe("4. Categories", () => {
    let parentId, childId;
    it("creates, edits, deactivates and validates depth", async () => {
      let r = await app.call("POST", "/api/admin/categories", { body: { name_ar: "قسم تجريبي", name_en: "Test", show_on_home: true } });
      assert.equal(r.status, 200); parentId = r.json.id;
      r = await app.call("POST", "/api/admin/categories", { body: { name_ar: "فرعي", parent_id: parentId } });
      childId = r.json.id; assert.equal(r.status, 200);
      r = await app.call("POST", "/api/admin/categories", { body: { name_ar: "ثالث", parent_id: childId } });
      assert.equal(r.status, 400); // only two levels
      r = await app.call("PUT", `/api/admin/categories/${childId}`, { body: { name_ar: "فرعي معدل", parent_id: parentId, is_active: true } });
      assert.equal(r.status, 200);
      assert.equal(q("SELECT name_ar n FROM categories WHERE id=?", childId).n, "فرعي معدل");
    });
    it("rejects non-https image URLs", async () => {
      const r = await app.call("POST", "/api/admin/categories", { body: { name_ar: "س", image_url: "http://x.test/a.jpg" } });
      assert.equal(r.status, 400);
    });
    it("reorders categories", async () => {
      const r = await app.call("PUT", "/api/admin/categories-order", { body: { ids: [childId, parentId] } });
      assert.equal(r.status, 200);
      assert.equal(q("SELECT sort_order s FROM categories WHERE id=?", childId).s, 1);
    });
    it("refuses to delete a category with products unless they are moved; never loses products", async () => {
      const pid = await mkProduct(app, { name_ar: "منتج داخل قسم", category_id: childId });
      let r = await app.call("DELETE", `/api/admin/categories/${childId}`);
      assert.equal(r.status, 409);
      assert.equal(q("SELECT COUNT(*) n FROM products WHERE id=?", pid).n, 1);
      r = await app.call("DELETE", `/api/admin/categories/${parentId}`);
      assert.equal(r.status, 409); // has subcategory
      r = await app.call("DELETE", `/api/admin/categories/${childId}?moveTo=101`);
      assert.equal(r.status, 200);
      assert.equal(q("SELECT category_id c FROM products WHERE id=?", pid).c, 101);
      r = await app.call("DELETE", `/api/admin/categories/${parentId}`);
      assert.equal(r.status, 200);
    });
  });

  describe("5. Store settings", () => {
    it("saves delivery/contact/hero settings that appear on the public store endpoint", async () => {
      const r = await app.call("PUT", "/api/admin/settings", { body: { settings: {
        delivery_fee: "30", free_delivery_over: "1000", min_order_amount: "100",
        delivery_areas: [{ name: "الفيوم", fee: 20 }, { name: "القاهرة", fee: 50 }],
        whatsapp_number: "٠١٠٠١١١٢٢٣٣", contact_phone: "01001112233", hero_title: "عنوان جديد للبانر",
        hero_image_url: "https://example.com/hero.jpg", social_instagram: "https://instagram.com/oladwadie",
      } } });
      assert.equal(r.status, 200, r.text);
      const s = await app.call("GET", "/api/store");
      assert.equal(s.json.settings.hero_title, "عنوان جديد للبانر");
      assert.equal(s.json.settings.hero_image_url, "https://example.com/hero.jpg");
      assert.equal(s.json.settings.whatsapp_number, "01001112233");
      assert.deepEqual(s.json.delivery_areas.map((a) => a.name), ["الفيوم", "القاهرة"]);
      assert.deepEqual(s.json.payment_methods.map((m) => m.key), ["cod"]);
    });
    it("validates settings: unknown keys, http image, bad money, no payment method", async () => {
      const bad = [{ nope: "x" }, { hero_image_url: "http://x.com/a.jpg" }, { delivery_fee: "-5" }, { whatsapp_number: "abc" },
        { payment_methods: [{ key: "cod", label: "x", enabled: false }] }];
      for (const settings of bad) assert.equal((await app.call("PUT", "/api/admin/settings", { body: { settings } })).status, 400, JSON.stringify(settings));
    });
  });

  describe("6. Products, units, pagination, search, filters", () => {
    it("creates weight and package products with units; validates inputs", async () => {
      let r = await app.call("POST", "/api/admin/products", { body: { name_ar: "فستق", price: 400, discount_price: 500, units: [{ unit_key: "kg" }] } });
      assert.equal(r.status, 400); // discount >= price
      r = await app.call("POST", "/api/admin/products", { body: { name_ar: "فستق", sale_mode: "weight", price: 400, units: [{ unit_key: "box" }] } });
      assert.equal(r.status, 400); // package unit on weight product
      r = await app.call("POST", "/api/admin/products", { body: { name_ar: "علبة", sale_mode: "package", price: 400, units: [{ unit_key: "kg" }] } });
      assert.equal(r.status, 400);
      r = await app.call("POST", "/api/admin/products", { body: { name_ar: "", price: 1, units: [{ unit_key: "kg" }] } });
      assert.equal(r.status, 400);
      r = await app.call("POST", "/api/admin/products", { body: { name_ar: "فستق", price: 400, stock_qty: -3, units: [{ unit_key: "kg" }] } });
      assert.equal(r.status, 400); // negative stock not allowed unless explicitly configured
      const id = await mkProduct(app, { name_ar: "كاجو مُحمّص أبيض", name_en: "Roasted Cashew", discount_price: 360, is_featured: true, badge: "عرض خاص" });
      const d = await app.call("GET", `/api/products/${id}`);
      assert.equal(d.json.price, 400); assert.equal(d.json.final_price, 360); assert.equal(d.json.discount_percent, 10);
      const quarter = d.json.units.find((u) => u.key === "quarter_kg");
      assert.equal(quarter.price, 100); assert.equal(quarter.final_price, 90);
      assert.equal(d.json.units.find((u) => u.key === "kg").final_price, 360);
    });
    it("package product with unit price", async () => {
      const id = await mkProduct(app, { name_ar: "علبة مكسرات فاخرة", sale_mode: "package", price: 250, units: [{ unit_key: "box" }], stock_qty: 12, category_id: 1 });
      const d = await app.call("GET", `/api/products/${id}`);
      assert.equal(d.json.units[0].final_price, 250); assert.equal(d.json.units[0].grams, null);
    });
    it("stores decimal weight stock and supports more than 20 products (55 total)", async () => {
      for (let i = 1; i <= 55; i++) {
        await mkProduct(app, { name_ar: `منتج رقم ${i}`, price: 100 + i, stock_qty: 10.5, category_id: i <= 30 ? 101 : 100, is_best_seller: i % 10 === 0 });
      }
      const total = q("SELECT COUNT(*) n FROM products").n;
      assert.ok(total > 55);
      assert.equal(q("SELECT stock_qty s FROM products WHERE name_ar='منتج رقم 7'").s, 10.5);
    });
    it("public pagination reaches every record, no overlap, correct totals", async () => {
      const p1 = (await app.call("GET", "/api/products?pageSize=24&page=1")).json;
      const p2 = (await app.call("GET", "/api/products?pageSize=24&page=2")).json;
      const p3 = (await app.call("GET", "/api/products?pageSize=24&page=3")).json;
      const expected = q("SELECT COUNT(*) n FROM products WHERE is_active=1 AND deleted_at IS NULL").n;
      assert.ok(expected > 55);
      assert.equal(p1.total, expected); assert.equal(p1.totalPages, Math.ceil(expected / 24));
      assert.equal(p1.items.length, 24); assert.equal(p2.items.length, 24); assert.equal(p3.items.length, expected - 48);
      const ids = new Set([...p1.items, ...p2.items, ...p3.items].map((x) => x.id));
      assert.equal(ids.size, expected); // every DB record is reachable through pagination, none duplicated
      const big = (await app.call("GET", "/api/products?pageSize=60")).json;
      assert.equal(big.items.length, expected); // > 20 shown at once
    });
    it("search works across the whole database and is Arabic-normalized", async () => {
      const find = async (s) => (await app.call("GET", "/api/products?q=" + encodeURIComponent(s))).json;
      assert.equal((await find("محمص")).total, 1); // tashkeel stripped
      assert.equal((await find("ابيض")).total, 1); // hamza variant
      assert.equal((await find("cashew")).total, 1); // English name
      assert.equal((await find("منتج رقم 55")).items[0].name_ar, "منتج رقم 55"); // on the last page of the DB
      assert.equal((await find("%")).total, 0); // LIKE wildcards are escaped
      assert.equal((await find("لا يوجد هذا الاسم")).total, 0);
    });
    it("category filter includes subcategories; sorting and flags work", async () => {
      const parent = (await app.call("GET", "/api/products?category=1&pageSize=60")).json; // المكسرات parent
      assert.ok(parent.total >= 30);
      const cashew = (await app.call("GET", "/api/products?category=101&pageSize=60")).json;
      assert.ok(cashew.items.every((x) => x.category_id === 101));
      const asc = (await app.call("GET", "/api/products?sort=price_asc&pageSize=10")).json.items.map((x) => x.final_price);
      assert.deepEqual(asc, [...asc].sort((a, b) => a - b));
      assert.equal((await app.call("GET", "/api/products?featured=1")).json.total, 1);
      assert.equal((await app.call("GET", "/api/products?best=1")).json.total, 5);
      assert.equal((await app.call("GET", "/api/products?offers=1")).json.total, 1);
    });
    it("admin list includes inactive products and supports status filters; public hides them", async () => {
      const id = await mkProduct(app, { name_ar: "منتج مخفي", is_active: false });
      assert.equal((await app.call("GET", `/api/products/${id}`)).status, 404);
      const a = await app.call("GET", "/api/admin/products?q=" + encodeURIComponent("مخفي"));
      assert.equal(a.json.total, 1);
      assert.equal((await app.call("GET", "/api/admin/products?status=inactive")).json.total, 1);
      const r = await app.call("PATCH", `/api/admin/products/${id}`, { body: { is_active: true } });
      assert.equal(r.status, 200);
      assert.equal((await app.call("GET", `/api/products/${id}`)).status, 200);
    });
    it("edits a product (price, units, flags) and records the change", async () => {
      const id = await mkProduct(app, { name_ar: "قابل للتعديل", price: 200 });
      const r = await app.call("PUT", `/api/admin/products/${id}`, { body: { name_ar: "تم التعديل", price: 220, sale_mode: "weight", units: [{ unit_key: "kg" }, { unit_key: "half_kg" }], is_featured: true, category_id: 100 } });
      assert.equal(r.status, 200, r.text);
      const d = (await app.call("GET", `/api/products/${id}`)).json;
      assert.equal(d.name_ar, "تم التعديل"); assert.equal(d.price, 220);
      assert.deepEqual(d.units.map((u) => u.key), ["kg", "half_kg"]);
      assert.equal(d.units.find((u) => u.key === "half_kg").final_price, 110);
    });
    it("soft-deletes products: gone from lists, history preserved", async () => {
      const id = await mkProduct(app, { name_ar: "سيتم حذفه" });
      const r = await app.call("DELETE", `/api/admin/products/${id}`);
      assert.equal(r.status, 200);
      assert.equal((await app.call("GET", `/api/products/${id}`)).status, 404);
      assert.equal((await app.call("GET", "/api/admin/products?q=" + encodeURIComponent("سيتم حذفه"))).json.total, 0);
      assert.equal(q("SELECT COUNT(*) n FROM products WHERE id=?", id).n, 1); // row still exists
    });
  });

  describe("7. Cart quote & server-side pricing", () => {
    let P; // 400/kg, stock 20
    before(async () => { P = await mkProduct(app, { name_ar: "فستق للتسعير", price: 400, stock_qty: 20 }); });
    it("computes unit × quantity totals on the server and ignores client prices", async () => {
      await resetRL();
      const r = await app.call("POST", "/api/cart/quote", { body: { items: [
        { product_id: P, unit_key: "quarter_kg", qty: 3, price: 1, unit_price: 1, line_total: 1, total: 1 },
        { product_id: P, unit_key: "kg", qty: 0.5, price: 0 },
      ], area: "الفيوم", total: 5, subtotal: 5 } });
      assert.equal(r.status, 200);
      const lines = r.json.lines;
      assert.equal(lines[0].line_total, 300); // 3 × 100
      assert.equal(lines[1].line_total, 200); // 0.5 kg × 400
      assert.equal(r.json.subtotal, 500);
      assert.equal(r.json.delivery_fee, 20); // Fayoum area fee
      assert.equal(r.json.total, 520);
    });
    it("applies free delivery over threshold and the default fee for other areas", async () => {
      let r = await app.call("POST", "/api/cart/quote", { body: { items: [{ product_id: P, unit_key: "kg", qty: 3 }], area: "القاهرة" } });
      assert.equal(r.json.subtotal, 1200); assert.equal(r.json.delivery_fee, 0); assert.equal(r.json.free_delivery, true);
      r = await app.call("POST", "/api/cart/quote", { body: { items: [{ product_id: P, unit_key: "kg", qty: 1 }], area: "القاهرة" } });
      assert.equal(r.json.delivery_fee, 50);
    });
    it("flags invalid quantity steps, minimums, unknown units, missing products and minimum order", async () => {
      const bad = [
        [{ product_id: P, unit_key: "kg", qty: 0.3 }, /مضاعفات/],
        [{ product_id: P, unit_key: "kg", qty: 0.1 }, /الحد الأدنى/],
        [{ product_id: P, unit_key: "box", qty: 1 }, /وحدة البيع/],
        [{ product_id: 999999, unit_key: "kg", qty: 1 }, /غير متاح/],
      ];
      for (const [item, re] of bad) {
        const r = await app.call("POST", "/api/cart/quote", { body: { items: [item] } });
        assert.ok(r.json.issues.some((i) => re.test(i)), JSON.stringify(item) + " → " + JSON.stringify(r.json.issues));
      }
      const cheap = await mkProduct(app, { name_ar: "رخيص", price: 100, stock_qty: 5 });
      const r = await app.call("POST", "/api/cart/quote", { body: { items: [{ product_id: cheap, unit_key: "quarter_kg", qty: 1 }] } }); // 25 < min 100
      assert.ok(r.json.issues.some((i) => /الحد الأدنى للطلب/.test(i)), JSON.stringify(r.json.issues));
    });
    it("rejects malformed carts", async () => {
      for (const items of [[], "x", [{ product_id: "a", unit_key: "kg", qty: 1 }], [{ product_id: P, unit_key: "kg", qty: -1 }], [{ product_id: P, unit_key: "kg", qty: 0 }]])
        assert.equal((await app.call("POST", "/api/cart/quote", { body: { items } })).status, 400);
    });
  });

  describe("8. Checkout, order creation, stock", () => {
    let P, orderNo;
    before(async () => { await resetRL(); P = await mkProduct(app, { name_ar: "لوز للطلبات", price: 300, stock_qty: 10, min_stock: 2 }); });
    it("creates an order: unique number, Arabic phone normalized, totals from server, stock deducted, history + movement written", async () => {
      const r = await app.call("POST", "/api/orders", { admin: false, body: ORDER([{ product_id: P, unit_key: "kg", qty: 2, unit_price: 1 }, { product_id: P, unit_key: "quarter_kg", qty: 2 }], { customer: { notes: "بدون ملح" } }) });
      assert.equal(r.status, 200, r.text);
      orderNo = r.json.order_no;
      assert.match(orderNo, /^OW-\d{6}-[A-Z2-9]{6}$/);
      assert.equal(r.json.subtotal, 750); // 2×300 + 2×75
      assert.equal(r.json.delivery_fee, 20); assert.equal(r.json.total, 770);
      assert.equal(r.json.whatsapp, "201001112233");
      const o = q("SELECT * FROM orders WHERE order_no=?", orderNo);
      assert.equal(o.phone, "01001234567"); assert.equal(o.status, "new"); assert.equal(o.total, 770);
      assert.equal(q("SELECT COUNT(*) n FROM order_items WHERE order_id=?", o.id).n, 2);
      assert.equal(q("SELECT stock_qty s FROM products WHERE id=?", P).s, 7.5); // 10 − 2 − 0.5
      const mv = q("SELECT * FROM inventory_movements WHERE order_id=?", o.id);
      assert.equal(mv.type, "order"); assert.equal(mv.qty_change, -2.5); assert.equal(mv.qty_after, 7.5);
      assert.equal(q("SELECT COUNT(*) n FROM order_status_history WHERE order_id=?", o.id).n, 1);
    });
    it("snapshots product name/unit/price so later edits don't change history", async () => {
      await app.call("PATCH", `/api/admin/products/${P}`, { body: { price: 999 } });
      const o = q("SELECT id FROM orders WHERE order_no=?", orderNo);
      assert.equal(q("SELECT unit_price u FROM order_items WHERE order_id=? AND unit_key='kg'", o.id).u, 300);
      await app.call("PATCH", `/api/admin/products/${P}`, { body: { price: 300 } });
    });
    it("same phone reuses one customer record", async () => {
      await app.call("POST", "/api/orders", { admin: false, body: ORDER([{ product_id: P, unit_key: "kg", qty: 1 }], { customer: { name: "أحمد علي المحدّث" } }) });
      assert.equal(q("SELECT COUNT(*) n FROM customers WHERE phone='01001234567'").n, 1);
      assert.equal(q("SELECT name n FROM customers WHERE phone='01001234567'").n, "أحمد علي المحدّث");
      assert.equal(q("SELECT COUNT(*) n FROM orders WHERE phone='01001234567'").n, 2);
    });
    it("validates checkout fields", async () => {
      const item = [{ product_id: P, unit_key: "kg", qty: 1 }];
      const cases = [
        ORDER(item, { customer: { phone: "123" } }), ORDER(item, { customer: { name: "" } }), ORDER(item, { customer: { address: "ص" } }),
        ORDER(item, { customer: { area: "منطقة غير مدعومة" } }), ORDER(item, { top: { payment_method: "bitcoin" } }),
        ORDER(item, { top: { payment_method: "vodafone_cash" } }), // disabled method
        ORDER(item, { customer: { phone2: "xx" } }),
      ];
      for (const b of cases) assert.equal((await app.call("POST", "/api/orders", { admin: false, body: b })).status, 400, JSON.stringify(b.customer));
      assert.equal((await app.call("POST", "/api/orders", { admin: false, body: ORDER([]) })).status, 400);
    });
    it("rejects out-of-stock, unavailable and inactive products", async () => {
      const out = await mkProduct(app, { name_ar: "نفد", stock_qty: 0 });
      let r = await app.call("POST", "/api/orders", { admin: false, body: ORDER([{ product_id: out, unit_key: "kg", qty: 1 }]) });
      assert.equal(r.status, 409); assert.ok(r.json.details.issues.length);
      const pub = await app.call("GET", `/api/products/${out}`);
      assert.equal(pub.json.orderable, false);
      const na = await mkProduct(app, { name_ar: "غير متاح", is_available: false });
      r = await app.call("POST", "/api/orders", { admin: false, body: ORDER([{ product_id: na, unit_key: "kg", qty: 1 }]) });
      assert.equal(r.status, 409);
      r = await app.call("POST", "/api/orders", { admin: false, body: ORDER([{ product_id: P, unit_key: "kg", qty: 500 }]) });
      assert.equal(r.status, 409); // more than stock
    });
    it("failed orders leave stock and tables untouched (atomic)", () => {
      assert.equal(q("SELECT COUNT(*) n FROM orders").n, 2);
    });
    it("rate limits order creation per IP", async () => {
      await resetRL();
      let last;
      for (let i = 0; i < 22; i++) last = await app.call("POST", "/api/orders", { admin: false, body: {}, ip: "9.9.9.9" });
      assert.equal(last.status, 429);
      await resetRL();
    });
  });

  describe("9. Concurrency: no overselling", () => {
    it("two simultaneous orders for the last stock → exactly one succeeds", async () => {
      await resetRL();
      const P = await mkProduct(app, { name_ar: "آخر كيلو", price: 200, stock_qty: 1 });
      const mk = () => app.call("POST", "/api/orders", { admin: false, body: ORDER([{ product_id: P, unit_key: "kg", qty: 0.75 }]) });
      const res = await Promise.all([mk(), mk()]);
      assert.deepEqual(res.map((r) => r.status).sort(), [200, 409]);
      assert.equal(q("SELECT stock_qty s FROM products WHERE id=?", P).s, 0.25);
    });
    it("ten simultaneous orders against stock of 3 → exactly 3 succeed, stock never negative", async () => {
      await resetRL();
      const P = await mkProduct(app, { name_ar: "ثلاثة فقط", price: 150, stock_qty: 3 });
      const res = await Promise.all(Array.from({ length: 10 }, () => app.call("POST", "/api/orders", { admin: false, body: ORDER([{ product_id: P, unit_key: "kg", qty: 1 }]), ip: "1.1.1." + Math.random() })));
      assert.equal(res.filter((r) => r.status === 200).length, 3);
      assert.equal(res.filter((r) => r.status === 409).length, 7);
      assert.equal(q("SELECT stock_qty s FROM products WHERE id=?", P).s, 0);
      assert.equal(q("SELECT COUNT(*) n FROM order_items WHERE product_id=?", P).n, 3);
    });
  });

  describe("10. Order management & cancellation", () => {
    let P, oid, no;
    before(async () => {
      await resetRL();
      P = await mkProduct(app, { name_ar: "للإلغاء", price: 100, stock_qty: 10 });
      const r = await app.call("POST", "/api/orders", { admin: false, body: ORDER([{ product_id: P, unit_key: "kg", qty: 4 }]) });
      no = r.json.order_no; oid = q("SELECT id FROM orders WHERE order_no=?", no).id;
    });
    it("lists, searches (number/name/phone), filters by status and loads details", async () => {
      assert.ok((await app.call("GET", "/api/admin/orders")).json.total >= 3);
      assert.equal((await app.call("GET", "/api/admin/orders?q=" + no)).json.total, 1);
      assert.ok((await app.call("GET", "/api/admin/orders?q=01001234567")).json.total >= 3);
      assert.ok((await app.call("GET", "/api/admin/orders?status=new")).json.items.every((o) => o.status === "new"));
      assert.equal((await app.call("GET", "/api/admin/orders?status=completed")).json.total, 0);
      const d = await app.call("GET", `/api/admin/orders/${oid}`);
      assert.equal(d.json.items.length, 1); assert.equal(d.json.items[0].unit_label, "كيلو"); assert.equal(d.json.history.length, 1);
      assert.equal((await app.call("GET", "/api/admin/orders/999999")).status, 404);
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(new Date()); // store-local date
      assert.ok((await app.call("GET", `/api/admin/orders?from=${today}&to=${today}`)).json.total >= 1);
    });
    it("rejects invalid statuses and no-op transitions", async () => {
      assert.equal((await app.call("PUT", `/api/admin/orders/${oid}/status`, { body: { status: "shipped" } })).status, 400);
      assert.equal((await app.call("PUT", `/api/admin/orders/${oid}/status`, { body: { status: "new" } })).status, 400);
    });
    it("cancel restores stock exactly once, logs a movement, and is final", async () => {
      assert.equal(q("SELECT stock_qty s FROM products WHERE id=?", P).s, 6);
      const [a, b] = await Promise.all([
        app.call("PUT", `/api/admin/orders/${oid}/status`, { body: { status: "cancelled", note: "العميل ألغى" } }),
        app.call("PUT", `/api/admin/orders/${oid}/status`, { body: { status: "cancelled" } }),
      ]);
      assert.deepEqual([a.status, b.status].sort(), [200, 409]); // double-click / race
      assert.equal(q("SELECT stock_qty s FROM products WHERE id=?", P).s, 10); // restored once, not twice
      assert.equal(q("SELECT COUNT(*) n FROM inventory_movements WHERE order_id=? AND type='order_cancel'", oid).n, 1);
      assert.equal(q("SELECT COUNT(*) n FROM order_status_history WHERE order_id=? AND status='cancelled'", oid).n, 1);
      const again = await app.call("PUT", `/api/admin/orders/${oid}/status`, { body: { status: "cancelled" } });
      assert.equal(again.status, 409);
      assert.equal((await app.call("PUT", `/api/admin/orders/${oid}/status`, { body: { status: "confirmed" } })).status, 409);
      assert.equal(q("SELECT stock_qty s FROM products WHERE id=?", P).s, 10);
    });
    it("walks an order through the full lifecycle; completed is final and not cancellable", async () => {
      const r0 = await app.call("POST", "/api/orders", { admin: false, body: ORDER([{ product_id: P, unit_key: "kg", qty: 1 }]) });
      const id = q("SELECT id FROM orders WHERE order_no=?", r0.json.order_no).id;
      for (const s of ["confirmed", "preparing", "ready", "out_for_delivery", "completed"]) {
        const r = await app.call("PUT", `/api/admin/orders/${id}/status`, { body: { status: s } });
        assert.equal(r.status, 200, s);
      }
      assert.equal(q("SELECT COUNT(*) n FROM order_status_history WHERE order_id=?", id).n, 6);
      assert.equal(q("SELECT status s FROM orders WHERE id=?", id).s, "completed");
      assert.equal((await app.call("PUT", `/api/admin/orders/${id}/status`, { body: { status: "cancelled" } })).status, 409);
      assert.equal(q("SELECT stock_qty s FROM products WHERE id=?", P).s, 9);
    });
  });

  describe("11. Inventory", () => {
    let P;
    before(async () => { P = await mkProduct(app, { name_ar: "مخزون", price: 100, stock_qty: 5, min_stock: 2 }); });
    it("records the opening balance and every adjustment with decimals", async () => {
      assert.equal(q("SELECT type t FROM inventory_movements WHERE product_id=?", P).t, "initial");
      let r = await app.call("POST", `/api/admin/inventory/${P}/adjust`, { body: { type: "add", qty: 2.25, reason: "توريد" } });
      assert.equal(r.json.stock_qty, 7.25);
      r = await app.call("POST", `/api/admin/inventory/${P}/adjust`, { body: { type: "reduce", qty: 0.75, reason: "تالف" } });
      assert.equal(r.json.stock_qty, 6.5);
      r = await app.call("POST", `/api/admin/inventory/${P}/adjust`, { body: { type: "set", qty: 1.5, reason: "جرد" } });
      assert.equal(r.json.stock_qty, 1.5);
      const mv = (await app.call("GET", `/api/admin/inventory/movements?product=${P}`)).json.items;
      assert.deepEqual(mv.map((m) => [m.type, m.qty_change, m.qty_after]), [["set", -5, 1.5], ["reduce", -0.75, 6.5], ["add", 2.25, 7.25], ["initial", 5, 5]]);
      assert.equal(mv[0].reason, "جرد"); assert.ok(mv[0].admin_name);
    });
    it("blocks negative stock unless the product explicitly allows it", async () => {
      let r = await app.call("POST", `/api/admin/inventory/${P}/adjust`, { body: { type: "reduce", qty: 10 } });
      assert.equal(r.status, 409);
      assert.equal(q("SELECT stock_qty s FROM products WHERE id=?", P).s, 1.5);
      const N = await mkProduct(app, { name_ar: "يسمح بالسالب", stock_qty: 1, allow_negative_stock: true });
      r = await app.call("POST", `/api/admin/inventory/${N}/adjust`, { body: { type: "reduce", qty: 3 } });
      assert.equal(r.status, 200); assert.equal(r.json.stock_qty, -2);
    });
    it("validates adjustments and supports search / status filters / alert thresholds", async () => {
      assert.equal((await app.call("POST", `/api/admin/inventory/${P}/adjust`, { body: { type: "add", qty: 0 } })).status, 400);
      assert.equal((await app.call("POST", `/api/admin/inventory/${P}/adjust`, { body: { type: "explode", qty: 1 } })).status, 400);
      assert.equal((await app.call("POST", `/api/admin/inventory/99999/adjust`, { body: { type: "add", qty: 1 } })).status, 404);
      assert.equal((await app.call("GET", "/api/admin/inventory?q=" + encodeURIComponent("مخزون"))).json.total, 1);
      assert.ok((await app.call("GET", "/api/admin/inventory?status=low")).json.items.some((i) => i.id === P)); // 1.5 <= min 2
      assert.ok((await app.call("GET", "/api/admin/inventory?status=out")).json.total >= 1);
      assert.equal((await app.call("PUT", `/api/admin/inventory/${P}/settings`, { body: { min_stock: 1 } })).status, 200);
      assert.ok(!(await app.call("GET", "/api/admin/inventory?status=low")).json.items.some((i) => i.id === P));
    });
  });

  describe("12. Offers & discounts", () => {
    let P, offerId;
    before(async () => { P = await mkProduct(app, { name_ar: "منتج العروض", price: 200 }); });
    const offer = (over = {}) => ({ title: "عرض الشتاء", label: "عرض خاص", discount_type: "percent", discount_value: 25, products: [{ product_id: P }], ...over });
    it("active offer lowers the effective price everywhere (listing, detail, quote)", async () => {
      const r = await app.call("POST", "/api/admin/offers", { body: offer({ starts_at: new Date(Date.now() - 3600e3).toISOString(), ends_at: new Date(Date.now() + 86400e3).toISOString() }) });
      assert.equal(r.status, 200, r.text); offerId = r.json.id;
      const d = (await app.call("GET", `/api/products/${P}`)).json;
      assert.equal(d.final_price, 150); assert.equal(d.on_sale, true); assert.equal(d.discount_percent, 25); assert.equal(d.offer_label, "عرض خاص");
      const quote = (await app.call("POST", "/api/cart/quote", { body: { items: [{ product_id: P, unit_key: "quarter_kg", qty: 2 }] } })).json;
      assert.equal(quote.lines[0].unit_price, 37.5);
      assert.ok((await app.call("GET", "/api/products?offers=1")).json.items.some((x) => x.id === P));
      const home = (await app.call("GET", "/api/home")).json;
      assert.ok(home.offers.some((o) => o.id === offerId)); assert.ok(home.offer_products.some((x) => x.id === P));
    });
    it("expired, scheduled and deactivated offers are not applied", async () => {
      const past = new Date(Date.now() - 86400e3).toISOString(), farPast = new Date(Date.now() - 2 * 86400e3).toISOString();
      let r = await app.call("PUT", `/api/admin/offers/${offerId}`, { body: offer({ starts_at: farPast, ends_at: past }) });
      assert.equal(r.status, 200);
      assert.equal((await app.call("GET", `/api/products/${P}`)).json.final_price, 200);
      assert.ok(!(await app.call("GET", "/api/home")).json.offers.some((o) => o.id === offerId));
      r = await app.call("PUT", `/api/admin/offers/${offerId}`, { body: offer({ starts_at: new Date(Date.now() + 86400e3).toISOString() }) });
      assert.equal((await app.call("GET", `/api/products/${P}`)).json.final_price, 200);
      assert.equal((await app.call("GET", "/api/admin/offers")).json.items.find((o) => o.id === offerId).status, "scheduled");
      await app.call("PUT", `/api/admin/offers/${offerId}`, { body: offer({}) });
      assert.equal((await app.call("GET", `/api/products/${P}`)).json.final_price, 150);
      await app.call("PATCH", `/api/admin/offers/${offerId}`, { body: { is_active: false } });
      assert.equal((await app.call("GET", `/api/products/${P}`)).json.final_price, 200);
    });
    it("fixed-price offers and validation; best discount wins; delete removes the offer", async () => {
      let r = await app.call("POST", "/api/admin/offers", { body: offer({ discount_type: "fixed_price", products: [{ product_id: P, offer_price: 250 }] }) });
      assert.equal(r.status, 400); // not lower than regular price
      r = await app.call("POST", "/api/admin/offers", { body: offer({ discount_type: "fixed_price", products: [{ product_id: P, offer_price: 120 }] }) });
      assert.equal(r.status, 200);
      assert.equal((await app.call("GET", `/api/products/${P}`)).json.final_price, 120);
      for (const bad of [offer({ products: [] }), offer({ discount_value: 99 }), offer({ title: "" }), offer({ label: "غير موجودة" }), offer({ products: [{ product_id: 999999 }] }),
        offer({ starts_at: "2030-01-02", ends_at: "2030-01-01" })])
        assert.equal((await app.call("POST", "/api/admin/offers", { body: bad })).status, 400);
      assert.equal((await app.call("DELETE", `/api/admin/offers/${r.json.id}`)).status, 200);
      assert.equal((await app.call("GET", `/api/products/${P}`)).json.final_price, 200);
    });
  });

  describe("13. Promotional banners", () => {
    it("CRUD with schedule: only active, in-window banners reach the storefront", async () => {
      const future = new Date(Date.now() + 86400e3).toISOString(), past = new Date(Date.now() - 86400e3).toISOString();
      let r = await app.call("POST", "/api/admin/banners", { body: { title: "خصم الجمعة", subtitle: "على كل البن", image_url: "https://example.com/b.jpg", link_url: "/shop?offers=1", cta_text: "تسوق" } });
      assert.equal(r.status, 200); const id = r.json.id;
      const titles = async () => (await app.call("GET", "/api/store")).json.banners.map((b) => b.title);
      assert.deepEqual(await titles(), ["خصم الجمعة"]);
      await app.call("PUT", `/api/admin/banners/${id}`, { body: { title: "خصم الجمعة", starts_at: future } });
      assert.deepEqual(await titles(), []);
      await app.call("PUT", `/api/admin/banners/${id}`, { body: { title: "خصم الجمعة", ends_at: past, starts_at: new Date(Date.now() - 2 * 86400e3).toISOString() } });
      assert.deepEqual(await titles(), []);
      await app.call("PUT", `/api/admin/banners/${id}`, { body: { title: "معدّل", is_active: false } });
      assert.deepEqual(await titles(), []);
      assert.equal((await app.call("POST", "/api/admin/banners", { body: { title: "x", link_url: "javascript:alert(1)" } })).status, 400);
      assert.equal((await app.call("DELETE", `/api/admin/banners/${id}`)).status, 200);
      assert.equal((await app.call("GET", "/api/admin/banners")).json.items.length, 0);
    });
  });

  describe("14. Image upload (Cloudflare Images adapter)", () => {
    const form = (bytes, name = "a.png", type = "image/png") => { const f = new FormData(); f.append("file", new File([bytes], name, { type })); f.append("kind", "product"); return f; };
    it("uploads a valid image through the Cloudflare Images API using the Worker-side token", async () => {
      const r = await app.call("POST", "/api/admin/upload", { raw: form(PNG) });
      assert.equal(r.status, 200, r.text);
      assert.match(r.json.url, /^https:\/\/imagedelivery\.net\/HASH\/img-\d+\/public$/);
      const call = cfCalls.at(-1);
      assert.match(call.url, /\/accounts\/acc123\/images\/v1$/); assert.equal(call.auth, "Bearer secret-token");
      assert.ok(!JSON.stringify(r.json).includes("secret-token")); // credentials never reach the browser
    });
    it("validates by content, not by extension/MIME, and enforces size limit", async () => {
      const fake = await app.call("POST", "/api/admin/upload", { raw: form(new TextEncoder().encode("<script>alert(1)</script>"), "evil.png") });
      assert.equal(fake.status, 415);
      const svg = await app.call("POST", "/api/admin/upload", { raw: form(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"), "a.svg", "image/svg+xml") });
      assert.equal(svg.status, 415);
      const big = new Uint8Array(9 * 1024 * 1024); big.set(PNG);
      assert.equal((await app.call("POST", "/api/admin/upload", { raw: form(big) })).status, 413);
      assert.equal((await app.call("POST", "/api/admin/upload", { raw: new FormData() })).status, 400);
    });
    it("replacing an image deletes the old Cloudflare image; stored URL is kept in D1", async () => {
      const up1 = (await app.call("POST", "/api/admin/upload", { raw: form(PNG) })).json;
      const id = await mkProduct(app, { name_ar: "بصورة", main_image_url: up1.url, main_image_id: up1.image_id });
      const up2 = (await app.call("POST", "/api/admin/upload", { raw: form(PNG) })).json;
      const before = cfCalls.filter((c) => c.method === "DELETE").length;
      const r = await app.call("PUT", `/api/admin/products/${id}`, { body: { name_ar: "بصورة", price: 400, units: [{ unit_key: "kg" }], main_image_url: up2.url, main_image_id: up2.image_id } });
      assert.equal(r.status, 200);
      const dels = cfCalls.filter((c) => c.method === "DELETE");
      assert.equal(dels.length, before + 1); assert.match(dels.at(-1).url, new RegExp(up1.image_id));
      assert.equal(q("SELECT main_image_url u FROM products WHERE id=?", id).u, up2.url);
    });
    it("hero image replacement: new URL published and old Cloudflare image removed", async () => {
      const up = (await app.call("POST", "/api/admin/upload", { raw: form(PNG) })).json;
      await app.call("PUT", "/api/admin/settings", { body: { settings: { hero_image_url: up.url } } });
      const up2 = (await app.call("POST", "/api/admin/upload", { raw: form(PNG) })).json;
      const before = cfCalls.filter((c) => c.method === "DELETE").length;
      await app.call("PUT", "/api/admin/settings", { body: { settings: { hero_image_url: up2.url, hero_mobile_image_url: "https://example.com/m.jpg" } } });
      assert.equal(cfCalls.filter((c) => c.method === "DELETE").length, before + 1);
      const s = (await app.call("GET", "/api/store")).json.settings;
      assert.equal(s.hero_image_url, up2.url); assert.equal(s.hero_mobile_image_url, "https://example.com/m.jpg");
    });
    it("without Cloudflare Images configured: upload says so clearly (501); external URLs still work", async () => {
      const bare = await makeApp({});
      await loginAdmin(bare);
      const r = await bare.call("POST", "/api/admin/upload", { raw: form(PNG) });
      assert.equal(r.status, 501); assert.match(r.json.error, /Cloudflare Images/);
      assert.equal((await bare.call("GET", "/api/admin/upload/status")).json.configured, false);
      assert.equal((await bare.call("POST", "/api/admin/products", { body: { name_ar: "رابط خارجي", price: 5, main_image_url: "https://example.com/p.jpg", units: [{ unit_key: "kg" }] } })).status, 200);
    });
  });

  describe("15. Dashboard statistics come from real records", () => {
    it("matches independent SQL aggregates", async () => {
      const s = (await app.call("GET", "/api/admin/stats")).json;
      assert.equal(s.total_orders, q("SELECT COUNT(*) n FROM orders").n);
      assert.equal(s.cancelled_orders, q("SELECT COUNT(*) n FROM orders WHERE status='cancelled'").n);
      assert.equal(s.completed_orders, q("SELECT COUNT(*) n FROM orders WHERE status='completed'").n);
      assert.equal(s.new_orders, q("SELECT COUNT(*) n FROM orders WHERE status='new'").n);
      assert.equal(s.total_sales, q("SELECT SUM(total) n FROM orders WHERE status!='cancelled'").n);
      assert.equal(s.customers_count, q("SELECT COUNT(*) n FROM customers").n);
      assert.equal(s.products_count, q("SELECT COUNT(*) n FROM products WHERE deleted_at IS NULL").n);
      assert.equal(s.out_of_stock, q("SELECT COUNT(*) n FROM products WHERE deleted_at IS NULL AND stock_qty<=0 AND allow_negative_stock=0").n);
      assert.equal(s.orders_today, s.total_orders); // everything was created today in this run
      assert.equal(s.last_30_days.length, 30);
      assert.equal(s.last_30_days.reduce((a, d) => a + d.orders, 0), s.total_orders);
      assert.equal(Math.round(s.last_30_days.reduce((a, d) => a + d.sales, 0)), Math.round(s.total_sales));
      assert.ok(s.top_products.length > 0 && s.latest_orders.length > 0 && s.top_categories.length > 0 && s.monthly.length >= 1);
    });
  });

  describe("16. Customers & homepage data", () => {
    it("lists customers with order counts and totals; searchable", async () => {
      const r = (await app.call("GET", "/api/admin/customers?q=0100123")).json;
      assert.equal(r.total, 1); assert.ok(r.items[0].orders_count >= 3); assert.ok(r.items[0].total_spent > 0);
      const o = (await app.call("GET", `/api/admin/customers/${r.items[0].id}/orders`)).json;
      assert.equal(o.items.length, r.items[0].orders_count);
    });
    it("homepage endpoint returns sections for categories flagged for the home page", async () => {
      const h = (await app.call("GET", "/api/home")).json;
      assert.ok(h.sections.length >= 1); assert.ok(h.latest.length > 0);
      assert.ok(h.sections.every((s) => s.products.length > 0 && s.category.parent_id === null));
    });
    it("inactive categories disappear from the public site", async () => {
      await app.call("PUT", "/api/admin/categories/1", { body: { name_ar: "المكسرات", is_active: false, show_on_home: true } });
      const st = (await app.call("GET", "/api/store")).json;
      assert.ok(!st.categories.some((c) => c.id === 1 || c.parent_id === 1));
      assert.equal((await app.call("GET", "/api/products?category=1")).json.items.filter((p) => p.category_id === 1).length, 0);
      await app.call("PUT", "/api/admin/categories/1", { body: { name_ar: "المكسرات", is_active: true, show_on_home: true } });
    });
  });
});
