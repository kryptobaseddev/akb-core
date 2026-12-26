import { hash, randomBytes } from "node:crypto";
import { DAY_LETTERS, MOST } from "./limits.ts";
import { MAIN, nameOf, type Named } from "./names.ts";
import type { Json, JsonValue } from "./schema.ts";

/** Reads JSON text. The only place that does, apart from the review screen, so nothing it gives goes by unchecked. */
export const readJson = (text: string): JsonValue => JSON.parse(text);
/** What was thrown, as an error, whatever it was. */
export const errorOf = (e: unknown): Error => e instanceof Error ? e : new Error(e && typeof e === "object" && "message" in e ? String(e.message) : String(e));
/** Something that has to be there. When it is not, the store or this library is broken, and this says where instead of going on without it. */
export function must<T>(v: T, what: string): NonNullable<T> { if (v === undefined || v === null) throw new Error(`akb-core lost ${what}`); return v; }
/** The names of the fields of an object whose type lists them all. */
export const keysOf = <T extends object>(of: T) => Object.keys(of) as (keyof T & string)[];

/** The items of a list nobody has checked yet, or undefined when it is no list. */
export const listIn = (v: object): unknown[] | undefined => Array.isArray(v) ? v : undefined;
/** The fields of an object nobody has checked yet. */
export const fieldsOf = (v: object): [string, unknown][] => Object.entries(v);
/** False for a Map, a Date and the like, whose content is not in fields, so that nothing would be left of it. */
export function isPlain(v: object): boolean { const of: object | null = Object.getPrototypeOf(v); return of === null || Object.getPrototypeOf(of) === null || Object.keys(v).length > 0; }

/** Canonical JSON: sorted keys, undefined dropped, so equal content gives equal bytes. */
export function canonical(v: JsonValue | undefined): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  let out = "";
  for (const k of Object.keys(v).sort()) if (v[k] !== undefined) out += `${out ? "," : ""}${JSON.stringify(k)}:${canonical(v[k])}`;
  return `{${out}}`;
}
/** `canonical` of a revision, written out: its own fields never change, so only the data needs sorting. */
export const revisionText = (r: { entry: string; rev: number; title: string; audience: string; tags: string[]; pinned: boolean; layer: number; from: string; to: string; data: Json }) =>
  `{"audience":${JSON.stringify(r.audience)},"data":${canonical(r.data)},"entry":${JSON.stringify(r.entry)},"from":${JSON.stringify(r.from)},"layer":${r.layer},"pinned":${r.pinned},"rev":${r.rev},"tags":${JSON.stringify(r.tags)},"title":${JSON.stringify(r.title)},"to":${JSON.stringify(r.to)}}`;
export const sha256 = (s: string) => hash("sha256", s, "hex");
export const digest = (v: JsonValue) => `sha256:${sha256(canonical(v))}`;
// Asked for in bulk: one call to the system costs more than the bytes.
let pool = Buffer.alloc(0), used = 0;
const random = (n: number) => { if (used + n > pool.length) { pool = randomBytes(4096); used = 0; } return pool.subarray(used, used += n); };
export const salt = () => random(16).toString("hex");

/** A plain JSON copy that both databases store exactly as hashed: whole characters only, no NUL, nothing that touches a prototype. */
export function tidy(v: string): string;
export function tidy(v: unknown): JsonValue | undefined;
export function tidy(v: unknown): JsonValue | undefined {
  const plain = (s: string) => { if (s.includes("\0")) throw new AkbError("INVALID", "text cannot contain a NUL character"); return s.toWellFormed(); };
  // What JSON would quietly turn into null or {} is refused: nobody could tell later what it was.
  const no = (at: string, what: unknown) => new AkbError("INVALID", `${at && `${at}: `}${typeof what === "object" ? Object.prototype.toString.call(what).slice(8, -1) : String(what)} is not JSON; give text, a number, a list or an object`);
  const walk = (x: unknown, at: string): JsonValue | undefined => {
    if (typeof x === "string") return plain(x);
    if (typeof x === "number") { if (!Number.isFinite(x)) throw no(at, x); return x || 0; }
    if (typeof x === "bigint") throw no(at, x);
    if (x === null || typeof x === "boolean") return x;
    if (typeof x !== "object") return undefined;
    // Such as a date, which says itself how it is written.
    if ("toJSON" in x && typeof x.toJSON === "function") { const said = walk(x.toJSON(at), at); if (said === null || said === undefined) throw no(at, x); return said; }
    if (x instanceof String || x instanceof Number || x instanceof Boolean) return walk(x.valueOf(), at);
    const list = listIn(x);
    if (list) return Array.from(list, (y) => { const said = walk(y, at); if (said === undefined) throw no(at, y); return said; });
    if (!isPlain(x)) throw no(at, x);
    const out: Json = {};
    for (const [k, y] of fieldsOf(x)) { if (k === "__proto__") throw new AkbError("INVALID", "__proto__ is not a field name"); const said = walk(y, k); if (said !== undefined) out[plain(k)] = said; }
    return out;
  };
  try { return walk(v, ""); } catch (e) { throw e instanceof RangeError ? new AkbError("INVALID", "this holds itself, or is nested too deeply") : e; }
}

let latest = { ms: 0, n: 0 };
/** Time-ordered UUID (version 7). Those made in the same millisecond count up, so lists ordered by id are in the order things were made. */
export function uuidv7(ms: number): string {
  const b = Buffer.from(random(16)), n = ms === latest.ms ? latest.n + 1 : 0;
  latest = { ms, n };
  // The count has 12 bits. After that it runs on into the time.
  b.writeUIntBE(ms + (n >> 12), 0, 6);
  b.writeUInt16BE(0x7000 | (n & 0xfff), 6);
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export const MIN_TIME = "0001-01-01T00:00:00.000Z";
export const MAX_TIME = "9999-12-31T23:59:59.999Z";

/** The first characters of a text, never half of one: many models refuse a text with half a character in it. */
export const start = (s: string, n: number) => s.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");
/** The day of a stored time. */
export const day = (t: string) => t.slice(0, DAY_LETTERS);

/** Every stored time is UTC with milliseconds, so text order equals time order. */
export function toTime(v: string): string {
  if (v === MIN_TIME || v === MAX_TIME) return v;
  if (!/^\d{4}-\d{2}-\d{2}(T.*(Z|[+-]\d{2}:\d{2}))?$/.test(v)) throw new AkbError("INVALID_TIME", `"${v}" needs a date or a time with a UTC offset`);
  const d = new Date(v), day = v.slice(0, DAY_LETTERS), real = new Date(`${day}T00:00:00Z`);
  // JavaScript reads 30 February as 2 March.
  if (Number.isNaN(d.getTime()) || Number.isNaN(real.getTime()) || !real.toISOString().startsWith(day)) throw new AkbError("INVALID_TIME", `"${v}" is not a date`);
  return d.toISOString();
}

/** A stored time as short as it can be given back: a day, where it is the start of one. */
export const dated = (t: string) => toTime(day(t)) === t ? day(t) : t;

export type ErrorCode =
  | "INVALID" | "INVALID_TIME" | "INVALID_SCHEMA" | "NOT_FOUND" | "EXISTS" | "DUPLICATE" | "STALE_BASE"
  | "EVIDENCE_REQUIRED" | "DENIED" | "BROKEN_REFERENCE" | "AUDIENCE_LEAK" | "MANAGED" | "SUPERSEDED"
  | "NOT_PENDING" | "UNDO_CONFLICT" | "IDEMPOTENCY_CONFLICT" | "SCHEMA_DRIFT" | "BAD_DIGEST"
  | "VERSIONED_NAME" | "COMPETING" | "CONFLICT" | "STORE_FORMAT" | "BUSY" | "PINNED_OVERFLOW";

/** Errors carry a stable code and enough detail for an agent to fix the call. */
export class AkbError extends Error {
  code: ErrorCode;
  detail: JsonValue | undefined;
  /** Every problem, when the call had several. The first gives this error its code. */
  all?: AkbError[];
  constructor(code: ErrorCode, message: string, detail?: JsonValue) {
    super(message);
    this.name = "AkbError";
    this.code = code;
    this.detail = detail;
  }
}
/** Several problems as one error, each said once. */
export function allOf(list: AkbError[]): AkbError {
  const every = [...new Map(list.map((e) => [`${e.code} ${e.message}`, e])).values()], all = every.slice(0, MOST.problems), first = must(all[0], "a problem");
  if (all.length < every.length) all.push(new AkbError(first.code, "there are more problems like these"));
  if (all.length === 1) return first;
  const { detail: d } = first, problems = all.map(({ code, message, detail }): Json => ({ code, message, ...(detail === undefined ? {} : { detail }) }));
  const e = new AkbError(first.code, all.map((x, i) => i ? `${x.code}: ${x.message}` : x.message).join("\n"), { ...(d && typeof d === "object" && !Array.isArray(d) ? d : {}), problems });
  e.all = all;
  return e;
}
/** The space of an entry that is named in one field and may be given its space in another. The two must agree. */
export function spaceOf(n: Named | undefined, space: string | null | undefined): string {
  if (n?.given && space && space !== n.space) throw new AkbError("INVALID", `"${nameOf(n.space, n.key)}" is in ${n.space}, not in ${space}; give the space once`);
  return space ?? n?.space ?? MAIN;
}
export const unread = () => new AkbError("INVALID", "[unavailable …] works only in an edit of the entry it was read in; read that entry again and copy the mark, or leave it out");
export const hidden = () => new AkbError("DENIED", "this change clashes with something outside your access; ask someone who can see it");
/** One part of the results of a search, with whether more follow. A deeper search may order them anew, so what an earlier part held is left out by name. */
export async function partOf<T extends { space: string; key: string }>(find: (limit: number) => Promise<T[]>, size: number, part = 1): Promise<{ list: T[]; more: boolean }> {
  const upTo = async (n: number) => { const all = await find(n + 1); return { list: all.slice(0, n), more: all.length > n }; }, name = (x: T) => `${x.space}/${x.key}`;
  const { list, more } = await upTo(size * part), had = new Set(part > 1 ? (await upTo(size * (part - 1))).list.map(name) : []);
  return { list: list.filter((x) => !had.has(name(x))), more };
}
