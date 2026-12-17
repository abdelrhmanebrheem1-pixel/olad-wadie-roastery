import type { D1Database } from "./types";
import { HttpError } from "./http";

/** Fixed-window counter in D1 (atomic upsert). Throws 429 when the limit is exceeded. */
export async function rateLimit(db: D1Database, key: string, limit: number, windowSec: number) {
  const now = Math.floor(Date.now() / 1000);
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (key, window_start, count) VALUES (?1, ?2, 1)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN window_start <= ?2 - ?3 THEN 1 ELSE count + 1 END,
         window_start = CASE WHEN window_start <= ?2 - ?3 THEN ?2 ELSE window_start END
       RETURNING count, window_start`
    )
    .bind(key, now, windowSec)
    .first<{ count: number; window_start: number }>();
  if (row && row.count > limit) {
    const retry = Math.max(1, row.window_start + windowSec - now);
    throw new HttpError(429, `محاولات كثيرة، حاول مرة أخرى بعد ${Math.ceil(retry / 60)} دقيقة`);
  }
}

export async function clearRateLimit(db: D1Database, key: string) {
  await db.prepare("DELETE FROM rate_limits WHERE key = ?").bind(key).run();
}
