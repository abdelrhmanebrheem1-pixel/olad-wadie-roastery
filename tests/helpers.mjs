import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createD1 } from "./d1-shim.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BASE = "http://shop.test";

export async function makeApp(envOverrides = {}) {
  const mod = await import(pathToFileURL(path.join(root, ".test-build/worker.mjs")).href + "?t=" + Math.random());
  const DB = createD1({ migrationsDir: path.join(root, "migrations") });
  const env = { DB, ASSETS: { fetch: async () => new Response("asset") }, SETUP_TOKEN: "test-setup-token-123", ...envOverrides };
  const exec = { waitUntil: (p) => { pending.push(p); } };
  const pending = [];
  let cookie = "";
  async function call(method, p, { body, admin = true, headers = {}, raw, useCookie = true, ip } = {}) {
    const h = { ...headers };
    if (admin) h["x-requested-with"] = "fetch";
    if (ip) h["cf-connecting-ip"] = ip;
    if (useCookie && cookie) h.cookie = cookie;
    let reqBody;
    if (raw) reqBody = raw;
    else if (body !== undefined) { h["content-type"] = "application/json"; reqBody = JSON.stringify(body); }
    const res = await mod.default.fetch(new Request(BASE + p, { method, headers: h, body: reqBody }), env, exec);
    const sc = res.headers.get("set-cookie");
    if (sc && useCookie) { const kv = sc.split(";")[0]; cookie = kv.endsWith("=") ? "" : kv; }
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    await Promise.allSettled(pending.splice(0));
    return { status: res.status, json, headers: res.headers, text };
  }
  return { call, env, DB, setCookie: (c) => (cookie = c), getCookie: () => cookie };
}

export async function loginAdmin(app, username = "owner", password = "Roastery2026Pass") {
  const s = await app.call("POST", "/api/admin/auth/setup", { body: { setup_token: app.env.SETUP_TOKEN, username, password, display_name: "المدير" } });
  if (s.status !== 200) throw new Error("setup failed " + s.text);
  const l = await app.call("POST", "/api/admin/auth/login", { body: { username, password } });
  if (l.status !== 200) throw new Error("login failed " + l.text);
}

export async function mkProduct(app, over = {}) {
  const body = {
    name_ar: "منتج", sale_mode: "weight", price: 400, stock_qty: 50, category_id: 101, is_active: true,
    units: [{ unit_key: "kg" }, { unit_key: "quarter_kg" }, { unit_key: "g250" }],
    ...over,
  };
  const r = await app.call("POST", "/api/admin/products", { body });
  if (r.status !== 200) throw new Error("mkProduct failed " + r.text);
  return r.json.id;
}

export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137]);
