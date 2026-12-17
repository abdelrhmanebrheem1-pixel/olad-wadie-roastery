import type { Router } from "../lib/http";
import { HttpError, readJson } from "../lib/http";
import { num, oneOf, optStr, round6 } from "../lib/validate";

export function registerInventory(r: Router) {
  r.get("/api/admin/inventory", async (c) => {
    const sp = c.url.searchParams;
    const where = ["p.deleted_at IS NULL"]; const args: unknown[] = [];
    const q = sp.get("q")?.trim();
    if (q) { where.push("(p.name_ar LIKE ? ESCAPE '\\' OR p.name_en LIKE ? ESCAPE '\\')"); const l = `%${q.replace(/[\\%_]/g, (m) => "\\" + m)}%`; args.push(l, l); }
    const cat = parseInt(sp.get("category") || "", 10);
    if (Number.isInteger(cat)) { where.push("(p.category_id = ? OR p.category_id IN (SELECT id FROM categories WHERE parent_id = ?))"); args.push(cat, cat); }
    const st = sp.get("status");
    if (st === "out") where.push("p.stock_qty <= 0");
    else if (st === "low") where.push("p.min_stock > 0 AND p.stock_qty > 0 AND p.stock_qty <= p.min_stock");
    else if (st === "ok") where.push("p.stock_qty > 0 AND (p.min_stock = 0 OR p.stock_qty > p.min_stock)");
    const page = Math.max(1, parseInt(sp.get("page") || "1", 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(sp.get("pageSize") || "25", 10) || 25));
    const w = where.join(" AND ");
    const total = (await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM products p WHERE ${w}`).bind(...args).first<{ n: number }>())?.n ?? 0;
    const { results } = await c.env.DB.prepare(
      `SELECT p.id, p.name_ar, p.sale_mode, p.stock_qty, p.min_stock, p.allow_negative_stock, p.is_active, p.main_image_url, c.name_ar AS category_name
         FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE ${w}
        ORDER BY (p.stock_qty <= 0) DESC, (p.min_stock > 0 AND p.stock_qty <= p.min_stock) DESC, p.name_ar LIMIT ? OFFSET ?`
    ).bind(...args, pageSize, (page - 1) * pageSize).all();
    return { items: results, page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
  }, true);

  r.get("/api/admin/inventory/movements", async (c) => {
    const sp = c.url.searchParams;
    const where: string[] = []; const args: unknown[] = [];
    const pid = parseInt(sp.get("product") || "", 10);
    if (Number.isInteger(pid)) { where.push("m.product_id = ?"); args.push(pid); }
    const type = sp.get("type");
    if (type) { where.push("m.type = ?"); args.push(type); }
    const page = Math.max(1, parseInt(sp.get("page") || "1", 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(sp.get("pageSize") || "25", 10) || 25));
    const w = where.length ? "WHERE " + where.join(" AND ") : "";
    const total = (await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM inventory_movements m ${w}`).bind(...args).first<{ n: number }>())?.n ?? 0;
    const { results } = await c.env.DB.prepare(
      `SELECT m.*, p.name_ar AS product_name, p.sale_mode, u.display_name AS admin_name, o.order_no
         FROM inventory_movements m JOIN products p ON p.id = m.product_id
         LEFT JOIN admin_users u ON u.id = m.admin_id LEFT JOIN orders o ON o.id = m.order_id
        ${w} ORDER BY m.id DESC LIMIT ? OFFSET ?`
    ).bind(...args, pageSize, (page - 1) * pageSize).all();
    return { items: results, page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
  }, true);

  // type: add | reduce | set. Every adjustment writes a movement row in the same atomic batch.
  r.post("/api/admin/inventory/:id/adjust", async (c) => {
    const id = Number(c.params.id);
    const b = await readJson(c.req);
    const type = oneOf(b, "type", "نوع التعديل", ["add", "reduce", "set"] as const);
    const qty = round6(num(b, "qty", "الكمية", { min: type === "set" ? 0 : 0.000001, max: 1e7 })!);
    const reason = optStr(b, "reason", "السبب", 300);
    const db = c.env.DB;
    const p = await db.prepare("SELECT id, stock_qty, allow_negative_stock FROM products WHERE id = ? AND deleted_at IS NULL").bind(id).first<{ id: number; stock_qty: number; allow_negative_stock: number }>();
    if (!p) throw new HttpError(404, "المنتج غير موجود");
    const delta = type === "add" ? qty : type === "reduce" ? -qty : null;
    if (delta !== null && delta < 0 && !p.allow_negative_stock && p.stock_qty + delta < -1e-9)
      throw new HttpError(409, "لا يمكن أن يصبح المخزون سالباً");
    const now = new Date().toISOString();
    try {
      // Relative update (not "set to a value I read earlier") so concurrent order deductions are never overwritten.
      const upd = delta !== null
        ? db.prepare("UPDATE products SET stock_qty = ROUND(stock_qty + ?1, 6), updated_at = ?2 WHERE id = ?3").bind(delta, now, id)
        : db.prepare("UPDATE products SET stock_qty = ?1, updated_at = ?2 WHERE id = ?3").bind(qty, now, id);
      await db.batch([
        upd,
        db.prepare(
          `INSERT INTO inventory_movements (product_id,type,qty_change,qty_after,reason,admin_id,created_at)
           VALUES (?1,?2,?3 ,(SELECT stock_qty FROM products WHERE id=?1),?4,?5,?6)`
        ).bind(id, type, delta !== null ? delta : round6(qty - p.stock_qty), reason, c.admin!.adminId, now),
      ]);
    } catch (e) {
      if (/CHECK constraint failed/i.test(String((e as Error).message))) throw new HttpError(409, "لا يمكن أن يصبح المخزون سالباً");
      throw e;
    }
    const after = await db.prepare("SELECT stock_qty FROM products WHERE id = ?").bind(id).first<{ stock_qty: number }>();
    return { ok: true, stock_qty: after?.stock_qty };
  }, true);

  r.put("/api/admin/inventory/:id/settings", async (c) => {
    const b = await readJson(c.req);
    const min = num(b, "min_stock", "حد التنبيه", { min: 0, max: 1e7 })!;
    const res = await c.env.DB.prepare("UPDATE products SET min_stock = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL")
      .bind(min, new Date().toISOString(), Number(c.params.id)).run();
    if (!res.meta.changes) throw new HttpError(404, "المنتج غير موجود");
    return { ok: true };
  }, true);
}
