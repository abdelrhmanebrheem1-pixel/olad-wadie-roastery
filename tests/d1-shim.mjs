// Minimal Cloudflare D1 emulation on top of Node's built-in SQLite (node:sqlite).
// Semantics mirrored from D1: prepare/bind/first/all/run, and batch() = ONE atomic transaction
// that rolls back entirely if any statement fails. Used only for local testing.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

export function createD1({ migrationsDir } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  if (migrationsDir) {
    for (const f of fs.readdirSync(migrationsDir).filter((x) => x.endsWith(".sql")).sort()) {
      db.exec(fs.readFileSync(path.join(migrationsDir, f), "utf8"));
    }
  }
  const norm = (v) => (typeof v === "bigint" ? Number(v) : v);
  const exec = (sql, params, mode) => {
    const st = db.prepare(sql);
    const returnsRows = st.columns().length > 0;
    if (mode === "first") { const r = st.get(...params); return r ? { ...r } : null; }
    if (returnsRows) return { results: st.all(...params).map((r) => ({ ...r })), success: true, meta: { changes: 0 } };
    const info = st.run(...params);
    return { results: [], success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  };
  class Stmt {
    constructor(sql, params = []) { this.sql = sql; this.params = params; }
    bind(...p) {
      for (const v of p) if (v === undefined || typeof v === "boolean") throw new Error("D1_TYPE_ERROR: unsupported bind value " + String(v));
      return new Stmt(this.sql, p.map(norm));
    }
    async first() { return exec(this.sql, this.params, "first"); }
    async all() { const r = exec(this.sql, this.params, "all"); return r; }
    async run() { return exec(this.sql, this.params, "run"); }
  }
  return {
    raw: db,
    prepare: (sql) => new Stmt(sql),
    async batch(stmts) {
      db.exec("BEGIN");
      try {
        const out = stmts.map((s) => exec(s.sql, s.params, "all"));
        db.exec("COMMIT");
        return out;
      } catch (e) {
        try { db.exec("ROLLBACK"); } catch {}
        throw new Error("D1_ERROR: " + e.message);
      }
    },
  };
}
