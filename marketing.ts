import type { Router } from "../lib/http";
import { HttpError, readJson } from "../lib/http";
import type { Ctx } from "../lib/types";
import { bool, dateOrNull, httpsUrlOrNull, int, num, oneOf, optStr, str } from "../lib/validate";
import { deleteImage } from "../lib/images";

const LABELS = ["عرض خاص", "الأكثر مبيعاً", "جديد", "خصم", "عرض لفترة محدودة"];

function offerStatus(o: { is_active: number; starts_at: string | null; ends_at: string | null }) {
  const now = Date.now();
  if (!o.is_active) return "inactive";
  if (o.ends_at && new Date(o.ends_at).getTime() <= now) return "expired";
  if (o.starts_at && new Date(o.starts_at).getTime() > now) return "scheduled";
  return "active";
}

export function registerMarketing(r: Router) {
  // ───────── offers ─────────
  r.get("/api/admin/offers", async (c) => {
    const { results } = await c.env.DB.prepare("SELECT * FROM offers ORDER BY id DESC").all<{ id: number; is_active: number; starts_at: string | null; ends_at: string | null }>();
    const links = await c.env.DB.prepare(
      `SELECT op.offer_id, op.product_id, op.offer_price, p.name_ar, p.price FROM offer_products op JOIN products p ON p.id = op.product_id WHERE p.deleted_at IS NULL`
    ).all<{ offer_id: number; product_id: number; offer_price: number | null; name_ar: string; price: number }>();
    return {
      items: results.map((o) => ({ ...o, status: offerStatus(o), products: links.results.filter((l) => l.offer_id === o.id) })),
    };
  }, true);

  async function offerFields(c: Ctx, b: Record<string, unknown>) {
    const title = str(b, "title", "عنوان العرض", { max: 120 });
    const label = optStr(b, "label", "الشارة", 40);
    if (label && !LABELS.includes(label)) throw new HttpError(400, "شارة غير صالحة");
    const type = oneOf(b, "discount_type", "نوع الخصم", ["percent", "fixed_price"] as const);
    const value = type === "percent" ? num(b, "discount_value", "نسبة الخصم", { min: 1, max: 95 })! : 0;
    const starts = dateOrNull(b, "starts_at", "تاريخ البداية");
    const ends = dateOrNull(b, "ends_at", "تاريخ الانتهاء");
    if (starts && ends && new Date(ends) <= new Date(starts)) throw new HttpError(400, "تاريخ الانتهاء يجب أن يكون بعد البداية");
    const raw = Array.isArray(b.products) ? (b.products as Record<string, unknown>[]) : [];
    if (raw.length === 0) throw new HttpError(400, "اختر منتجاً واحداً على الأقل للعرض");
    if (raw.length > 200) throw new HttpError(400, "عدد المنتجات كبير");
    const prods = raw.map((x) => ({
      product_id: int(x, "product_id", "المنتج", { min: 1 })!,
      offer_price: type === "fixed_price" ? num(x, "offer_price", "سعر العرض", { min: 0, max: 1e7 }) : null,
    }));
    const ids = [...new Set(prods.map((p) => p.product_id))];
    const { results } = await c.env.DB.prepare(`SELECT id, price FROM products WHERE deleted_at IS NULL AND id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all<{ id: number; price: number }>();
    if (results.length !== ids.length) throw new HttpError(400, "أحد المنتجات المختارة غير موجود");
    if (type === "fixed_price")
      for (const p of prods) {
        const pr = results.find((x) => x.id === p.product_id)!;
        if (p.offer_price! >= pr.price) throw new HttpError(400, "سعر العرض يجب أن يكون أقل من السعر الأصلي للمنتج");
      }
    return { title, description: optStr(b, "description", "الوصف", 500), label, type, value, starts, ends, is_active: bool(b, "is_active", true), prods: [...new Map(prods.map((p) => [p.product_id, p])).values()] };
  }

  r.post("/api/admin/offers", async (c) => {
    const f = await offerFields(c, await readJson(c.req));
    const res = await c.env.DB.prepare(
      "INSERT INTO offers (title,description,label,discount_type,discount_value,starts_at,ends_at,is_active) VALUES (?,?,?,?,?,?,?,?)"
    ).bind(f.title, f.description, f.label, f.type, f.value, f.starts, f.ends, f.is_active).run();
    const id = res.meta.last_row_id as number;
    await c.env.DB.batch(f.prods.map((p) => c.env.DB.prepare("INSERT INTO offer_products (offer_id,product_id,offer_price) VALUES (?,?,?)").bind(id, p.product_id, p.offer_price)));
    return { ok: true, id };
  }, true);

  r.put("/api/admin/offers/:id", async (c) => {
    const id = Number(c.params.id);
    if (!(await c.env.DB.prepare("SELECT 1 AS x FROM offers WHERE id = ?").bind(id).first())) throw new HttpError(404, "العرض غير موجود");
    const f = await offerFields(c, await readJson(c.req));
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE offers SET title=?,description=?,label=?,discount_type=?,discount_value=?,starts_at=?,ends_at=?,is_active=? WHERE id=?")
        .bind(f.title, f.description, f.label, f.type, f.value, f.starts, f.ends, f.is_active, id),
      c.env.DB.prepare("DELETE FROM offer_products WHERE offer_id = ?").bind(id),
      ...f.prods.map((p) => c.env.DB.prepare("INSERT INTO offer_products (offer_id,product_id,offer_price) VALUES (?,?,?)").bind(id, p.product_id, p.offer_price)),
    ]);
    return { ok: true };
  }, true);

  r.patch("/api/admin/offers/:id", async (c) => {
    const b = await readJson(c.req);
    const res = await c.env.DB.prepare("UPDATE offers SET is_active = ? WHERE id = ?").bind(bool(b, "is_active"), Number(c.params.id)).run();
    if (!res.meta.changes) throw new HttpError(404, "العرض غير موجود");
    return { ok: true };
  }, true);

  r.delete("/api/admin/offers/:id", async (c) => {
    const res = await c.env.DB.prepare("DELETE FROM offers WHERE id = ?").bind(Number(c.params.id)).run();
    if (!res.meta.changes) throw new HttpError(404, "العرض غير موجود");
    return { ok: true };
  }, true);

  // ───────── promo banners ─────────
  r.get("/api/admin/banners", async (c) => {
    const { results } = await c.env.DB.prepare("SELECT * FROM promo_banners ORDER BY sort_order, id").all();
    return { items: results };
  }, true);

  function bannerFields(b: Record<string, unknown>) {
    const starts = dateOrNull(b, "starts_at", "تاريخ البداية");
    const ends = dateOrNull(b, "ends_at", "تاريخ الانتهاء");
    if (starts && ends && new Date(ends) <= new Date(starts)) throw new HttpError(400, "تاريخ الانتهاء يجب أن يكون بعد البداية");
    const image_url = httpsUrlOrNull(b, "image_url", "رابط الصورة");
    return {
      title: str(b, "title", "عنوان البانر", { max: 120 }), subtitle: optStr(b, "subtitle", "النص الفرعي", 250),
      image_url, image_id: image_url ? optStr(b, "image_id", "معرف الصورة", 100) : null,
      link_url: httpsUrlOrNull(b, "link_url", "الرابط", true), cta_text: optStr(b, "cta_text", "نص الزر", 40),
      sort_order: int(b, "sort_order", "الترتيب", { required: false, min: 0, max: 100000 }) ?? 0,
      is_active: bool(b, "is_active", true), starts, ends,
    };
  }

  r.post("/api/admin/banners", async (c) => {
    const f = bannerFields(await readJson(c.req));
    const res = await c.env.DB.prepare(
      "INSERT INTO promo_banners (title,subtitle,image_url,image_id,link_url,cta_text,sort_order,is_active,starts_at,ends_at) VALUES (?,?,?,?,?,?,?,?,?,?)"
    ).bind(f.title, f.subtitle, f.image_url, f.image_id, f.link_url, f.cta_text, f.sort_order, f.is_active, f.starts, f.ends).run();
    return { ok: true, id: res.meta.last_row_id };
  }, true);

  r.put("/api/admin/banners/:id", async (c) => {
    const id = Number(c.params.id);
    const old = await c.env.DB.prepare("SELECT image_id FROM promo_banners WHERE id = ?").bind(id).first<{ image_id: string | null }>();
    if (!old) throw new HttpError(404, "البانر غير موجود");
    const f = bannerFields(await readJson(c.req));
    await c.env.DB.prepare(
      "UPDATE promo_banners SET title=?,subtitle=?,image_url=?,image_id=?,link_url=?,cta_text=?,sort_order=?,is_active=?,starts_at=?,ends_at=? WHERE id=?"
    ).bind(f.title, f.subtitle, f.image_url, f.image_id, f.link_url, f.cta_text, f.sort_order, f.is_active, f.starts, f.ends, id).run();
    if (old.image_id && old.image_id !== f.image_id) c.exec.waitUntil(deleteImage(c.env, old.image_id));
    return { ok: true };
  }, true);

  r.delete("/api/admin/banners/:id", async (c) => {
    const id = Number(c.params.id);
    const old = await c.env.DB.prepare("SELECT image_id FROM promo_banners WHERE id = ?").bind(id).first<{ image_id: string | null }>();
    if (!old) throw new HttpError(404, "البانر غير موجود");
    await c.env.DB.prepare("DELETE FROM promo_banners WHERE id = ?").bind(id).run();
    c.exec.waitUntil(deleteImage(c.env, old.image_id));
    return { ok: true };
  }, true);
}
