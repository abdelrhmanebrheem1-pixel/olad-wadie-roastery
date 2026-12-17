import { HttpError } from "./http";

type Obj = Record<string, unknown>;
const fail = (msg: string): never => { throw new HttpError(400, msg); };

export function str(o: Obj, key: string, label: string, opts: { min?: number; max?: number; required?: boolean } = {}): string {
  const { min = 0, max = 2000, required = true } = opts;
  const v = o[key];
  if (v === undefined || v === null || v === "") {
    if (required) fail(`${label} مطلوب`);
    return "";
  }
  if (typeof v !== "string") fail(`${label} غير صالح`);
  const s = (v as string).trim();
  if (required && s.length === 0) fail(`${label} مطلوب`);
  if (s.length < min) fail(`${label} قصير جداً (الحد الأدنى ${min} حروف)`);
  if (s.length > max) fail(`${label} طويل جداً (الحد الأقصى ${max} حرف)`);
  return s;
}

export function optStr(o: Obj, key: string, label: string, max = 2000): string | null {
  const s = str(o, key, label, { required: false, max });
  return s === "" ? null : s;
}

export function num(o: Obj, key: string, label: string, opts: { min?: number; max?: number; required?: boolean } = {}): number | null {
  const { min = 0, max = 1e9, required = true } = opts;
  const v = o[key];
  if (v === undefined || v === null || v === "") {
    if (required) fail(`${label} مطلوب`);
    return null;
  }
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) fail(`${label} يجب أن يكون رقماً`);
  if (n < min) fail(`${label} يجب ألا يقل عن ${min}`);
  if (n > max) fail(`${label} يجب ألا يزيد عن ${max}`);
  return n;
}

export function int(o: Obj, key: string, label: string, opts: { min?: number; max?: number; required?: boolean } = {}): number | null {
  const n = num(o, key, label, opts);
  if (n !== null && !Number.isInteger(n)) fail(`${label} يجب أن يكون رقماً صحيحاً`);
  return n;
}

export function bool(o: Obj, key: string, def = false): number {
  const v = o[key];
  if (v === undefined || v === null) return def ? 1 : 0;
  return v === true || v === 1 || v === "1" || v === "true" ? 1 : 0;
}

export function oneOf<T extends string>(o: Obj, key: string, label: string, allowed: readonly T[], def?: T): T {
  const v = o[key];
  if ((v === undefined || v === null || v === "") && def !== undefined) return def;
  if (typeof v !== "string" || !allowed.includes(v as T)) fail(`${label} غير صالح`);
  return v as T;
}

export function dateOrNull(o: Obj, key: string, label: string): string | null {
  const v = o[key];
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") fail(`${label} غير صالح`);
  const d = new Date(v as string);
  if (Number.isNaN(d.getTime())) fail(`${label} غير صالح`);
  return d.toISOString();
}

export function httpsUrlOrNull(o: Obj, key: string, label: string, allowRelative = false): string | null {
  const v = optStr(o, key, label, 2000);
  if (v === null) return null;
  if (allowRelative && v.startsWith("/") && !v.startsWith("//")) return v;
  try {
    const u = new URL(v);
    if (u.protocol !== "https:") fail(`${label} يجب أن يبدأ بـ https://`);
    return u.toString();
  } catch {
    return fail(`${label} غير صالح`);
  }
}

/** Normalizes Arabic text so search ignores hamza/ya/ta-marbuta variants and diacritics. */
export function normalizeSearch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .replace(/\s+/g, " ")
    .trim();
}

/** Normalizes Egyptian (and generic) phone numbers; returns null when invalid. */
export function normalizePhone(raw: string): string | null {
  let d = raw.replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x660)).replace(/[\s\-().]/g, "");
  if (d.startsWith("+")) d = d.slice(1);
  if (d.startsWith("0020")) d = d.slice(2);
  if (/^20(1[0125]\d{8})$/.test(d)) return "0" + d.slice(2);
  if (/^01[0125]\d{8}$/.test(d)) return d;
  if (/^\d{8,15}$/.test(d)) return d; // other numbers (landline / international)
  return null;
}

/** wa.me needs the number in international format without + or leading zeros. */
export function whatsappDigits(phone: string): string {
  const d = phone.replace(/\D/g, "");
  if (/^01[0125]\d{8}$/.test(d)) return "20" + d.slice(1);
  return d.replace(/^00/, "");
}

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
export const round6 = (n: number) => Math.round((n + Number.EPSILON) * 1e6) / 1e6;
export const nowIso = () => new Date().toISOString();
