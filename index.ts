import { HttpError, Router, json, parseCookies, sessionCookieName } from "./lib/http";
import type { AdminCtx, Ctx, Env, ExecutionContext } from "./lib/types";
import { sha256Hex } from "./lib/crypto";
import { registerAuth } from "./routes/auth";
import { registerPublic } from "./routes/public";
import { registerOrders } from "./routes/orders";
import { registerCatalog } from "./routes/catalog";
import { registerInventory } from "./routes/inventory";
import { registerMarketing } from "./routes/marketing";
import { registerSettings } from "./routes/settings";
import { registerStats } from "./routes/stats";

const router = new Router();
registerAuth(router);
registerPublic(router);
registerOrders(router);
registerCatalog(router);
registerInventory(router);
registerMarketing(router);
registerSettings(router);
registerStats(router);

// The only /api/admin/* endpoints reachable without a session. Everything else under /api/admin/ is always protected,
// even if a route was registered without the admin flag.
const OPEN_ADMIN_PATHS = new Set(["/api/admin/auth/status", "/api/admin/auth/setup", "/api/admin/auth/login", "/api/admin/auth/logout"]);

function secure(res: Response, url: URL): Response {
  const h = new Headers(res.headers);
  h.set("x-content-type-options", "nosniff");
  h.set("x-frame-options", "DENY");
  h.set("referrer-policy", "same-origin");
  h.set("cross-origin-opener-policy", "same-origin");
  h.set("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()");
  h.set("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
  if (url.protocol === "https:") h.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  return new Response(res.body, { status: res.status, headers: h });
}

async function loadSession(env: Env, req: Request, url: URL): Promise<AdminCtx | null> {
  const token = parseCookies(req.headers.get("cookie"))[sessionCookieName(url)];
  if (!token || token.length > 200) return null;
  const row = await env.DB.prepare(
    `SELECT s.id AS sid, u.id AS aid, u.username, u.display_name FROM admin_sessions s
       JOIN admin_users u ON u.id = s.admin_id WHERE s.token_hash = ? AND s.expires_at > ?`
  ).bind(await sha256Hex(token), new Date().toISOString()).first<{ sid: number; aid: number; username: string; display_name: string }>();
  return row ? { sessionId: row.sid, adminId: row.aid, username: row.username, displayName: row.display_name } : null;
}

export default {
  async fetch(req: Request, env: Env, exec: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    try {
      const method = req.method.toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        // CSRF defence in depth (cookies are also SameSite=Strict): same-origin only + a custom header.
        const origin = req.headers.get("origin");
        if (origin && new URL(origin).host !== url.host) throw new HttpError(403, "طلب غير مسموح من مصدر خارجي");
        if (url.pathname.startsWith("/api/admin/") && req.headers.get("x-requested-with") !== "fetch")
          throw new HttpError(403, "طلب غير صالح");
      }
      const ip = req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";
      const c: Ctx = { req, env, exec, url, params: {}, ip, admin: null };
      if (req.headers.get("cookie")) c.admin = await loadSession(env, req, url);
      // Authentication is decided from the PATH first, so anonymous callers get 401 (never 404/405) for anything under /api/admin/.
      const protectedPath = url.pathname.startsWith("/api/admin/") && !OPEN_ADMIN_PATHS.has(url.pathname);
      if (protectedPath && !c.admin) throw new HttpError(401, "يجب تسجيل الدخول");
      const m = router.match(method === "HEAD" ? "GET" : method, url.pathname);
      if (m === null) throw new HttpError(404, "المسار غير موجود");
      if (m === "method") throw new HttpError(405, "الطريقة غير مسموحة");
      c.params = m.params;
      if (m.route.admin && !c.admin) throw new HttpError(401, "يجب تسجيل الدخول");
      const out = await m.route.handler(c);
      return secure(out instanceof Response ? out : json(out ?? { ok: true }), url);
    } catch (e) {
      if (e instanceof HttpError) {
        return secure(json({ error: e.message, ...(e.details ? { details: e.details } : {}) }, e.status), url);
      }
      console.error("Unhandled error", e);
      return secure(json({ error: "حدث خطأ غير متوقع، حاول مرة أخرى" }, 500), url);
    }
  },
};
