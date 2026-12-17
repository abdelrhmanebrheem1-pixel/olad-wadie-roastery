import type { Router } from "../lib/http";
import { localDateString, localDayStartIso, sqlOffset, tzOffsetMinutes } from "../lib/time";

export function registerStats(r: Router) {
  r.get("/api/admin/stats", async (c) => {
    const db = c.env.DB;
    const off = tzOffsetMinutes();
    const mod = sqlOffset(off);
    const today = localDateString();
    const todayStart = localDayStartIso(today, off)!;
    const since30 = new Date(new Date(todayStart).getTime() - 29 * 86400000).toISOString();
    const since12m = new Date(new Date(todayStart).getTime() - 366 * 86400000).toISOString();

    const [totals, todayRow, customers, prods, daily, monthly, top, latest, cats] = await Promise.all([
      db.prepare(
        `SELECT COUNT(*) AS total_orders,
                COALESCE(SUM(status = 'new'), 0) AS new_orders,
                COALESCE(SUM(status = 'completed'), 0) AS completed_orders,
                COALESCE(SUM(status = 'cancelled'), 0) AS cancelled_orders,
                COALESCE(SUM(CASE WHEN status != 'cancelled' THEN total END), 0) AS total_sales
           FROM orders`
      ).first<Record<string, number>>(),
      db.prepare("SELECT COUNT(*) AS orders_today, COALESCE(SUM(CASE WHEN status != 'cancelled' THEN total END),0) AS sales_today FROM orders WHERE created_at >= ?").bind(todayStart).first<Record<string, number>>(),
      db.prepare("SELECT COUNT(*) AS n FROM customers").first<{ n: number }>(),
      db.prepare(
        `SELECT COUNT(*) AS products_count,
                COALESCE(SUM(stock_qty <= 0 AND allow_negative_stock = 0), 0) AS out_of_stock,
                COALESCE(SUM(min_stock > 0 AND stock_qty > 0 AND stock_qty <= min_stock), 0) AS low_stock
           FROM products WHERE deleted_at IS NULL`
      ).first<Record<string, number>>(),
      db.prepare(
        `SELECT date(created_at, ?1) AS d, COUNT(*) AS orders, COALESCE(SUM(CASE WHEN status != 'cancelled' THEN total END),0) AS sales
           FROM orders WHERE created_at >= ?2 GROUP BY d`
      ).bind(mod, since30).all<{ d: string; orders: number; sales: number }>(),
      db.prepare(
        `SELECT strftime('%Y-%m', created_at, ?1) AS m, COUNT(*) AS orders, COALESCE(SUM(CASE WHEN status != 'cancelled' THEN total END),0) AS sales
           FROM orders WHERE created_at >= ?2 GROUP BY m ORDER BY m DESC LIMIT 12`
      ).bind(mod, since12m).all(),
      db.prepare(
        `SELECT oi.product_name AS name, COUNT(DISTINCT oi.order_id) AS orders, COALESCE(SUM(oi.line_total),0) AS revenue
           FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.status != 'cancelled'
          GROUP BY COALESCE(oi.product_id, oi.product_name) ORDER BY orders DESC, revenue DESC LIMIT 8`
      ).all(),
      db.prepare("SELECT id, order_no, customer_name, total, status, created_at FROM orders ORDER BY id DESC LIMIT 8").all(),
      db.prepare(
        `SELECT COALESCE(pc.name_ar, c.name_ar) AS name, COUNT(DISTINCT oi.order_id) AS orders, COALESCE(SUM(oi.line_total),0) AS revenue
           FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN products p ON p.id = oi.product_id
           JOIN categories c ON c.id = p.category_id LEFT JOIN categories pc ON pc.id = c.parent_id
          WHERE o.status != 'cancelled' GROUP BY COALESCE(pc.id, c.id) ORDER BY revenue DESC LIMIT 6`
      ).all(),
    ]);

    const map = new Map(daily.results.map((r) => [r.d, r]));
    const series = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date(new Date(todayStart).getTime() + off * 60000 - i * 86400000).toISOString().slice(0, 10);
      const row = map.get(d);
      series.push({ date: d, orders: row?.orders ?? 0, sales: row?.sales ?? 0 });
    }
    return {
      ...totals, ...todayRow, customers_count: customers?.n ?? 0, ...prods,
      last_30_days: series, monthly: monthly.results, top_products: top.results, latest_orders: latest.results, top_categories: cats.results,
    };
  }, true);
}
