import type { Router } from "../lib/http";
import { HttpError, readJson } from "../lib/http";
import { SETTING_KEYS, loadSettings } from "../lib/settings";
import { normalizePhone } from "../lib/validate";
import { imagesConfigured, uploadImage, deleteImage } from "../lib/images";
import { rateLimit } from "../lib/ratelimit";

function cleanValue(key: string, kind: string, v: unknown): string {
  if (kind === "json") {
    const arr = typeof v === "string" ? JSON.parse(v) : v;
    if (!Array.isArray(arr) || arr.length > 100) throw new HttpError(400, "قيمة غير صالحة");
    if (key === "delivery_areas") {
      const out = arr.map((a: { name?: unknown; fee?: unknown }) => {
        const name = typeof a.name === "string" ? a.name.trim() : "";
        const fee = Number(a.fee);
        if (!name || name.length > 80 || !Number.isFinite(fee) || fee < 0 || fee > 100000) throw new HttpError(400, "بيانات مناطق التوصيل غير صحيحة");
        return { name, fee };
      });
      if (new Set(out.map((o) => o.name)).size !== out.length) throw new HttpError(400, "اسم المنطقة مكرر");
      return JSON.stringify(out);
    }
    const out = arr.map((m: { key?: unknown; label?: unknown; enabled?: unknown }) => {
      const k = typeof m.key === "string" ? m.key.trim() : "";
      const label = typeof m.label === "string" ? m.label.trim() : "";
      if (!/^[a-z0-9_]{2,30}$/.test(k) || !label || label.length > 60) throw new HttpError(400, "بيانات طرق الدفع غير صحيحة");
      return { key: k, label, enabled: m.enabled === true };
    });
    if (!out.some((m) => m.enabled)) throw new HttpError(400, "فعّل طريقة دفع واحدة على الأقل");
    return JSON.stringify(out);
  }
  const s = v === null || v === undefined ? "" : String(v).trim();
  if (s.length > 3000) throw new HttpError(400, "القيمة طويلة جداً");
  if (kind === "money") {
    const n = Number(s === "" ? 0 : s);
    if (!Number.isFinite(n) || n < 0 || n > 1e7) throw new HttpError(400, "قيمة مالية غير صحيحة");
    return String(n);
  }
  if (kind === "phone") {
    if (!s) return "";
    const p = normalizePhone(s);
    if (!p) throw new HttpError(400, "رقم الهاتف غير صحيح");
    return p;
  }
  if (kind === "url" || kind === "image") {
    if (!s) return "";
    try { if (new URL(s).protocol !== "https:") throw new Error(); } catch { throw new HttpError(400, "الرابط يجب أن يبدأ بـ https://"); }
    return s;
  }
  if (key === "hero_cta_link" && s && !(s.startsWith("/") && !s.startsWith("//")) && !/^https:\/\//.test(s)) throw new HttpError(400, "رابط الزر غير صالح");
  return s;
}

export function registerSettings(r: Router) {
  r.get("/api/admin/settings", async (c) => ({ settings: await loadSettings(c.env.DB), images_configured: imagesConfigured(c.env) }), true);

  r.put("/api/admin/settings", async (c) => {
    const b = await readJson(c.req);
    const input = (b.settings ?? {}) as Record<string, unknown>;
    const keys = Object.keys(input);
    if (!keys.length) throw new HttpError(400, "لا توجد تغييرات");
    const unknown = keys.filter((k) => !(k in SETTING_KEYS));
    if (unknown.length) throw new HttpError(400, `إعدادات غير معروفة: ${unknown.join(", ")}`);
    const before = await loadSettings(c.env.DB);
    const clean: Record<string, string> = {};
    for (const k of keys) clean[k] = cleanValue(k, SETTING_KEYS[k], input[k]);
    const now = new Date().toISOString();
    await c.env.DB.batch(keys.map((k) =>
      c.env.DB.prepare("INSERT INTO store_settings (key,value,updated_at) VALUES (?1,?2,?3) ON CONFLICT(key) DO UPDATE SET value=?2, updated_at=?3").bind(k, clean[k], now)
    ));
    // Replaced hero/logo images uploaded through Cloudflare Images are deleted (best effort).
    for (const k of ["logo_url", "hero_image_url", "hero_mobile_image_url"])
      if (k in clean && before[k] && before[k] !== clean[k]) {
        const id = imageIdFromUrl(before[k], c.env.CF_IMAGES_VARIANT);
        if (id) c.exec.waitUntil(deleteImage(c.env, id));
      }
    return { ok: true };
  }, true);

  r.get("/api/admin/upload/status", (c) => ({ configured: imagesConfigured(c.env) }), true);

  r.post("/api/admin/upload", async (c) => {
    await rateLimit(c.env.DB, `upload:${c.admin!.adminId}`, 80, 600);
    if (Number(c.req.headers.get("content-length") || 0) > 9 * 1024 * 1024) throw new HttpError(413, "حجم الصورة يجب ألا يزيد عن 8 ميجابايت");
    let form: FormData;
    try { form = await c.req.formData(); } catch { throw new HttpError(400, "طلب الرفع غير صالح"); }
    const file = form.get("file");
    if (!(file instanceof File)) throw new HttpError(400, "لم يتم اختيار ملف");
    const kind = String(form.get("kind") || "misc").slice(0, 30);
    const res = await uploadImage(c.env, file, kind);
    return { ok: true, url: res.url, image_id: res.imageId };
  }, true);
}

/** Cloudflare Images delivery URLs look like https://imagedelivery.net/<hash>/<imageId>/<variant>. */
function imageIdFromUrl(url: string, variant = "public"): string | null {
  const m = /^https:\/\/imagedelivery\.net\/[^/]+\/([^/]+)\/([^/]+)$/.exec(url);
  return m && m[2] === (variant || "public") ? m[1] : null;
}
