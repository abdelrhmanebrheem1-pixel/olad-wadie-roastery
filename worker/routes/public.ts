import type { Router } from "../lib/http";
import { HttpError } from "../lib/http";
import type { Env } from "../lib/types";
import { loadSettings, deliveryAreas, paymentMethods } from "../lib/settings";
import { loadActiveOffers, loadUnits, presentProduct, type ProductRow } from "../lib/pricing";
import { normalizeSearch } from "../lib/validate";

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (m) => "\\" + m);
const VISIBLE_SQL = "(c.id IS NULL OR (c.is_active = 1 AND (pc.id IS NULL OR pc.is_active = 1)))";
const ON_SALE_SQL = `((p.discount_price IS NOT NULL AND p.discount_price < p.price) OR EXISTS (
  SELECT 1 FROM offer_products op JOIN offers o ON o.id = op.offer_id
   WHERE op.product_id = p.id AND o.is_active = 1 AND (o.starts_at IS NULL OR o.starts_at <= ?) AND (o.ends_at IS NULL OR o.ends_at > ?)))`;

export interface ProductQuery {
  q?: string; category?: number; sort?: string; featured?: boolean; best?: boolean; offers?: boolean;
  status?: string; page: number; pageSize: number; admin: boolean;
}

export function parseProductQuery(url: URL, admin: boolean): ProductQuery {
  const sp = url.searchParams;
  const page = Math.max(1, parseInt(sp.get("page") || "1", 10) || 1);
  const maxSize = admin ? 100 : 60;
  const pageSize = Math.min(maxSize, Math.max(1, parseInt(sp.get("pageSize") || "24", 10) || 24));
  const cat = parseInt(sp.get("category") || "", 10);
  return {
    q: sp.get("q")?.slice(0, 100) || undefined, category: Number.isInteger(cat) ? cat : undefined,
    sort: sp.get("sort") || "newest", featured: sp.get("featured") === "1", best: sp.get("best") === "1",
    offers: sp.get("offers") === "1", status: admin ? sp.get("status") || undefined : undefined, page, pageSize, admin,
  };
}

export async function queryProducts(env: Env, q: ProductQuery) {
  const where = ["p.deleted_at IS NULL"];
  const args: unknown[] = [];
  const now = new Date().toISOString();
  if (!q.admin) { where.push("p.is_active = 1", VISIBLE_SQL); }
  if (q.q) {
    for (const tok of normalizeSearch(q.q).split(" ").filter(Boolean).slice(0, 6)) {
      where.push("p.search_text LIKE ? ESCAPE '\\'");
      args.push(`%${likeEscape(tok)}%`);
    }
  }
  if (q.category) {
    where.push("(p.category_id = ? OR p.category_id IN (SELECT id FROM categories WHERE parent_id = ?))");
    args.push(q.category, q.category);
  }
  if (q.featured) where.push("p.is_featured = 1");
  if (q.best) where.push("p.is_best_seller = 1");
  if (q.offers) { where.push(ON_SALE_SQL); args.push(now, now); }
  if (q.admin && q.status) {
    if (q.status === "active") where.push("p.is_active = 1");
    else if (q.status === "inactive") where.push("p.is_active = 0");
    else if (q.status === "out") where.push("p.stock_qty <= 0");
    else if (q.status === "low") where.push("p.min_stock > 0 AND p.stock_qty > 0 AND p.stock_qty <= p.min_stock");
    else if (q.status === "unavailable") where.push("(p.is_available = 0 OR (p.stock_qty <= 0 AND p.allow_negative_stock = 0))");
  }
  const effPrice = "CASE WHEN p.discount_price IS NOT NULL AND p.discount_price < p.price THEN p.discount_price ELSE p.price END";
  const order =
    q.sort === "price_asc" ? `${effPrice} ASC, p.id DESC` :
    q.sort === "price_desc" ? `${effPrice} DESC, p.id DESC` :
    q.sort === "name" ? "p.name_ar COLLATE NOCASE ASC, p.id DESC" :
    q.sort === "best" ? "p.is_best_seller DESC, p.id DESC" :
    q.sort === "stock" ? "p.stock_qty ASC, p.id DESC" : "p.id DESC";
  const from = `FROM products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN categories pc ON pc.id = c.parent_id WHERE ${where.join(" AND ")}`;

  const total = (await env.DB.prepare(`SELECT COUNT(*) AS n ${from}`).bind(...args).first<{ n: number }>())?.n ?? 0;
  const { results } = await env.DB
    .prepare(`SELECT p.*, c.name_ar AS category_name ${from} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .bind(...args, q.pageSize, (q.page - 1) * q.pageSize).all<ProductRow & { category_name: string | null }>();
  const ids = results.map((r) => r.id);
  const [units, offers, imageRows] = await Promise.all([
    loadUnits(env.DB, ids), loadActiveOffers(env.DB, ids),
    ids.length ? env.DB.prepare(`SELECT product_id, url, image_id FROM product_images WHERE product_id IN (${ids.map(() => "?").join(",")}) ORDER BY sort_order, id`).bind(...ids).all<{ product_id: number; url: string; image_id: string | null }>() : Promise.resolve({ results: [] as { product_id: number; url: string; image_id: string | null }[] }),
  ]);
  const imageMap = new Map<number, { url: string; image_id: string | null }[]>();
  for (const image of imageRows.results) imageMap.set(image.product_id, [...(imageMap.get(image.product_id) ?? []), image]);
  const items = results.map((p) => ({
    ...presentProduct(p, units.get(p.id) ?? [], offers.get(p.id) ?? [], imageMap.get(p.id) ?? [], q.admin),
    category_name: p.category_name,
  }));
  return { items, page: q.page, pageSize: q.pageSize, total, totalPages: Math.max(1, Math.ceil(total / q.pageSize)) };
}

export async function getProductDetail(env: Env, id: number, admin: boolean) {
  const p = await env.DB
    .prepare(
      `SELECT p.*, c.name_ar AS category_name FROM products p
         LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN categories pc ON pc.id = c.parent_id
        WHERE p.id = ? AND p.deleted_at IS NULL ${admin ? "" : "AND p.is_active = 1 AND " + VISIBLE_SQL}`
    )
    .bind(id).first<ProductRow & { category_name: string | null }>();
  if (!p) throw new HttpError(404, "المنتج غير موجود");
  const [units, offers, imgs] = await Promise.all([
    loadUnits(env.DB, [id]), loadActiveOffers(env.DB, [id]),
    env.DB.prepare("SELECT id, url, image_id, sort_order FROM product_images WHERE product_id = ? ORDER BY sort_order, id").bind(id).all<{ id: number; url: string; image_id: string | null }>(),
  ]);
  const out = presentProduct(p, units.get(id) ?? [], offers.get(id) ?? [], imgs.results, admin);
  return { ...out, category_name: p.category_name, ...(admin ? { image_records: imgs.results } : {}) };
}

export async function loadCategories(env: Env, admin: boolean) {
  const { results } = await env.DB
    .prepare(
      `SELECT c.id, c.parent_id, c.name_ar, c.name_en, c.image_url, ${admin ? "c.image_id," : ""} c.sort_order, c.is_active, c.show_on_home,
              (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id AND p.deleted_at IS NULL ${admin ? "" : "AND p.is_active = 1"}) AS product_count
         FROM categories c ${admin ? "" : "WHERE c.is_active = 1 AND (c.parent_id IS NULL OR c.parent_id IN (SELECT id FROM categories WHERE is_active = 1))"}
        ORDER BY c.sort_order, c.id`
    ).all<{ id: number; parent_id: number | null; [k: string]: unknown }>();
  return results.map((c) => ({ ...c, is_active: !!c.is_active, show_on_home: !!c.show_on_home }));
}

export function registerPublic(r: Router) {
  r.get("/api/store", async (c) => {
    const s = await loadSettings(c.env.DB);
    const now = new Date().toISOString();
    const [categories, banners] = await Promise.all([
      loadCategories(c.env, false),
      c.env.DB
        .prepare(
          `SELECT id, title, subtitle, image_url, link_url, cta_text FROM promo_banners
            WHERE is_active = 1 AND (starts_at IS NULL OR starts_at <= ?) AND (ends_at IS NULL OR ends_at > ?)
            ORDER BY sort_order, id`
        ).bind(now, now).all(),
    ]);
    return {
      settings: s, categories, banners: banners.results,
      delivery_areas: deliveryAreas(s),
      payment_methods: paymentMethods(s).filter((m) => m.enabled).map(({ key, label }) => ({ key, label })),
    };
  });

  r.get("/api/products", (c) => queryProducts(c.env, parseProductQuery(c.url, false)));
  r.get("/api/products/:id", (c) => {
    const id = Number(c.params.id);
    if (!Number.isInteger(id)) throw new HttpError(404, "المنتج غير موجود");
    return getProductDetail(c.env, id, false);
  });

  r.get("/api/home", async (c) => {
    const base = { page: 1, admin: false } as const;
    const [featured, best, latest, offerProducts, cats] = await Promise.all([
      queryProducts(c.env, { ...base, pageSize: 8, featured: true, sort: "newest" }),
      queryProducts(c.env, { ...base, pageSize: 8, best: true, sort: "newest" }),
      queryProducts(c.env, { ...base, pageSize: 8, sort: "newest" }),
      queryProducts(c.env, { ...base, pageSize: 8, offers: true, sort: "newest" }),
      loadCategories(c.env, false),
    ]);
    const sections = [];
    for (const cat of cats.filter((x) => x.parent_id === null && x.show_on_home)) {
      const res = await queryProducts(c.env, { ...base, pageSize: 8, category: cat.id, sort: "newest" });
      if (res.items.length) sections.push({ category: cat, products: res.items });
    }
    const now = new Date().toISOString();
    const offers = await c.env.DB
      .prepare(
        `SELECT id, title, description, label, ends_at FROM offers
          WHERE is_active = 1 AND (starts_at IS NULL OR starts_at <= ?) AND (ends_at IS NULL OR ends_at > ?) ORDER BY id DESC LIMIT 6`
      ).bind(now, now).all();
    return {
      featured: featured.items, best_sellers: best.items, latest: latest.items,
      offer_products: offerProducts.items, offers: offers.results, sections,
    };
  });
}
