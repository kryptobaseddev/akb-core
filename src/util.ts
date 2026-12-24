import { hash, randomBytes } from "node:crypto";

/** Canonical JSON: sorted keys, undefined dropped, so equal content gives equal bytes. */
export function canonical(v: unknown): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  let out = "";
  for (const k of Object.keys(o).sort()) if (o[k] !== undefined) out += `${out ? "," : ""}${JSON.stringify(k)}:${canonical(o[k])}`;
  return `{${out}}`;
}
/** `canonical` of a revision, written out: its own fields never change, so only the data needs sorting. */
export const revisionText = (r: { entry: string; rev: number; title: string; audience: string; tags: string[]; pinned: boolean; layer: number; from: string; to: string; data: unknown }) =>
  `{"audience":${JSON.stringify(r.audience)},"data":${canonical(r.data)},"entry":${JSON.stringify(r.entry)},"from":${JSON.stringify(r.from)},"layer":${r.layer},"pinned":${r.pinned},"rev":${r.rev},"tags":${JSON.stringify(r.tags)},"title":${JSON.stringify(r.title)},"to":${JSON.stringify(r.to)}}`;
export const sha256 = (s: string) => hash("sha256", s, "hex");
export const digest = (v: unknown) => `sha256:${sha256(canonical(v))}`;
// Asked for in bulk: one call to the system costs more than the bytes.
let pool = Buffer.alloc(0), used = 0;
const random = (n: number) => { if (used + n > pool.length) { pool = randomBytes(4096); used = 0; } return pool.subarray(used, used += n); };
export const salt = () => random(16).toString("hex");

/** A plain JSON copy that both databases store exactly as hashed: whole characters only, no NUL, nothing that touches a prototype. */
export function tidy<T>(v: T): T {
  const walk = (x: unknown): unknown => {
    if (typeof x === "string") { if (x.includes("\0")) throw new AkbError("INVALID", "text cannot contain a NUL character"); return x.toWellFormed(); }
    if (Array.isArray(x)) return x.map(walk);
    if (!x || typeof x !== "object") return x;
    return Object.fromEntries(Object.entries(x).map(([k, y]) => { if (k === "__proto__") throw new AkbError("INVALID", "__proto__ is not a field name"); return [walk(k) as string, walk(y)]; }));
  };
  const text = JSON.stringify(v);
  return text === undefined ? v : walk(JSON.parse(text)) as T;
}

/** Time-ordered UUID (version 7). */
export function uuidv7(ms: number): string {
  const b = Buffer.from(random(16));
  b.writeUIntBE(ms, 0, 6);
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export const MIN_TIME = "0001-01-01T00:00:00.000Z";
export const MAX_TIME = "9999-12-31T23:59:59.999Z";

/** Every stored time is UTC with milliseconds, so text order equals time order. */
export function toTime(v: string): string {
  if (v === MIN_TIME || v === MAX_TIME) return v;
  if (!/^\d{4}-\d{2}-\d{2}(T.*(Z|[+-]\d{2}:\d{2}))?$/.test(v)) throw new AkbError("INVALID_TIME", `"${v}" needs a date or a time with a UTC offset`);
  const d = new Date(v), day = v.slice(0, 10), real = new Date(`${day}T00:00:00Z`);
  // JavaScript reads 30 February as 2 March.
  if (Number.isNaN(d.getTime()) || Number.isNaN(real.getTime()) || !real.toISOString().startsWith(day)) throw new AkbError("INVALID_TIME", `"${v}" is not a date`);
  return d.toISOString();
}

export type ErrorCode =
  | "INVALID" | "INVALID_TIME" | "INVALID_SCHEMA" | "NOT_FOUND" | "EXISTS" | "DUPLICATE" | "STALE_BASE"
  | "EVIDENCE_REQUIRED" | "DENIED" | "BROKEN_REFERENCE" | "AUDIENCE_LEAK" | "MANAGED" | "SUPERSEDED"
  | "NOT_PENDING" | "UNDO_CONFLICT" | "IDEMPOTENCY_CONFLICT" | "SCHEMA_DRIFT" | "BAD_DIGEST"
  | "VERSIONED_NAME" | "COMPETING" | "STORE_FORMAT" | "BUSY";

/** Errors carry a stable code and enough detail for an agent to fix the call. */
export class AkbError extends Error {
  code: ErrorCode;
  detail: unknown;
  constructor(code: ErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = "AkbError";
    this.code = code;
    this.detail = detail;
  }
}
