import type { Router } from "../lib/http";
import { HttpError, json, readJson, sessionCookie, sessionCookieName } from "../lib/http";
import { hashPassword, randomToken, safeEqualStrings, sha256Hex, verifyPassword } from "../lib/crypto";
import { clearRateLimit, rateLimit } from "../lib/ratelimit";
import { str } from "../lib/validate";
import type { Ctx } from "../lib/types";

const SESSION_SECONDS = 7 * 24 * 3600;

function checkPasswordStrength(pw: string) {
  if (pw.length < 10) throw new HttpError(400, "كلمة المرور يجب ألا تقل عن 10 أحرف");
  if (!/[A-Za-z\u0600-\u06FF]/.test(pw) || !/\d/.test(pw)) throw new HttpError(400, "كلمة المرور يجب أن تحتوي على حروف وأرقام");
  if (pw.length > 200) throw new HttpError(400, "كلمة المرور طويلة جداً");
}

async function createSession(c: Ctx, adminId: number) {
  const token = randomToken(32);
  const expires = new Date(Date.now() + SESSION_SECONDS * 1000).toISOString();
  await c.env.DB.prepare("DELETE FROM admin_sessions WHERE expires_at <= ?").bind(new Date().toISOString()).run();
  await c.env.DB
    .prepare("INSERT INTO admin_sessions (token_hash, admin_id, expires_at, ip, user_agent) VALUES (?,?,?,?,?)")
    .bind(await sha256Hex(token), adminId, expires, c.ip, (c.req.headers.get("user-agent") || "").slice(0, 200)).run();
  return token;
}

export function registerAuth(r: Router) {
  r.get("/api/admin/auth/status", async (c) => {
    const row = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM admin_users").first<{ n: number }>();
    return {
      setup_required: (row?.n ?? 0) === 0,
      setup_available: Boolean(c.env.SETUP_TOKEN),
      authenticated: !!c.admin,
      user: c.admin ? { username: c.admin.username, display_name: c.admin.displayName } : null,
    };
  });

  // First-run only: creates the first admin. Requires the SETUP_TOKEN secret and an empty admin table.
  r.post("/api/admin/auth/setup", async (c) => {
    await rateLimit(c.env.DB, `setup:${c.ip}`, 5, 3600);
    if (!c.env.SETUP_TOKEN) throw new HttpError(503, "لم يتم ضبط SETUP_TOKEN على الخادم (راجع README)");
    const b = await readJson(c.req);
    const token = str(b, "setup_token", "رمز الإعداد", { max: 300 });
    if (!safeEqualStrings(token, c.env.SETUP_TOKEN)) throw new HttpError(403, "رمز الإعداد غير صحيح");
    const username = str(b, "username", "اسم المستخدم", { min: 3, max: 40 });
    if (!/^[A-Za-z0-9_.-]+$/.test(username)) throw new HttpError(400, "اسم المستخدم: حروف إنجليزية وأرقام فقط");
    const display = str(b, "display_name", "الاسم", { required: false, max: 60 }) || username;
    const password = str(b, "password", "كلمة المرور", { max: 200 });
    checkPasswordStrength(password);
    const hash = await hashPassword(password);
    const res = await c.env.DB
      .prepare("INSERT INTO admin_users (username, display_name, password_hash) SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM admin_users)")
      .bind(username, display, hash).run();
    if (!res.meta.changes) throw new HttpError(409, "تم إنشاء حساب المدير مسبقاً");
    return { ok: true };
  });

  r.post("/api/admin/auth/login", async (c) => {
    const b = await readJson(c.req);
    const username = str(b, "username", "اسم المستخدم", { max: 80 });
    const password = str(b, "password", "كلمة المرور", { max: 200 });
    await rateLimit(c.env.DB, `login-ip:${c.ip}`, 15, 900);
    const userKey = `login-user:${username.toLowerCase()}`;
    await rateLimit(c.env.DB, userKey, 8, 900);
    const user = await c.env.DB
      .prepare("SELECT id, username, display_name, password_hash FROM admin_users WHERE username = ?")
      .bind(username).first<{ id: number; username: string; display_name: string; password_hash: string }>();
    // Always run a hash verification so response time doesn't reveal whether the user exists.
    const ok = await verifyPassword(password, user?.password_hash ?? "pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
    if (!user || !ok) throw new HttpError(401, "اسم المستخدم أو كلمة المرور غير صحيحة");
    await clearRateLimit(c.env.DB, userKey);
    const token = await createSession(c, user.id);
    await c.env.DB.prepare("UPDATE admin_users SET last_login_at = ? WHERE id = ?").bind(new Date().toISOString(), user.id).run();
    return json({ ok: true, user: { username: user.username, display_name: user.display_name } }, 200, {
      "set-cookie": sessionCookie(c.url, token, SESSION_SECONDS),
    });
  });

  r.post("/api/admin/auth/logout", async (c) => {
    if (c.admin) await c.env.DB.prepare("DELETE FROM admin_sessions WHERE id = ?").bind(c.admin.sessionId).run();
    return json({ ok: true }, 200, { "set-cookie": `${sessionCookieName(c.url)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` });
  });

  r.post("/api/admin/auth/password", async (c) => {
    const b = await readJson(c.req);
    const current = str(b, "current_password", "كلمة المرور الحالية", { max: 200 });
    const next = str(b, "new_password", "كلمة المرور الجديدة", { max: 200 });
    checkPasswordStrength(next);
    const u = await c.env.DB.prepare("SELECT password_hash FROM admin_users WHERE id = ?").bind(c.admin!.adminId).first<{ password_hash: string }>();
    if (!u || !(await verifyPassword(current, u.password_hash))) throw new HttpError(403, "كلمة المرور الحالية غير صحيحة");
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE admin_users SET password_hash = ? WHERE id = ?").bind(await hashPassword(next), c.admin!.adminId),
      // Sign out every other session after a password change.
      c.env.DB.prepare("DELETE FROM admin_sessions WHERE admin_id = ? AND id != ?").bind(c.admin!.adminId, c.admin!.sessionId),
    ]);
    return { ok: true };
  }, true);
}
