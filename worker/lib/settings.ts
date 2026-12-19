import type { D1Database } from "./types";

export type SettingKind = "text" | "money" | "phone" | "url" | "image" | "json";

export const SETTING_KEYS: Record<string, SettingKind> = {
  store_name: "text",
  store_name_en: "text",
  store_description: "text",
  logo_url: "image",
  hero_title: "text",
  hero_description: "text",
  hero_cta_text: "text",
  hero_cta_link: "text",
  hero_image_url: "image",
  hero_mobile_image_url: "image",
  contact_phone: "phone",
  whatsapp_number: "phone",
  store_address: "text",
  opening_hours: "text",
  social_facebook: "url",
  social_instagram: "url",
  social_tiktok: "url",
  social_youtube: "url",
  delivery_info: "text",
  delivery_fee: "money",
  free_delivery_over: "money",
  delivery_areas: "json",
  min_order_amount: "money",
  currency_label: "text",
  payment_methods: "json",
  vodafone_cash_number: "phone",
  instapay_number: "phone",
};

const DEFAULTS: Record<string, string> = {
  store_name: "الصافي للأعلاف",
  store_name_en: "AL SAFI FEEDS",
  store_description: "الصافي للأعلاف — أعلاف المواشي والدواجن والأرانب والأسماك ومستلزمات المزارع.",
  logo_url: "",
  hero_title: "الصافي للأعلاف.. جودة تثق بها",
  hero_description: "نوفر أعلاف المواشي والدواجن والأرانب والأسماك ومستلزمات المزارع.",
  hero_cta_text: "تسوّق الآن",
  hero_cta_link: "/shop",
  hero_image_url: "",
  hero_mobile_image_url: "",
  contact_phone: "",
  whatsapp_number: "01016199330",
  store_address: "",
  opening_hours: "",
  social_facebook: "",
  social_instagram: "",
  social_tiktok: "",
  social_youtube: "",
  delivery_info: "التوصيل لجميع المناطق — يتم تحديد رسوم التوصيل حسب المنطقة.",
  delivery_fee: "0",
  free_delivery_over: "0",
  delivery_areas: "[]",
  min_order_amount: "0",
  currency_label: "ج.م",
  payment_methods: '[{"key":"cod","label":"الدفع عند الاستلام","enabled":true},{"key":"vodafone_cash","label":"فودافون كاش","enabled":true},{"key":"instapay","label":"InstaPay","enabled":true}]',
  vodafone_cash_number: "01016199330",
  instapay_number: "01559310311",
};

export async function loadSettings(db: D1Database): Promise<Record<string, string>> {
  const out = { ...DEFAULTS };
  const { results } = await db.prepare("SELECT key, value FROM store_settings").all<{ key: string; value: string }>();
  for (const row of results) out[row.key] = row.value;
  out.whatsapp_number = "01016199330";
  return out;
}

export function deliveryAreas(settings: Record<string, string>): Array<{ name: string; fee: number }> {
  try {
    const parsed = JSON.parse(settings.delivery_areas || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x) => x && typeof x.name === "string" && Number.isFinite(Number(x.fee)))
      .map((x) => ({ name: x.name, fee: Math.max(0, Number(x.fee)) }));
  } catch { return []; }
}

export function paymentMethods(settings: Record<string, string>): Array<{ key: string; label: string; enabled: boolean }> {
  try {
    const parsed = JSON.parse(settings.payment_methods || DEFAULTS.payment_methods);
    if (!Array.isArray(parsed)) return [{ key: "cod", label: "الدفع عند الاستلام", enabled: true }];
    const methods = parsed.filter((x) => x && typeof x.key === "string" && typeof x.label === "string")
      .map((x) => ({ key: x.key, label: x.label, enabled: x.enabled === true }));
    const defaults = [
      { key: "cod", label: "الدفع عند الاستلام", enabled: true },
      { key: "vodafone_cash", label: "فودافون كاش", enabled: true },
      { key: "instapay", label: "InstaPay", enabled: true },
    ];
    for (const method of defaults) if (!methods.some((m) => m.key === method.key)) methods.push(method);
    return methods;
  } catch {
    return [
      { key: "cod", label: "الدفع عند الاستلام", enabled: true },
      { key: "vodafone_cash", label: "فودافون كاش", enabled: true },
      { key: "instapay", label: "InstaPay", enabled: true },
    ];
  }
}

export function numSetting(settings: Record<string, string>, key: string): number {
  const value = Number(settings[key] ?? 0);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}
