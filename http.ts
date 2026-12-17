import type { Ctx } from "./types";

export class HttpError extends Error {
  constructor(public status: number, message: string, public details?: unknown) {
    super(message);
  }
}

export type Handler = (c: Ctx) => Promise<unknown> | unknown;
interface Route { method: string; parts: string[]; handler: Handler; admin: boolean }

export class Router {
  private routes: Route[] = [];
  add(method: string, path: string, handler: Handler, admin = false) {
    this.routes.push({ method, parts: path.split("/").filter(Boolean), handler, admin });
  }
  get(p: string, h: Handler, admin = false) { this.add("GET", p, h, admin); }
  post(p: string, h: Handler, admin = false) { this.add("POST", p, h, admin); }
  put(p: string, h: Handler, admin = false) { this.add("PUT", p, h, admin); }
  patch(p: string, h: Handler, admin = false) { this.add("PATCH", p, h, admin); }
  delete(p: string, h: Handler, admin = false) { this.add("DELETE", p, h, admin); }

  match(method: string, pathname: string) {
    const segs = pathname.split("/").filter(Boolean);
    let pathMatched = false;
    for (const r of this.routes) {
      if (r.parts.length !== segs.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        const p = r.parts[i];
        if (p.startsWith(":")) {
          try { params[p.slice(1)] = decodeURIComponent(segs[i]); } catch { ok = false; break; }
        } else if (p !== segs[i]) { ok = false; break; }
      }
      if (!ok) continue;
      pathMatched = true;
      if (r.method === method) return { route: r, params };
    }
    return pathMatched ? "method" as const : null;
  }
}

export const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

export async function readJson<T = Record<string, unknown>>(req: Request, maxBytes = 1_000_000): Promise<T> {
  const len = Number(req.headers.get("content-length") || 0);
  if (len > maxBytes) throw new HttpError(413, "حجم الطلب كبير جداً");
  const text = await req.text();
  if (text.length > maxBytes) throw new HttpError(413, "حجم الطلب كبير جداً");
  try {
    const v = JSON.parse(text || "{}");
    if (v === null || typeof v !== "object") throw new Error();
    return v as T;
  } catch {
    throw new HttpError(400, "بيانات الطلب غير صالحة");
  }
}

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionCookieName(url: URL) {
  return url.protocol === "https:" ? "__Host-ow_session" : "ow_session";
}

export function sessionCookie(url: URL, value: string, maxAgeSec: number) {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${sessionCookieName(url)}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure}`;
}
