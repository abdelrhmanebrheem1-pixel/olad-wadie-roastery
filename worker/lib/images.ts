import type { Env } from "./types";
import { HttpError } from "./http";

const MAX_BYTES = 8 * 1024 * 1024;

export const imagesConfigured = (env: Env) => Boolean(env.CF_IMAGES_ACCOUNT_ID && env.CF_IMAGES_TOKEN);

function sniff(b: Uint8Array): string | null {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "image/gif";
  const tag = (o: number, s: string) => [...s].every((c, i) => b[o + i] === c.charCodeAt(0));
  if (tag(0, "RIFF") && tag(8, "WEBP")) return "image/webp";
  if (tag(4, "ftyp") && (tag(8, "avif") || tag(8, "avis"))) return "image/avif";
  return null;
}

/** Validates type (by content, not by the client-declared MIME) and size. */
export async function validateImage(file: File): Promise<Uint8Array> {
  if (file.size === 0) throw new HttpError(400, "الملف فارغ");
  if (file.size > MAX_BYTES) throw new HttpError(413, "حجم الصورة يجب ألا يزيد عن 8 ميجابايت");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = sniff(bytes);
  if (!type) throw new HttpError(415, "نوع الملف غير مدعوم. المسموح: JPG, PNG, WEBP, AVIF, GIF");
  return bytes;
}

/** Uploads to Cloudflare Images (NOT R2). The API token only ever lives in Worker secrets. */
export async function uploadImage(env: Env, file: File, kind: string): Promise<{ url: string; imageId: string }> {
  if (!imagesConfigured(env)) {
    throw new HttpError(501, "رفع الصور غير مفعّل. فعّل Cloudflare Images (راجع README) أو الصق رابط الصورة مباشرة.");
  }
  const bytes = await validateImage(file);
  const form = new FormData();
  form.append("file", new Blob([bytes as BlobPart], { type: sniff(bytes)! }), file.name || "upload");
  form.append("metadata", JSON.stringify({ kind, app: "olad-wadie" }));
  let res: Response;
  try {
    res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_IMAGES_ACCOUNT_ID}/images/v1`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.CF_IMAGES_TOKEN}` },
      body: form,
    });
  } catch {
    throw new HttpError(502, "تعذر الاتصال بخدمة الصور");
  }
  const data = (await res.json().catch(() => null)) as
    | { success: boolean; result?: { id: string; variants: string[] }; errors?: { message: string }[] }
    | null;
  if (!res.ok || !data?.success || !data.result) {
    throw new HttpError(502, `فشل رفع الصورة: ${data?.errors?.[0]?.message ?? res.status}`);
  }
  const variant = env.CF_IMAGES_VARIANT || "public";
  const url = data.result.variants.find((v) => v.endsWith("/" + variant)) ?? data.result.variants[0];
  return { url, imageId: data.result.id };
}

export async function deleteImage(env: Env, imageId: string | null | undefined) {
  if (!imageId || !imagesConfigured(env)) return;
  try {
    await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_IMAGES_ACCOUNT_ID}/images/v1/${encodeURIComponent(imageId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${env.CF_IMAGES_TOKEN}` },
    });
  } catch { /* best effort */ }
}
