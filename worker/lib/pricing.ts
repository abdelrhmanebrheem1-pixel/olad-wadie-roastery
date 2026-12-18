import type { D1Database, Env } from "./types";
import { HttpError } from "./http";
import { round2, round6 } from "./validate";
import { loadSettings, deliveryAreas, numSetting, paymentMethods } from "./settings";

export type SaleMode = "weight" | "package";

/** Selling-unit presets. Weight units derive their price from the per-KG product price. */
export const UNIT_PRESETS: Record<string, { label: string; grams: number | null; step: number; min: number; modes: SaleMode[] }> = {
  ton:        { label: "طن",          grams: 1000000, step: 1, min: 1, modes: ["weight"] },
  bag_50kg:   { label: "شيكارة 50 كيلو", grams: 50000, step: 1, min: 1, modes: ["weight"] },
  bag_25kg:   { label: "شيكارة 25 كيلو", grams: 25000, step: 1, min: 1, modes: ["weight"] },
  kg:         { label: "كيلو",        grams: 1000, step: 1, min: 1, modes: ["weight"] },
  half_kg:    { label: "نصف كيلو",    grams: 500,  step: 1,    min: 1,    modes: ["weight"] },
  quarter_kg: { label: "ربع كيلو",    grams: 250,  step: 1,    min: 1,    modes: ["weight"] },
  g100:       { label: "100 جرام",    grams: 100,  step: 1,    min: 1,    modes: ["weight"] },
  g250:       { label: "250 جرام",    grams: 250,  step: 1,    min: 1,    modes: ["weight"] },
  g500:       { label: "500 جرام",    grams: 500,  step: 1,    min: 1,    modes: ["weight"] },
  gram:       { label: "جرام",        grams: 1,    step: 50,   min: 50,   modes: ["weight"] },
  sack_50kg_pack: { label: "شيكارة 50 كيلو", grams: null, step: 1, min: 1, modes: ["package"] },
  sack_25kg_pack: { label: "شيكارة 25 كيلو", grams: null, step: 1, min: 1, modes: ["package"] },
  pack:       { label: "عبوة",        grams: null, step: 1,    min: 1,    modes: ["package"] },
  jar:        { label: "برطمان",      grams: null, step: 1,    min: 1,    modes: ["package"] },
  box:        { label: "علبة",        grams: null, step: 1,    min: 1,    modes: ["package"] },
  piece:      { label: "قطعة",        grams: null, step: 1,    min: 1,    modes: ["package"] },
};

export interface ProductRow {
  id: number; name_ar: string; name_en: string | null; description: string | null; category_id: number | null; main_image_id?: string | null;
  sale_mode: SaleMode; price: number; discount_price: number | null; stock_qty: number; min_stock: number;
  allow_negative_stock: number; is_active: number; is_available: number; is_featured: number; is_best_seller: number;
  badge: string | null; main_image_url: string | null; created_at: string; updated_at?: string;
}
export interface UnitRow {
  id: number; product_id: number; unit_key: string; label: string; grams: number | null;
  step: number; min_qty: number; price_override: number | null; is_default: number; sort_order: number;
}
export interface OfferRow {
  id: number; title: string; label: string | null; discount_type: "percent" | "fixed_price";
  discount_value: number; product_id: number; offer_price: number | null; ends_at: string | null;
}

export async function loadUnits(db: D1Database, productIds: number[]): Promise<Map<number, UnitRow[]>> {
  const m = new Map<number, UnitRow[]>();
  if (!productIds.length) return m;
  const ph = productIds.map(() => "?").join(",");
  const { results } = await db
    .prepare(`SELECT * FROM product_units WHERE product_id IN (${ph}) ORDER BY sort_order, id`)
    .bind(...productIds).all<UnitRow>();
  for (const u of results) { (m.get(u.product_id) ?? m.set(u.product_id, []).get(u.product_id)!).push(u); }
  return m;
}

export async function loadActiveOffers(db: D1Database, productIds: number[]): Promise<Map<number, OfferRow[]>> {
  const m = new Map<number, OfferRow[]>();
  if (!productIds.length) return m;
  const ph = productIds.map(() => "?").join(",");
  const now = new Date().toISOString();
  const { results } = await db
    .prepare(
      `SELECT o.id, o.title, o.label, o.discount_type, o.discount_value, o.ends_at, op.product_id, op.offer_price
         FROM offers o JOIN offer_products op ON op.offer_id = o.id
        WHERE o.is_active = 1 AND (o.starts_at IS NULL OR o.starts_at <= ?) AND (o.ends_at IS NULL OR o.ends_at > ?)
          AND op.product_id IN (${ph})`
    )
    .bind(now, now, ...productIds).all<OfferRow>();
  for (const o of results) { (m.get(o.product_id) ?? m.set(o.product_id, []).get(o.product_id)!).push(o); }
  return m;
}

/** Best (lowest) price ratio from the product's own discount price and any active offers. */
export function discountInfo(p: ProductRow, offers: OfferRow[] = []) {
  let ratio = 1;
  let label: string | null = null;
  let source: "product" | "offer" | null = null;
  let endsAt: string | null = null;
  if (p.discount_price != null && p.price > 0 && p.discount_price < p.price) {
    ratio = p.discount_price / p.price; label = p.badge || "خصم"; source = "product";
  }
  for (const o of offers) {
    let r = 1;
    if (o.discount_type === "percent") r = 1 - Math.min(Math.max(o.discount_value, 0), 100) / 100;
    else if (o.offer_price != null && p.price > 0) r = Math.max(o.offer_price, 0) / p.price;
    if (r < ratio) { ratio = r; label = o.label || o.title; source = "offer"; endsAt = o.ends_at; }
  }
  return { ratio, label, source, endsAt, onSale: ratio < 1 };
}

export function unitRegularPrice(p: ProductRow, u: UnitRow): number {
  if (u.price_override != null) return u.price_override;
  return p.sale_mode === "weight" ? p.price * ((u.grams ?? 0) / 1000) : p.price;
}

/** Amount of product stock (kg or packages) consumed by `qty` of unit `u`. */
export const stockUsed = (p: ProductRow, u: UnitRow, qty: number) =>
  round6(p.sale_mode === "weight" ? (qty * (u.grams ?? 0)) / 1000 : qty);

export const isOrderable = (p: ProductRow) =>
  !!p.is_active && !!p.is_available && (p.stock_qty > 0 || !!p.allow_negative_stock);

export function presentProduct(
  p: ProductRow, units: UnitRow[], offers: OfferRow[], images: { url: string; image_id?: string | null }[] = [], admin = false
) {
  const d = discountInfo(p, offers);
  const unitOut = units.map((u) => {
    const regular = round2(unitRegularPrice(p, u));
    const final = round2(regular * d.ratio);
    const maxQty = p.allow_negative_stock || p.stock_qty <= 0 ? (p.allow_negative_stock ? null : 0)
      : Math.floor(round6(p.stock_qty / (stockUsed(p, u, 1))) / u.step + 1e-9) * u.step;
    return {
      key: u.unit_key, label: u.label, grams: u.grams, step: u.step, min_qty: u.min_qty,
      price: regular, final_price: final, is_default: !!u.is_default,
      max_qty: maxQty === null ? null : round6(maxQty),
    };
  });
  return {
    id: p.id, name_ar: p.name_ar, name_en: p.name_en, description: p.description, category_id: p.category_id,
    sale_mode: p.sale_mode,
    price: p.price, final_price: round2(p.price * d.ratio), on_sale: d.onSale,
    discount_percent: d.onSale ? Math.round((1 - d.ratio) * 100) : 0,
    offer_label: d.label, offer_ends_at: d.endsAt, discount_price: p.discount_price,
    badge: p.badge, is_featured: !!p.is_featured, is_best_seller: !!p.is_best_seller,
    is_active: !!p.is_active, is_available: !!p.is_available, orderable: isOrderable(p),
    low_stock: p.min_stock > 0 && p.stock_qty > 0 && p.stock_qty <= p.min_stock,
    main_image_url: p.main_image_url, images: images.map((i) => i.url),
    units: unitOut, created_at: p.created_at,
    ...(admin ? { stock_qty: p.stock_qty, min_stock: p.min_stock, allow_negative_stock: !!p.allow_negative_stock, main_image_id: p.main_image_id ?? null, image_records: images } : {}),
  };
}

// ───────────────────────── Cart quote / order pricing ─────────────────────────

export interface CartInput { product_id: number; unit_key: string; qty: number }
export interface QuoteLine {
  product_id: number; name: string; image: string | null; unit_key: string; unit_label: string; unit_grams: number | null;
  qty: number; unit_price: number; regular_unit_price: number; line_total: number; stock_used: number; issue?: string;
}
export interface Quote {
  lines: QuoteLine[]; subtotal: number; delivery_fee: number; total: number; free_delivery: boolean;
  min_order_amount: number; issues: string[];
  _products: Map<number, ProductRow>;
}

export function parseCart(raw: unknown): CartInput[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new HttpError(400, "السلة فارغة");
  if (raw.length > 60) throw new HttpError(400, "عدد المنتجات في السلة كبير جداً");
  const merged = new Map<string, CartInput>();
  for (const r of raw) {
    const o = (r ?? {}) as Record<string, unknown>;
    const product_id = Number(o.product_id);
    const qty = Number(o.qty);
    const unit_key = typeof o.unit_key === "string" ? o.unit_key : "";
    if (!Number.isInteger(product_id) || product_id <= 0 || !unit_key || !Number.isFinite(qty) || qty <= 0 || qty > 1000)
      throw new HttpError(400, "بيانات السلة غير صالحة");
    const k = `${product_id}:${unit_key}`;
    const prev = merged.get(k);
    if (prev) prev.qty = round6(prev.qty + qty); else merged.set(k, { product_id, unit_key, qty: round6(qty) });
  }
  return [...merged.values()];
}

export async function buildQuote(env: Env, items: CartInput[], area?: string | null): Promise<Quote> {
  const db = env.DB;
  const ids = [...new Set(items.map((i) => i.product_id))];
  const ph = ids.map(() => "?").join(",");
  const { results: prods } = await db
    .prepare(`SELECT * FROM products WHERE id IN (${ph}) AND deleted_at IS NULL`).bind(...ids).all<ProductRow>();
  const pm = new Map(prods.map((p) => [p.id, p]));
  const [units, offers, settings] = await Promise.all([loadUnits(db, ids), loadActiveOffers(db, ids), loadSettings(db)]);

  const lines: QuoteLine[] = [];
  const issues: string[] = [];
  const perProductStock = new Map<number, number>();

  for (const it of items) {
    const p = pm.get(it.product_id);
    const u = p ? (units.get(p.id) ?? []).find((x) => x.unit_key === it.unit_key) : undefined;
    const base: QuoteLine = {
      product_id: it.product_id, name: p?.name_ar ?? "منتج غير موجود", image: p?.main_image_url ?? null,
      unit_key: it.unit_key, unit_label: u?.label ?? it.unit_key, unit_grams: u?.grams ?? null, qty: it.qty,
      unit_price: 0, regular_unit_price: 0, line_total: 0, stock_used: 0,
    };
    let issue: string | undefined;
    if (!p || !p.is_active) issue = "هذا المنتج غير متاح حالياً";
    else if (!p.is_available) issue = "هذا المنتج غير متاح حالياً";
    else if (!u) issue = "وحدة البيع المختارة غير متاحة";
    else {
      const eps = 1e-6;
      if (it.qty + eps < u.min_qty) issue = `الحد الأدنى للكمية ${u.min_qty} ${u.label}`;
      else if (Math.abs(it.qty / u.step - Math.round(it.qty / u.step)) > eps) issue = `الكمية يجب أن تكون من مضاعفات ${u.step}`;
    }
    if (issue || !p || !u) { base.issue = issue; issues.push(`${base.name}: ${issue}`); lines.push(base); continue; }

    const d = discountInfo(p, offers.get(p.id) ?? []);
    const regular = round2(unitRegularPrice(p, u));
    const unitPrice = round2(regular * d.ratio);
    const used = stockUsed(p, u, it.qty);
    perProductStock.set(p.id, round6((perProductStock.get(p.id) ?? 0) + used));
    lines.push({ ...base, unit_price: unitPrice, regular_unit_price: regular, line_total: round2(unitPrice * it.qty), stock_used: used });
  }

  // Stock check per product (all lines of the same product together).
  for (const [pid, need] of perProductStock) {
    const p = pm.get(pid)!;
    if (!p.allow_negative_stock && need > p.stock_qty + 1e-9) {
      const msg = p.stock_qty <= 0 ? "نفدت الكمية" : "الكمية المطلوبة أكبر من المتاح حالياً";
      issues.push(`${p.name_ar}: ${msg}`);
      for (const l of lines) if (l.product_id === pid && !l.issue) l.issue = msg;
    }
  }

  const subtotal = round2(lines.filter((l) => !l.issue || l.line_total > 0).reduce((s, l) => s + l.line_total, 0));
  const areas = deliveryAreas(settings);
  let fee = numSetting(settings, "delivery_fee");
  if (area) {
    const a = areas.find((x) => x.name === area);
    if (a) fee = a.fee;
  }
  const freeOver = numSetting(settings, "free_delivery_over");
  const free = freeOver > 0 && subtotal >= freeOver;
  const deliveryFee = free ? 0 : round2(fee);
  const minOrder = numSetting(settings, "min_order_amount");
  if (minOrder > 0 && subtotal < minOrder) issues.push(`الحد الأدنى للطلب ${minOrder} ج.م`);

  return {
    lines, subtotal, delivery_fee: deliveryFee, total: round2(subtotal + deliveryFee), free_delivery: free,
    min_order_amount: minOrder, issues, _products: pm,
  };
}

export { paymentMethods, deliveryAreas };
