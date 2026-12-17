// Minimal Cloudflare binding types (kept local so the project type-checks without extra packages).
export interface D1Result<T = unknown> {
  results: T[];
  success: boolean;
  meta: { changes?: number; last_row_id?: number; [k: string]: unknown };
}
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}
export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}
export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}
export interface Env {
  DB: D1Database;
  ASSETS: { fetch(request: Request): Promise<Response> };
  SETUP_TOKEN?: string;
  CF_IMAGES_ACCOUNT_ID?: string;
  CF_IMAGES_TOKEN?: string;
  CF_IMAGES_VARIANT?: string;
}
export interface AdminCtx {
  sessionId: number;
  adminId: number;
  username: string;
  displayName: string;
}
export interface Ctx {
  req: Request;
  env: Env;
  exec: ExecutionContext;
  url: URL;
  params: Record<string, string>;
  ip: string;
  admin: AdminCtx | null;
}
