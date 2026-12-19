import type { Router } from "../lib/http";
import { HttpError, readJson } from "../lib/http";
import { rateLimit } from "../lib/ratelimit";
import { buildQuote, parseCart, type Quote } from "../lib/pricing";
import { loadSettings, deliveryAreas, paymentMethods } from "../lib/settings";
import { normalizePhone, oneOf, optStr, str, whatsappDigits } from "../lib/validate";
import { localDayStartIso } from "../lib/time";
import { imagesConfigured, uploadImage } from "../lib/images";

export const ORDER_STATUSES = ["new", "confirmed", "preparing", "ready", "out_for_delivery", "completed", "cancelled"] as const;
export const STATUS_LABELS: Record<string, string> = {
  new: "جديد", confirmed: "تم التأكيد", preparing: "جاري التجهيز", ready: "جاهز للتسليم",
  out_for_delivery: "خرج للتوصيل", completed: "مكتمل", cancelled: "ملغي",
};
const TERMINAL = ["completed", "cancelled"];

const publicQuote = (q: Quote) => ({
  lines: q.lines, subtotal: q.subtotal, delivery_fee: q.delivery_fee, total: q.total,
  free_delivery: q.free_delivery, min_order_amount: q.min_order_amount, issues: q.issues,
});

function newOrderNo() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  const rnd = [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
  const d = new Date().toISOString().slice(2, 10).replace(/-/g, "");
  return `OW-${d}-${rnd}`;
}

export function registerOrders(r: Router) {
  // ───── public ─────
  // Public payment-proof upload. The file is validated by content and stored in Cloudflare Images.
  r.post("/api/payment-proof/upload", async (c) => {
    await rateLimit(c.env.DB, `payment-proof:${c.ip}`, 6, 3600);
    if (!imagesConfigured(c.env)) throw new HttpError(501, "رفع صور إثبات الدفع غير مفعّل حالياً");
    if (Number(c.req.headers.get("content-length") || 0) > 9 * 1024 * 1024) throw new HttpError(413, "حجم الصورة يجب ألا يزيد عن 8 ميجابايت");
    let form: FormData;
    try { form = await c.req.formData(); } catch { throw new HttpError(400, "ملف الصورة غير صالح"); }
    const file = form.get("file");
    if (!(file instanceof File)) throw new HttpError(400, "اختر صورة إثبات الدفع أولاً");
    const uploaded = await uploadImage(c.env, file, "payment-proof");
    return { ok: true, url: uploaded.url };
  });

  r.post("/api/cart/quote", async (c) => {
    await rateLimit(c.env.DB, `quote:${c.ip}`, 120, 60);
    const b = await readJson(c.req);
    const area = typeof b.area === "string" ? b.area : null;
    return publicQuote(await buildQuote(c.env, parseCart(b.items), area));
  });

  r.post("/api/orders", async (c) => {
    await rateLimit(c.env.DB, `order:${c.ip}`, 20, 3600);
    const b = await readJson(c.req);
    const cu = ((b.customer ?? {}) as Record<string, unknown>);
    const name = str(cu, "name", "اسم العميل", { min: 2, max: 80 });
    const phone = normalizePhone(str(cu, "phone", "رقم الهاتف", { max: 30 }));
    if (!phone) throw new HttpError(400, "رقم الهاتف غير صحيح");
    const phone2raw = optStr(cu, "phone2", "رقم الهاتف الإضافي", 30);
    const phone2 = phone2raw ? normalizePhone(phone2raw) : null;
    if (phone2raw && !phone2) throw new HttpError(400, "رقم الهاتف الإضافي غير صحيح");
    const address = str(cu, "address", "عنوان التوصيل", { min: 5, max: 300 });
    const area = optStr(cu, "area", "المنطقة", 80);
    const details = optStr(cu, "address_details", "تفاصيل العنوان", 300);
    const customerNotes = optStr(cu, "notes", "الملاحظات", 250);

    const settings = await loadSettings(c.env.DB);
    const methods = paymentMethods(settings).filter((m) => m.enabled);
    const pmKey = oneOf(b, "payment_method", "طريقة الدفع", methods.map((m) => m.key) as [string, ...string[]]);
    const pm = methods.find((m) => m.key === pmKey)!;
    const proofUrl = typeof b.payment_proof_url === "string" ? b.payment_proof_url.trim() : "";
    if (pm.key !== "cod" && !/^https:\/\/imagedelivery\.net\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(proofUrl))
      throw new HttpError(400, "ارفع صورة إثبات التحويل قبل تأكيد الطلب");
    const notes = [customerNotes, proofUrl ? `إثبات الدفع: ${proofUrl}` : ""].filter(Boolean).join("\\n").slice(0, 500) || null;
    const areas = deliveryAreas(settings);
    if (areas.length && !areas.some((a) => a.name === area)) throw new HttpError(400, "يرجى اختيار المنطقة من القائمة");

    // Prices, units and totals are ALWAYS recomputed here; anything the browser sends is ignored.
    const quote = await buildQuote(c.env, parseCart(b.items), area);
    if (quote.issues.length) throw new HttpError(409, "تعذر إتمام الطلب، راجع السلة", { issues: quote.issues, quote: publicQuote(quote) });

    const db = c.env.DB;
    const now = new Date().toISOString();
    for (let attempt = 0; attempt < 4; attempt++) {
      const no = newOrderNo();
      const stmts = [
        db.prepare(
          `INSERT INTO customers (name, phone, phone2, address, area, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?6)
           ON CONFLICT(phone) DO UPDATE SET name=?1, phone2=?3, address=?4, area=?5, updated_at=?6`
        ).bind(name, phone, phone2, address, area, now),
        db.prepare(
          `INSERT INTO orders (order_no, customer_id, customer_name, phone, phone2, address, area, address_details, notes,
             payment_method, payment_label, status, subtotal, delivery_fee, total, created_at, updated_at)
           VALUES (?1,(SELECT id FROM customers WHERE phone=?3),?2,?3,?4,?5,?6,?7,?8,?9,?10,'new',?11,?12,?13,?14,?14)`
        ).bind(no, name, phone, phone2, address, area, details, notes, pm.key, pm.label, quote.subtotal, quote.delivery_fee, quote.total, now),
      ];
      for (const l of quote.lines) {
        stmts.push(db.prepare(
          `INSERT INTO order_items (order_id, product_id, product_name, unit_key, unit_label, unit_grams, qty, unit_price, line_total, stock_used)
           VALUES ((SELECT id FROM orders WHERE order_no=?1),?2,?3,?4,?5,?6,?7,?8,?9,?10)`
        ).bind(no, l.product_id, l.name, l.unit_key, l.unit_label, l.unit_grams, l.qty, l.unit_price, l.line_total, l.stock_used));
      }
      const perProduct = new Map<number, number>();
      for (const l of quote.lines) perProduct.set(l.product_id, (perProduct.get(l.product_id) ?? 0) + l.stock_used);
      for (const [pid, used] of perProduct) {
        // products has CHECK (stock_qty >= 0 OR allow_negative_stock = 1): an oversell aborts the whole batch.
        stmts.push(db.prepare("UPDATE products SET stock_qty = ROUND(stock_qty - ?1, 6), updated_at = ?2 WHERE id = ?3").bind(used, now, pid));
        stmts.push(db.prepare(
          `INSERT INTO inventory_movements (product_id, type, qty_change, qty_after, reason, order_id, created_at)
           VALUES (?1,'order',?2,(SELECT stock_qty FROM products WHERE id=?1),?3,(SELECT id FROM orders WHERE order_no=?4),?5)`
        ).bind(pid, -used, `طلب رقم ${no}`, no, now));
      }
      stmts.push(db.prepare(
        "INSERT INTO order_status_history (order_id, status, note, created_at) VALUES ((SELECT id FROM orders WHERE order_no=?1),'new','تم استلام الطلب',?2)"
      ).bind(no, now));
      try {
        await db.batch(stmts);
        return {
          ok: true, order_no: no, total: quote.total, subtotal: quote.subtotal, delivery_fee: quote.delivery_fee,
          whatsapp: settings.whatsapp_number ? whatsappDigits(settings.whatsapp_number) : null,
        };
      } catch (e) {
        const msg = String((e as Error)?.message ?? e);
        if (/orders\.order_no/i.test(msg) && /UNIQUE/i.test(msg)) continue; // order-number collision → retry
        if (/CHECK constraint failed/i.test(msg)) {
          const fresh = await buildQuote(c.env, parseCart(b.items), area);
          throw new HttpError(409, "نفدت الكمية المطلوبة من أحد المنتجات أثناء إتمام الطلب", { issues: fresh.issues, quote: publicQuote(fresh) });
        }
        throw e;
      }
    }
    throw new HttpError(500, "تعذر إنشاء رقم الطلب، حاول مرة أخرى");
  });

  // ───── admin ─────
  r.get("/api/admin/orders", async (c) => {
    const sp = c.url.searchParams;
    const where: string[] = []; const args: unknown[] = [];
    const status = sp.get("status");
    if (status && (ORDER_STATUSES as readonly string[]).includes(status)) { where.push("o.status = ?"); args.push(status); }
    const q = sp.get("q")?.trim();
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (m) => "\\" + m)}%`;
      where.push("(o.order_no LIKE ? ESCAPE '\\' OR o.customer_name LIKE ? ESCAPE '\\' OR o.phone LIKE ? ESCAPE '\\')");
      args.push(like, like, like);
    }
    const from = sp.get("from") && localDayStartIso(sp.get("from")!);
    if (from) { where.push("o.created_at >= ?"); args.push(from); }
    const toDay = sp.get("to") && localDayStartIso(sp.get("to")!);
    if (toDay) { where.push("o.created_at < ?"); args.push(new Date(new Date(toDay).getTime() + 86400000).toISOString()); }
    const page = Math.max(1, parseInt(sp.get("page") || "1", 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(sp.get("pageSize") || "20", 10) || 20));
    const w = where.length ? "WHERE " + where.join(" AND ") : "";
    const total = (await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM orders o ${w}`).bind(...args).first<{ n: number }>())?.n ?? 0;
    const { results } = await c.env.DB
      .prepare(`SELECT o.*, (SELECT COUNT(*) FROM order_items i WHERE i.order_id = o.id) AS items_count FROM orders o ${w} ORDER BY o.id DESC LIMIT ? OFFSET ?`)
      .bind(...args, pageSize, (page - 1) * pageSize).all();
    return { items: results, page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
  }, true);

  r.get("/api/admin/orders/:id", async (c) => {
    const id = Number(c.params.id);
    const order = await c.env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(id).first();
    if (!order) throw new HttpError(404, "الطلب غير موجود");
    const [items, history] = await Promise.all([
      c.env.DB.prepare("SELECT * FROM order_items WHERE order_id = ? ORDER BY id").bind(id).all(),
      c.env.DB.prepare(
        `SELECT h.id, h.status, h.note, h.created_at, u.display_name AS admin_name FROM order_status_history h
           LEFT JOIN admin_users u ON u.id = h.admin_id WHERE h.order_id = ? ORDER BY h.id`
      ).bind(id).all(),
    ]);
    return { order, items: items.results, history: history.results };
  }, true);

  r.put("/api/admin/orders/:id/status", async (c) => {
    const id = Number(c.params.id);
    const b = await readJson(c.req);
    const status = oneOf(b, "status", "الحالة", ORDER_STATUSES);
    const note = optStr(b, "note", "الملاحظة", 300);
    const db = c.env.DB;
    const cur = await db.prepare("SELECT id, status, order_no FROM orders WHERE id = ?").bind(id).first<{ id: number; status: string; order_no: string }>();
    if (!cur) throw new HttpError(404, "الطلب غير موجود");
    if (TERMINAL.includes(cur.status)) throw new HttpError(409, "لا يمكن تغيير حالة طلب مكتمل أو ملغي");
    if (cur.status === status) throw new HttpError(400, "الطلب بالفعل في هذه الحالة");
    const now = new Date().toISOString();
    const adminId = c.admin!.adminId;
    const stmts = [];
    if (status === "cancelled") {
      // Stock is restored exactly once: both statements are guarded by status/stock_restored, and the
      // status flip that disables the guard is the LAST statement of the same atomic batch.
      const guard = "EXISTS (SELECT 1 FROM orders WHERE id = ?1 AND stock_restored = 0 AND status NOT IN ('cancelled','completed'))";
      stmts.push(db.prepare(
        `UPDATE products SET stock_qty = ROUND(stock_qty + (SELECT SUM(oi.stock_used) FROM order_items oi WHERE oi.order_id = ?1 AND oi.product_id = products.id), 6), updated_at = ?2
          WHERE id IN (SELECT product_id FROM order_items WHERE order_id = ?1 AND product_id IS NOT NULL) AND ${guard}`
      ).bind(id, now));
      stmts.push(db.prepare(
        `INSERT INTO inventory_movements (product_id, type, qty_change, qty_after, reason, order_id, admin_id, created_at)
         SELECT oi.product_id, 'order_cancel', SUM(oi.stock_used), (SELECT stock_qty FROM products WHERE id = oi.product_id), ?3, ?1, ?4, ?2
           FROM order_items oi WHERE oi.order_id = ?1 AND oi.product_id IS NOT NULL AND ${guard} GROUP BY oi.product_id`
      ).bind(id, now, `إلغاء الطلب ${cur.order_no}`, adminId));
      stmts.push(db.prepare(
        "UPDATE orders SET status = 'cancelled', stock_restored = 1, updated_at = ?2 WHERE id = ?1 AND status NOT IN ('cancelled','completed')"
      ).bind(id, now));
    } else {
      stmts.push(db.prepare(
        "UPDATE orders SET status = ?2, updated_at = ?3 WHERE id = ?1 AND status NOT IN ('cancelled','completed') AND status != ?2"
      ).bind(id, status, now));
    }
    stmts.push(db.prepare(
      `INSERT INTO order_status_history (order_id, status, note, admin_id, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM orders WHERE id = ?1 AND status = ?2 AND updated_at = ?5)`
    ).bind(id, status, note, adminId, now));
    const res = await db.batch(stmts);
    const changed = res[status === "cancelled" ? 2 : 0].meta.changes ?? 0;
    if (!changed) throw new HttpError(409, "تم تغيير حالة الطلب بواسطة مستخدم آخر، حدّث الصفحة");
    return { ok: true, status };
  }, true);

  // ───── customers ─────
  r.get("/api/admin/customers", async (c) => {
    const sp = c.url.searchParams;
    const q = sp.get("q")?.trim();
    const where = q ? "WHERE (c.name LIKE ?1 ESCAPE '\\' OR c.phone LIKE ?1 ESCAPE '\\')" : "";
    const args = q ? [`%${q.replace(/[\\%_]/g, (m) => "\\" + m)}%`] : [];
    const page = Math.max(1, parseInt(sp.get("page") || "1", 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(sp.get("pageSize") || "20", 10) || 20));
    const total = (await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM customers c ${where}`).bind(...args).first<{ n: number }>())?.n ?? 0;
    const { results } = await c.env.DB.prepare(
      `SELECT c.*, (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.id) AS orders_count,
              (SELECT COALESCE(SUM(total),0) FROM orders o WHERE o.customer_id = c.id AND o.status != 'cancelled') AS total_spent,
              (SELECT MAX(created_at) FROM orders o WHERE o.customer_id = c.id) AS last_order_at
         FROM customers c ${where} ORDER BY c.id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`
    ).bind(...args).all();
    return { items: results, page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
  }, true);

  r.get("/api/admin/customers/:id/orders", async (c) => {
    const { results } = await c.env.DB.prepare(
      "SELECT id, order_no, status, total, created_at FROM orders WHERE customer_id = ? ORDER BY id DESC LIMIT 100"
    ).bind(Number(c.params.id)).all();
    return { items: results };
  }, true);
}
