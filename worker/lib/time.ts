/** Offset (minutes) of a time zone from UTC at a given instant. Egypt observes DST, so never hard-code it. */
export function tzOffsetMinutes(d = new Date(), tz = "Africa/Cairo"): number {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hour12: false, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(d.getTime() / 1000) * 1000) / 60000);
}

/** ISO instant for 00:00 (store local time) of a YYYY-MM-DD date. */
export function localDayStartIso(ymd: string, offsetMin = tzOffsetMinutes()): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]) - offsetMin * 60000).toISOString();
}

export function localDateString(d = new Date(), offsetMin = tzOffsetMinutes(d)): string {
  return new Date(d.getTime() + offsetMin * 60000).toISOString().slice(0, 10);
}

/** SQLite modifier string like "+120 minutes" for converting UTC columns to store-local time. */
export const sqlOffset = (offsetMin: number) => `${offsetMin >= 0 ? "+" : "-"}${Math.abs(offsetMin)} minutes`;
