import type { Router } from "../lib/http";
import { HttpError, readJson } from "../lib/http";
import type { Ctx } from "../lib/types";
import { bool, httpsUrlOrNull, int, normalizeSearch, num, oneOf, optStr, round6, str } from "../lib/validate";
import { UNIT_PRESETS, type SaleMode } from "../lib/pricing";
import { deleteImage } from "../lib/images";
import { getProductDetail, loadCategories, parseProductQuery, queryProducts } from "./public";

const BADGES = ["عرض خاص", "الأكثر مبيعاً", "جديد", "خصم", "عرض لفترة محدودة"];

function cleanup(c: Ctx, imageId?: string | null) {
  if (imageId) c.exec.waitUntil(deleteImage(c.env, imageId));
}

export function registerCatalog(r: Router) {
  // ───────── categories ─────────
  r.get("/api/admin/categories", async (c) => ({ items: await loadCategories(c.env, true) }), true);

  async function categoryFields(c: Ctx, b: Record<string, unknown>, selfId?: number) {
    const name_ar = str(b, "name_ar", "اسم القسم", { max: 80 });
    const name_en = optStr(b, "name_en", "الاسم الإنجليزي", 80);
    const parent_id = int(b, "parent_id", "القسم الأب", { required: false, min: 1 });
    if (parent_id != null) {
      if (parent_id === selfId) throw new HttpError(400, "لا يمكن جعل القسم أباً لنفسه");
      const parent = await c.env.DB.prepare("SELECT id, parent_id FROM categories WHERE id = ?").bind(parent_id).first<{ id: number; parent_id: number | null }>();
      if (!parent) throw new HttpError(400, "القسم الأب غير موجود");
      if (parent.parent_id !== null) throw new HttpError(400, "الأقسام تدعم مستويين فقط");
      if (selfId) {
        const kids = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM categories WHERE parent_id = ?").bind(selfId).first<{ n: number }>();
        if ((kids?.n ?? 0) > 0) throw new HttpError(400, "لا يمكن نقل قسم رئيسي له أقسام فرعية ليصبح فرعياً");
      }
    }
    const image_url = httpsUrlOrNull(b, "image_url", "رابط الصورة");
    return {
      name_ar, name_en, parent_id, image_url, image_id: image_url ? optStr(b, "image_id", "معرف الصورة", 100) : null,
      sort_order: int(b, "sort_order", "الترتيب", { required: false, min: 0, max: 100000 }) ?? 0,
      is_active: bool(b, "is_active", true), show_on_home: bool(b, "show_on_home", false),
    };
  }

  r.post("/api/admin/categories", async (c) => {
    const f = await categoryFields(c, await readJson(c.req));
    const res = await c.env.DB
      .prepare("INSERT INTO categories (parent_id,name_ar,name_en,image_url,image_id,sort_order,is_active,show_on_home) VALUES (?,?,?,?,?,?,?,?)")
      .bind(f.parent_id, f.name_ar, f.name_en, f.image_url, f.image_id, f.sort_order, f.is_active, f.show_on_home).run();
    return { ok: true, id: res.meta.last_row_id };
  }, true);

  r.put("/api/admin/categories/:id", async (c) => {
    const id = Number(c.params.id);
    const old = await c.env.DB.prepare("SELECT image_id FROM categories WHERE id = ?").bind(id).first<{ image_id: string | null }>();
    if (!old) throw new HttpError(404, "القسم غير موجود");
    const f = await categoryFields(c, await readJson(c.req), id);
    await c.env.DB
      .prepare("UPDATE categories SET parent_id=?,name_ar=?,name_en=?,image_url=?,image_id=?,sort_order=?,is_active=?,show_on_home=? WHERE id=?")
      .bind(f.parent_id, f.name_ar, f.name_en, f.image_url, f.image_id, f.sort_order, f.is_active, f.show_on_home, id).run();
    if (old.image_id && old.image_id !== f.image_id) cleanup(c, old.image_id);
    return { ok: true };
  }, true);

  r.put("/api/admin/categories-order", async (c) => {
    const b = await readJson(c.req);
    const ids = Array.isArray(b.ids) ? b.ids.map(Number).filter(Number.isInteger) : [];
    if (!ids.length || ids.length > 500) throw new HttpError(400, "قائمة الترتيب غير صالحة");
    await c.env.DB.batch(ids.map((id, i) => c.env.DB.prepare("UPDATE categories SET sort_order = ? WHERE id = ?").bind(i + 1, id)));
    return { ok: true };
  }, true);

  // Deleting never silently orphans or destroys data: products must be moved first (or the category deactivated).
  r.delete("/api/admin/categories/:id", async (c) => {
    const id = Number(c.params.id);
    const cat = await c.env.DB.prepare("SELECT id, image_id FROM categories WHERE id = ?").bind(id).first<{ id: number; image_id: string | null }>();
    if (!cat) throw new HttpError(404, "القسم غير موجود");
    const kids = (await c.env.DB.prepare("SELECT COUNT(*) AS n FROM categories WHERE parent_id = ?").bind(id).first<{ n: number }>())?.n ?? 0;
    if (kids > 0) throw new HttpError(409, "لا يمكن حذف قسم يحتوي على أقسام فرعية. احذف الأقسام الفرعية أو انقلها أولاً.", { subcategories: kids });
    const products = (await c.env.DB.prepare("SELECT COUNT(*) AS n FROM products WHERE category_id = ? AND deleted_at IS NULL").bind(id).first<{ n: number }>())?.n ?? 0;
    const moveRaw = c.url.searchParams.get("moveTo");
    if (products > 0) {
      if (!moveRaw) throw new HttpError(409, `هذا القسم يحتوي على ${products} منتج. اختر قسماً لنقل المنتجات إليه قبل الحذف، أو عطّل القسم بدلاً من حذفه.`, { products });
      const target = moveRaw === "none" ? null : Number(moveRaw);
      if (target !== null) {
        if (!Number.isInteger(target) || target === id) throw new HttpError(400, "قسم النقل غير صالح");
        if (!(await c.env.DB.prepare("SELECT 1 AS x FROM categories WHERE id = ?").bind(target).first())) throw new HttpError(400, "قسم النقل غير موجود");
      }
      await c.env.DB.batch([
        c.env.DB.prepare("UPDATE products SET category_id = ?, updated_at = ? WHERE category_id = ?").bind(target, new Date().toISOString(), id),
        c.env.DB.prepare("DELETE FROM categories WHERE id = ?").bind(id),
      ]);
    } else {
      // Archived (soft-deleted) products may still point here; detach them so the FK allows the delete.
      await c.env.DB.batch([
        c.env.DB.prepare("UPDATE products SET category_id = NULL WHERE category_id = ?").bind(id),
        c.env.DB.prepare("DELETE FROM categories WHERE id = ?").bind(id),
      ]);
    }
    cleanup(c, cat.image_id);
    return { ok: true, moved: products };
  }, true);

  // ───────── products ─────────
  r.get("/api/admin/products", (c) => queryProducts(c.env, parseProductQuery(c.url, true)), true);
  r.get("/api/admin/products/:id", (c) => getProductDetail(c.env, Number(c.params.id), true), true);
  r.get("/api/admin/unit-presets", () => ({ presets: UNIT_PRESETS }), true);

  interface UnitIn { unit_key: string; label: string; grams: number | null; step: number; min_qty: number; price_override: number | null; is_default: number; sort_order: number }

  function parseUnits(raw: unknown, mode: SaleMode): UnitIn[] {
    if (!Array.isArray(raw) || raw.length === 0) throw new HttpError(400, "أضف وحدة بيع واحدة على الأقل");
    if (raw.length > 12) throw new HttpError(400, "عدد وحدات البيع كبير");
    const seen = new Set<string>();
    const out: UnitIn[] = raw.map((u, i) => {
      const o = (u ?? {}) as Record<string, unknown>;
      const key = str(o, "unit_key", "وحدة البيع", { max: 30 });
      const preset = UNIT_PRESETS[key];
      if (!preset) throw new HttpError(400, `وحدة البيع غير معروفة: ${key}`);
      if (!preset.modes.includes(mode)) throw new HttpError(400, `الوحدة "${preset.label}" لا تناسب نوع بيع هذا المنتج`);
      if (seen.has(key)) throw new HttpError(400, "لا يمكن تكرار نفس وحدة البيع");
      seen.add(key);
      const step = num(o, "step", "خطوة الكمية", { required: false, min: 0.01, max: 1000 }) ?? preset.step;
      const min = num(o, "min_qty", "الحد الأدنى للكمية", { required: false, min: 0.01, max: 1000 }) ?? preset.min;
      return {
        unit_key: key, label: optStr(o, "label", "اسم الوحدة", 40) ?? preset.label, grams: preset.grams, step, min_qty: min,
        price_override: num(o, "price_override", "سعر الوحدة", { required: false, min: 0, max: 1e7 }),
        is_default: bool(o, "is_default"), sort_order: i,
      };
    });
    if (!out.some((u) => u.is_default)) out[0].is_default = 1;
    let seenDefault = false;
    for (const u of out) { if (u.is_default && seenDefault) u.is_default = 0; if (u.is_default) seenDefault = true; }
    return out;
  }

  async function productFields(b: Record<string, unknown>) {
    const mode = oneOf(b, "sale_mode", "نوع البيع", ["weight", "package"] as const, "weight") as SaleMode;
    const name_ar = str(b, "name_ar", "اسم المنتج", { max: 150 });
    const name_en = optStr(b, "name_en", "الاسم الإنجليزي", 150);
    const price = num(b, "price", "السعر", { min: 0, max: 1e7 })!;
    const discount = num(b, "discount_price", "سعر الخصم", { required: false, min: 0, max: 1e7 });
    if (discount != null && discount >= price) throw new HttpError(400, "سعر الخصم يجب أن يكون أقل من السعر الأصلي");
    const badge = optStr(b, "badge", "الشارة", 40);
    if (badge && !BADGES.includes(badge)) throw new HttpError(400, "شارة غير صالحة");
    const image = httpsUrlOrNull(b, "main_image_url", "رابط الصورة الرئيسية");
    const gallery = Array.isArray(b.images) ? (b.images as unknown[]).slice(0, 10) : [];
    const images = gallery.map((g) => {
      const o = typeof g === "string" ? { url: g } : ((g ?? {}) as Record<string, unknown>);
      return { url: httpsUrlOrNull(o, "url", "رابط الصورة")!, image_id: optStr(o, "image_id", "معرف الصورة", 100) };
    }).filter((g) => g.url);
    return {
      mode, name_ar, name_en, search: normalizeSearch(`${name_ar} ${name_en ?? ""}`),
      description: optStr(b, "description", "الوصف", 4000),
      category_id: int(b, "category_id", "القسم", { required: false, min: 1 }),
      price, discount, stock: round6(num(b, "stock_qty", "المخزون", { required: false, min: -1e6, max: 1e7 }) ?? 0),
      min_stock: num(b, "min_stock", "حد التنبيه", { required: false, min: 0, max: 1e7 }) ?? 0,
      allow_negative: bool(b, "allow_negative_stock"),
      is_active: bool(b, "is_active", true), is_available: bool(b, "is_available", true),
      is_featured: bool(b, "is_featured"), is_best: bool(b, "is_best_seller"), badge,
      image, image_id: image ? optStr(b, "main_image_id", "معرف الصورة", 100) : null,
      images, units: parseUnits(b.units, mode),
    };
  }

  async function assertCategory(c: Ctx, id: number | null) {
    if (id != null && !(await c.env.DB.prepare("SELECT 1 AS x FROM categories WHERE id = ?").bind(id).first()))
      throw new HttpError(400, "القسم غير موجود");
  }

  r.post("/api/admin/products", async (c) => {
    const f = await productFields(await readJson(c.req));
    await assertCategory(c, f.category_id);
    if (f.stock < 0 && !f.allow_negative) throw new HttpError(400, "المخزون لا يمكن أن يكون سالباً");
    const db = c.env.DB;
    const now = new Date().toISOString();
    const res = await db.prepare(
      `INSERT INTO products (name_ar,name_en,search_text,description,category_id,sale_mode,price,discount_price,stock_qty,min_stock,
         allow_negative_stock,is_active,is_available,is_featured,is_best_seller,badge,main_image_url,main_image_id,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(f.name_ar, f.name_en, f.search, f.description, f.category_id, f.mode, f.price, f.discount, f.stock, f.min_stock,
      f.allow_negative, f.is_active, f.is_available, f.is_featured, f.is_best, f.badge, f.image, f.image_id, now, now).run();
    const id = res.meta.last_row_id as number;
    const stmts = f.units.map((u) => db.prepare(
      "INSERT INTO product_units (product_id,unit_key,label,grams,step,min_qty,price_override,is_default,sort_order) VALUES (?,?,?,?,?,?,?,?,?)"
    ).bind(id, u.unit_key, u.label, u.grams, u.step, u.min_qty, u.price_override, u.is_default, u.sort_order));
    f.images.forEach((g, i) => stmts.push(db.prepare("INSERT INTO product_images (product_id,url,image_id,sort_order) VALUES (?,?,?,?)").bind(id, g.url, g.image_id, i)));
    if (f.stock !== 0) stmts.push(db.prepare(
      "INSERT INTO inventory_movements (product_id,type,qty_change,qty_after,reason,admin_id,created_at) VALUES (?,?,?,?,?,?,?)"
    ).bind(id, "initial", f.stock, f.stock, "رصيد افتتاحي", c.admin!.adminId, now));
    await db.batch(stmts);
    return { ok: true, id };
  }, true);

  // Stock is intentionally NOT editable here once a product exists: use the inventory endpoints so every
  // change is recorded in the movement history.
  r.put("/api/admin/products/:id", async (c) => {
    const id = Number(c.params.id);
    const db = c.env.DB;
    const old = await db.prepare("SELECT main_image_id FROM products WHERE id = ? AND deleted_at IS NULL").bind(id).first<{ main_image_id: string | null }>();
    if (!old) throw new HttpError(404, "المنتج غير موجود");
    const f = await productFields(await readJson(c.req));
    await assertCategory(c, f.category_id);
    const oldImgs = await db.prepare("SELECT image_id FROM product_images WHERE product_id = ?").bind(id).all<{ image_id: string | null }>();
    const now = new Date().toISOString();
    const stmts = [
      db.prepare(
        `UPDATE products SET name_ar=?,name_en=?,search_text=?,description=?,category_id=?,sale_mode=?,price=?,discount_price=?,min_stock=?,
           allow_negative_stock=?,is_active=?,is_available=?,is_featured=?,is_best_seller=?,badge=?,main_image_url=?,main_image_id=?,updated_at=? WHERE id=?`
      ).bind(f.name_ar, f.name_en, f.search, f.description, f.category_id, f.mode, f.price, f.discount, f.min_stock,
        f.allow_negative, f.is_active, f.is_available, f.is_featured, f.is_best, f.badge, f.image, f.image_id, now, id),
      db.prepare("DELETE FROM product_units WHERE product_id = ?").bind(id),
      db.prepare("DELETE FROM product_images WHERE product_id = ?").bind(id),
    ];
    for (const u of f.units) stmts.push(db.prepare(
      "INSERT INTO product_units (product_id,unit_key,label,grams,step,min_qty,price_override,is_default,sort_order) VALUES (?,?,?,?,?,?,?,?,?)"
    ).bind(id, u.unit_key, u.label, u.grams, u.step, u.min_qty, u.price_override, u.is_default, u.sort_order));
    f.images.forEach((g, i) => stmts.push(db.prepare("INSERT INTO product_images (product_id,url,image_id,sort_order) VALUES (?,?,?,?)").bind(id, g.url, g.image_id, i)));
    await db.batch(stmts);
    const keep = new Set([f.image_id, ...f.images.map((g) => g.image_id)]);
    for (const x of [old.main_image_id, ...oldImgs.results.map((o) => o.image_id)]) if (x && !keep.has(x)) cleanup(c, x);
    return { ok: true };
  }, true);

  // Quick toggles used by the product table (active / featured / best seller / available).
  r.patch("/api/admin/products/:id", async (c) => {
    const id = Number(c.params.id);
    const b = await readJson(c.req);
    const allowed = ["is_active", "is_available", "is_featured", "is_best_seller"];
    const sets: string[] = []; const args: unknown[] = [];
    for (const k of allowed) if (k in b) { sets.push(`${k} = ?`); args.push(bool(b, k)); }
    if ("price" in b) { sets.push("price = ?"); args.push(num(b, "price", "السعر", { min: 0, max: 1e7 })); }
    if ("discount_price" in b) {
      const d = num(b, "discount_price", "سعر الخصم", { required: false, min: 0, max: 1e7 });
      sets.push("discount_price = ?"); args.push(d);
    }
    if (!sets.length) throw new HttpError(400, "لا توجد تغييرات");
    sets.push("updated_at = ?"); args.push(new Date().toISOString());
    const cur = await c.env.DB.prepare("SELECT price, discount_price FROM products WHERE id = ? AND deleted_at IS NULL").bind(id).first<{ price: number; discount_price: number | null }>();
    if (!cur) throw new HttpError(404, "المنتج غير موجود");
    const newPrice = "price" in b ? Number(b.price) : cur.price;
    const newDisc = "discount_price" in b ? (b.discount_price === null || b.discount_price === "" ? null : Number(b.discount_price)) : cur.discount_price;
    if (newDisc != null && newDisc >= newPrice) throw new HttpError(400, "سعر الخصم يجب أن يكون أقل من السعر الأصلي");
    await c.env.DB.prepare(`UPDATE products SET ${sets.join(", ")} WHERE id = ?`).bind(...args, id).run();
    return { ok: true };
  }, true);

  // Soft delete: keeps order history and inventory history intact; the product disappears everywhere else.
  r.delete("/api/admin/products/:id", async (c) => {
    const id = Number(c.params.id);
    const res = await c.env.DB.prepare("UPDATE products SET deleted_at = ?, is_active = 0, updated_at = ? WHERE id = ? AND deleted_at IS NULL")
      .bind(new Date().toISOString(), new Date().toISOString(), id).run();
    if (!res.meta.changes) throw new HttpError(404, "المنتج غير موجود");
    return { ok: true };
  }, true);
}
