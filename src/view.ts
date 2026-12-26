import type { Row, Sql } from "./driver.ts";
import type { Actor, Entry, SearchHit } from "./engine.ts";
import { Kernel, topicOf, type Doc } from "./kernel.ts";
import type { CompiledKind, Json, Schema } from "./schema.ts";
import { Triggers, wordsOf, type Situation, type Trigger } from "./triggers.ts";
import { MAX_TIME, MIN_TIME } from "./util.ts";

/** Later than any change: "as the knowledge base stands now". */
export const LATEST = 2147483647;
export const REF = /\{\{\s*([a-z0-9]+(?:[._-][a-z0-9]+)*)\s*\}\}/g;
export const strings = (v: unknown): string[] => typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];
export const mapStrings = (v: unknown, f: (s: string) => string): unknown => typeof v === "string" ? f(v) : Array.isArray(v) ? v.map((x) => mapStrings(x, f)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, f)])) : v;
export const refsIn = (v: unknown): string[] => [...new Set(strings(v).flatMap((s) => s.includes("{{") ? [...s.matchAll(REF)].map((m) => m[1]!) : []))];
export const cite = (space: string, key: string, rev: number) => `${space === "main" ? "" : `${space}/`}${key}@${rev}`;
export const marks = (n: number) => Array(n).fill("?").join(",");
/** A number of results a caller may ask for, whatever it sent. */
export const count = (n: number | undefined, normal: number, most: number) => Math.min(Math.max(Math.trunc(n ?? normal) || normal, 1), most);
export const addDays = (iso: string, days: number) => new Date(Date.parse(iso) + days * 864e5).toISOString();
/** Where an embedded fact is looked for: the entry's own space, then main. */
export const around = (space: string) => space === "main" ? ["main"] : [space, "main"];
const slices = <T>(list: T[], n: number) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));
/** Parts for an IN list. Filled up to a power of two by repeating the last, so few different statements are ever compiled. */
export const chunks = <T>(list: T[], n = 256) => slices(list, n).map((part) => {
  const size = 2 ** Math.ceil(Math.log2(part.length));
  while (part.length < size) part.push(part.at(-1)!);
  return part;
});

export type Rev = {
  id: string; rev: number; title: string; audience: string; tags: string[]; pinned: boolean; data: Json; refs: string[];
  human: boolean; verified_at: string; recorded_at: string; author: string;
};
export type Period = { rev: Rev; layer: number; from: string; to: string };
/** An entry and every version of it in force or scheduled. */
export type Held = { id: string; space: string; key: string; kind: string; managed_by: string | null; successor: string | null; last_rev: number; periods: Period[];
  /** The first moment any of its versions could need a curator, in milliseconds. Worked out when first asked. */ wake?: number };
export type Found = { entry: Held; period: Period };

/** Reads entries as they stood after change `seq`. */
export async function loadEntries(db: Sql, seq: number, pick: { ids: string[] } | { spaces: string[] } | "all"): Promise<Held[]> {
  if (typeof pick === "object" && "ids" in pick && pick.ids.length > 256) { const out = []; for (const ids of chunks(pick.ids)) out.push(...await loadEntries(db, seq, { ids })); return out; }
  const args = pick === "all" ? [] : "ids" in pick ? pick.ids : pick.spaces;
  if (pick !== "all" && !args.length) return [];
  const only = pick === "all" ? "" : `AND e.${"ids" in pick ? "id" : "space"} IN (${marks(args.length)})`;
  const held = new Map<string, Held>(), revs = new Map<string, Rev>();
  for (const e of await db.all(`SELECT e.id, e.space, e.key, e.kind, e.managed_by, (SELECT MAX(r.rev) FROM akb_revision r WHERE r.entry_id=e.id) AS last_rev, (SELECT s.successor_id FROM akb_successor s WHERE s.entry_id=e.id AND s.published_seq<=? AND (s.retired_seq IS NULL OR s.retired_seq>?)) AS successor FROM akb_entry e WHERE 1=1 ${only}`, [seq, seq, ...args])) {
    held.set(e.id, { id: e.id, space: e.space, key: e.key, kind: e.kind, managed_by: e.managed_by, last_rev: e.last_rev, periods: [], successor: e.successor });
  }
  const theirs = pick === "all" ? "" : "ids" in pick ? `AND p.entry_id IN (${marks(args.length)})` : `AND p.entry_id IN (SELECT id FROM akb_entry WHERE space IN (${marks(args.length)}))`;
  for (const p of await db.all(`SELECT p.entry_id, p.layer, p.valid_from, p.valid_to, r.id, r.rev, r.title, r.audience, r.tags, r.pinned, r.data, r.trust, r.recorded_at, r.author_id FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id WHERE p.published_seq<=? AND (p.retired_seq IS NULL OR p.retired_seq>?) ${theirs}`, [seq, seq, ...args])) {
    let rev = revs.get(p.id);
    if (!rev) {
      const data = JSON.parse(p.data) as Json;
      revs.set(p.id, rev = { id: p.id, rev: p.rev, title: p.title, audience: p.audience, tags: p.tags === "[]" ? [] : JSON.parse(p.tags), pinned: p.pinned === 1, data, refs: p.data.includes("{{") ? refsIn(data) : [], human: p.trust === "human", verified_at: p.recorded_at, recorded_at: p.recorded_at, author: p.author_id });
    }
    held.get(p.entry_id)!.periods.push({ rev, layer: p.layer, from: p.valid_from, to: p.valid_to });
  }
  for (const v of await db.all(`SELECT DISTINCT v.seq, v.revision_id, v.by_kind, v.at FROM akb_verification v JOIN akb_publication p ON p.revision_id=v.revision_id WHERE v.seq<=? AND NOT EXISTS (SELECT 1 FROM akb_changeset c WHERE c.published_seq=v.seq AND c.undone_seq<=?) ${theirs} ORDER BY v.seq`, [seq, seq, ...args])) {
    const r = revs.get(v.revision_id);
    if (r) { r.verified_at = v.at; r.human ||= v.by_kind === "human"; }
  }
  // Overrides first, then by date, which is the order they are looked through.
  for (const e of held.values()) if (e.periods.length > 1) e.periods.sort((a, b) => b.layer - a.layer || (a.from < b.from ? -1 : 1));
  return [...held.values()];
}

/** A set of entries at one moment, with the reading rules: spaces in order, dates, overrides, successors, audiences. */
export class View {
  schema: Schema;
  byId = new Map<string, Held>();
  /** Each space by key, and once someone lists it, in key order as well. */
  spaces = new Map<string, { held: Map<string, Held>; order: string[] | null; rows: Held[] }>();
  #due = { now: "", before: new Map<number, string>() };
  constructor(schema: Schema, entries: Held[] = []) { this.schema = schema; for (const e of entries) this.put(e); }

  put(e: Held) {
    this.byId.set(e.id, e);
    let s = this.spaces.get(e.space);
    if (!s) this.spaces.set(e.space, s = { held: new Map(), order: null, rows: [] });
    if (s.order) {
      const i = lowerBound(s.order, e.key);
      if (s.held.has(e.key)) s.rows[i] = e; else { s.order.splice(i, 0, e.key); s.rows.splice(i, 0, e); }
    }
    s.held.set(e.key, e);
  }
  find(space: string, key: string) { return this.spaces.get(space)?.held.get(key); }
  keys(space: string): string[] { const s = this.spaces.get(space); if (!s) return []; if (!s.order) { s.order = [...s.held.keys()].sort(); s.rows = s.order.map((k) => s.held.get(k)!); } return s.order; }
  /** Most often the last, so look there first: periods of one layer never overlap. */
  inForce(e: Held, at: string): Period | undefined { const last = e.periods.at(-1); if (last && last.layer === e.periods[0]!.layer && last.from <= at && at < last.to) return last; for (const p of e.periods) if (p.from <= at && at < p.to) return p; return undefined; }
  /** The version in force, following supersession when the old key has nothing. */
  resolve(spaces: string[], key: string, at: string): Found | undefined {
    for (const space of spaces) for (let e = this.find(space, key); e; e = e.successor ? this.byId.get(e.successor) : undefined) {
      const period = this.inForce(e, at);
      if (period) return { entry: e, period };
    }
    return undefined;
  }
  /** Every readable version in force, most specific space first. A key hidden by a nearer space is left out. */
  *each(actor: Actor, spaces: string[], at: string, prefix?: string, after?: string): Generator<Found> {
    const can = this.schema.readable(actor.audience), seen = new Set<string>();
    for (const space of spaces) {
      const keys = this.keys(space), rows = this.spaces.get(space)?.rows ?? [], inside = `${prefix}.`;
      for (let i = Math.max(prefix ? lowerBound(keys, prefix) : 0, after ? lowerBound(keys, after) : 0); i < keys.length; i++) {
        const key = keys[i]!;
        if (key === after) continue;
        // "a-b" sorts between "a" and "a.b", so skip past what only shares letters.
        if (prefix && key !== prefix && !key.startsWith(inside)) { if (key > inside) break; i = lowerBound(keys, inside) - 1; continue; }
        const entry = rows[i]!, period = this.inForce(entry, at);
        if (!period || (seen.size && seen.has(key))) continue;
        // A nearer version the caller may not read still hides the key, as it does for `get`.
        if (spaces.length > 1) seen.add(key);
        if (!can.has(period.rev.audience)) continue;
        yield { entry, period };
      }
    }
  }

  /** The content without the fields that only help to find it. */
  content(kind: string, data: Json): Json {
    const hide = [...this.schema.kind(kind).triggers, "phrasings"];
    return hide.some((f) => f in data) ? Object.fromEntries(Object.entries(data).filter(([f]) => !hide.includes(f))) : data;
  }
  fieldAudience(kind: CompiledKind, field: string, entryAudience: string): string {
    const own = kind.fields[field]?.["x-akb-audience"] as string | undefined;
    return own && !this.schema.canRead(entryAudience, own) ? own : entryAudience;
  }
  visible(kind: CompiledKind, data: Json, audience: string, reader: string): Json {
    const out: Json = {};
    // Nested values are copied, so a caller can change its answer without changing ours.
    for (const f in data) if (this.schema.canRead(reader, this.fieldAudience(kind, f, audience))) { const v = data[f]; out[f] = v && typeof v === "object" ? structuredClone(v) : v; }
    return out;
  }
  isStale(kind: CompiledKind, r: Rev, now: string) {
    if (kind.reviewDays === null) return false;
    // The same few cut-off dates serve every entry of one read.
    if (this.#due.now !== now) this.#due = { now, before: new Map() };
    let t = this.#due.before.get(kind.reviewDays);
    if (t === undefined) this.#due.before.set(kind.reviewDays, t = addDays(now, -kind.reviewDays));
    return r.verified_at < t;
  }

  present(actor: Actor, found: Found, asked: string, o: { at: string; now: string; raw?: boolean }): Entry {
    const { entry, period: { rev, layer, from, to } } = found, kind = this.schema.kind(entry.kind);
    const own = cite(entry.space, entry.key, rev.rev), citations = [own], unresolved: string[] = [];
    let data = this.visible(kind, rev.data, rev.audience, actor.audience);
    if (rev.refs.length && !o.raw) {
      const values = new Map<string, string>(), spaces = around(entry.space);
      for (const key of refsIn(data)) {
        const f = this.resolve(spaces, key, o.at), d = f && this.schema.canRead(actor.audience, f.period.rev.audience) ? f.period.rev.data : undefined;
        if (!f || !d || d.value === undefined) { unresolved.push(key); continue; }
        values.set(key, String(d.display ?? (d.unit ? `${d.value} ${d.unit}` : d.value)));
        citations.push(cite(f.entry.space, f.entry.key, f.period.rev.rev));
      }
      data = mapStrings(data, (s) => s.replace(REF, (_, k) => values.get(k) ?? `[unavailable: ${k}]`)) as Json;
    }
    return {
      citation: own, space: entry.space, key: entry.key, kind: entry.kind, rev: rev.rev, title: rev.title, audience: rev.audience,
      tags: [...rev.tags], pinned: rev.pinned, data,
      valid: { from: from === MIN_TIME ? null : from, to: to === MAX_TIME ? null : to }, override: layer === 1,
      trust: rev.human ? "human" : "machine", stale: this.isStale(kind, rev, o.now), verified_at: rev.verified_at,
      ...(entry.key !== asked ? { redirected_from: asked } : {}), citations, ...(unresolved.length ? { unresolved } : {}),
    };
  }
}
function lowerBound(list: string[], x: string): number { let a = 0, b = list.length; while (a < b) { const m = (a + b) >> 1; if (list[m]! < x) a = m + 1; else b = m; } return a; }

const HEADLINE = new Set(["question", "phrasings", "term", "aliases", "topic", "subject", "attribute", "summary", "when"]);
const spaced = (key: string) => key.replace(/[._-]/g, " ");
/** The words that say what an entry is about, for comparing it with others of its kind. */
export function claimOf(kind: CompiledKind, key: string, title: string, data: Json): string {
  return [spaced(key), title, ...Object.keys(data).filter((f) => kind.fields[f]?.["x-akb-name"] || kind.identity.includes(f)).flatMap((f) => strings(data[f]))].join(" ");
}
/** The searchable text of one version, split by who may read it. */
export function docsOf(view: View, kind: CompiledKind, key: string, r: Rev): { audience: string; head: string; body: string }[] {
  const by = new Map([[r.audience, { head: [r.title, spaced(key), ...r.tags], body: [] as string[] }]]);
  for (const [f, v] of Object.entries(r.data)) {
    const a = view.fieldAudience(kind, f, r.audience);
    if (!by.has(a)) by.set(a, { head: [r.title], body: [] });
    by.get(a)![HEADLINE.has(f) ? "head" : "body"].push(...strings(v).map((s) => s.replace(REF, " ")));
  }
  return [...by].map(([audience, t]) => ({ audience, head: t.head.join(" | "), body: t.body.join("\n") }));
}

/** How much the words of a situation count beside those of the question, and what a fitting trigger is worth beside the best answer. */
const AROUND = 0.5, FITS = 0.5;
/** The most a situation's words may add to an entry, as a part of the best answer. With FITS this stays below 1, so what someone is doing never beats an exact answer to what they asked. */
const MOST_AROUND = 0.35;
/** How much another wording of the question counts beside the question itself, and how deep each is searched so that weak agreement still adds up. */
const ALSO = 0.4, DEEP = 200;
/** How much a match with a replaced entry counts for its successor. Less than one, so what is said now wins a tie. */
const HEIR = 0.8;
type Slot = { entry: string; rev: string; audience: string; /** Set while its name still has to be given to the kernel. */ of?: Rev };
/**
 * Everything in force or scheduled, in memory with its search index. The event log says which entries each change
 * touched, so keeping up costs as much as the change and not as much as the knowledge base.
 */
export class Snapshot extends View {
  seq = 0; hash = ""; head = 0; version = NaN; checked = 0;
  kernel = new Kernel();
  #slots: (Slot | undefined)[] = [];
  #docs = new Map<string, number[]>(); #unnamed: number[] = [];
  #spaceIds = new Map<string, number>(); #kindIds: Map<string, number>; #audienceIds: Map<string, number>;
  #model: string | undefined;
  #edges: [string, Held, Rev][] | null = null; #pairs: { from: string; until: string; list: { a: Held; b: Held; score: number }[] } | null = null;
  pinned = new Set<string>();
  /** Each trigger field apart, since a field may be more private than its entry. */
  #triggers = new Triggers(); #triggered = new Map<string, { entry: string; audience: string }>();

  private constructor(schema: Schema, model?: string) {
    super(schema);
    this.#model = model;
    this.#kindIds = new Map([...schema.kinds.keys()].map((k, i) => [k, i]));
    this.#audienceIds = new Map(schema.audiences().map((a, i) => [a, i]));
  }
  static async load(db: Sql, schema: Schema, model?: string): Promise<Snapshot> {
    const s = new Snapshot(schema, model);
    const [last] = await db.all("SELECT seq, hash FROM akb_event ORDER BY seq DESC LIMIT 1");
    if (last) { s.seq = last.seq; s.hash = last.hash; }
    s.head = (await db.all("SELECT seq FROM akb_event WHERE action IN ('changeset.published','changeset.undone','space.erased') ORDER BY seq DESC LIMIT 1"))[0]?.seq ?? 0;
    s.#take(await loadEntries(db, LATEST, "all"), model ? await db.all("SELECT * FROM akb_vector WHERE model=?", [model]) : []);
    return s;
  }
  /** Applies changes made since the last look, by this process or another. False means: load again from scratch. */
  async follow(db: Sql): Promise<boolean> {
    for (;;) {
      const from = this.seq, events = await db.all("SELECT seq, action, details, hash FROM akb_event WHERE seq>=? ORDER BY seq", [from]);
      if (this.seq !== from) continue;
      // The change this copy stands on must still be there: a commit can fail, and a file can be swapped for a backup.
      if (from && events.shift()?.hash !== this.hash) return false;
      if (!events.length) return true;
      if (events.some((e) => e.action === "schema.changed" || e.action === "space.erased")) return false;
      const ids = new Set<string>();
      let head = 0;
      for (const e of events) {
        if (e.action !== "index.embedded" && e.action !== "changeset.published" && e.action !== "changeset.undone") continue;
        for (const id of JSON.parse(e.details).entries as string[]) ids.add(id);
        if (e.action !== "index.embedded") head = e.seq;
      }
      const held = await loadEntries(db, LATEST, { ids: [...ids] }), vectors: Row[] = [];
      if (this.#model) for (const part of chunks([...ids])) vectors.push(...await db.all(`SELECT v.* FROM akb_vector v JOIN akb_revision r ON r.id=v.revision_id WHERE v.model=? AND r.entry_id IN (${marks(part.length)})`, [this.#model, ...part]));
      // Another reader may have moved this copy forward while we waited for the database.
      if (this.seq !== from) continue;
      this.#take(held, vectors);
      this.seq = events.at(-1)!.seq; this.hash = events.at(-1)!.hash;
      this.head = Math.max(this.head, head);
      return true;
    }
  }
  #spaceId(s: string) { let id = this.#spaceIds.get(s); if (id === undefined) this.#spaceIds.set(s, id = this.#spaceIds.size); return id; }
  #take(entries: Held[], vectors: Row[]) {
    const docs: Doc[] = [], slots: Slot[] = [], gone: number[] = [];
    for (const e of entries) {
      const live = new Map(e.periods.map((p) => [p.rev.id, p.rev])), kind = this.schema.kind(e.kind);
      for (const p of this.byId.get(e.id)?.periods ?? []) if (!live.has(p.rev.id)) { gone.push(...this.#docs.get(p.rev.id) ?? []); this.#docs.delete(p.rev.id); for (const f of kind.triggers) if (this.#triggered.delete(`${p.rev.id} ${f}`)) this.#triggers.remove(`${p.rev.id} ${f}`); }
      for (const r of live.values()) {
        if (this.#docs.has(r.id)) continue;
        this.#docs.set(r.id, []);
        for (const f of kind.triggers) if (r.data[f]) { this.#triggered.set(`${r.id} ${f}`, { entry: e.id, audience: this.fieldAudience(kind, f, r.audience) }); this.#triggers.add(`${r.id} ${f}`, r.data[f] as Trigger[]); }
        for (const d of docsOf(this, kind, e.key, r)) {
          docs.push({ audience: this.#audienceIds.get(d.audience)!, space: this.#spaceId(e.space), kind: this.#kindIds.get(e.kind)!, head: d.head, body: d.body });
          slots.push({ entry: e.id, rev: r.id, audience: d.audience, ...(d.audience === r.audience && kind.expiresDays === null ? { of: r } : {}) });
        }
      }
      this.put(e);
      if (e.periods.some((p) => p.rev.pinned)) this.pinned.add(e.id); else this.pinned.delete(e.id);
    }
    if (gone.length) { this.kernel.remove(gone); for (const g of gone) this.#slots[g] = undefined; }
    // In parts of a few megabytes, however large the entries are.
    for (let i = 0; i < docs.length;) {
      let end = i, size = 0;
      while (end < docs.length && end - i < 2000 && (end === i || size < 4_000_000)) { size += docs[end]!.head.length + docs[end]!.body.length; end++; }
      this.kernel.add(docs.slice(i, end)).forEach((n, j) => { const s = slots[i + j]!; this.#slots[n] = s; this.#docs.get(s.rev)!.push(n); if (s.of) this.#unnamed.push(n); });
      i = end;
    }
    for (const v of vectors) for (const n of this.#docs.get(v.revision_id) ?? []) if (this.#slots[n]!.audience === v.audience) this.kernel.setVector(n, unpack(v.vector));
    this.#edges = this.#pairs = null;
  }
  /** Names are only needed to compare entries, which a program that just reads never does. */
  #name() {
    const docs = this.#unnamed.flatMap((doc) => {
      const s = this.#slots[doc], e = s && this.byId.get(s.entry), r = s?.of;
      if (!e || !r) return [];
      s.of = undefined;
      return [{ doc, kind: this.#kindIds.get(e.kind)!, claim: claimOf(this.schema.kind(e.kind), e.key, r.title, r.data) }];
    });
    this.#unnamed = [];
    for (const part of slices(docs, 2000)) this.kernel.name(part);
  }
  /** The next moment something this caller may read starts or stops applying. */
  nextEdge(actor: Actor, spaces: string[], now: string): string | null {
    this.#edges ??= [...this.byId.values()].flatMap((e) => e.periods.flatMap((p) => [p.from, p.to].filter((t) => t !== MIN_TIME && t !== MAX_TIME).map((t): [string, Held, Rev] => [t, e, p.rev]))).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const can = this.schema.readable(actor.audience);
    return this.#edges.find(([t, e, r]) => t > now && (spaces.includes(e.space) || e.space === "main") && can.has(r.audience))?.[0] ?? null;
  }
  /** Removed text leaves gaps behind. Once they outweigh what is held, loading again is cheaper. */
  get worn() { return this.#slots.length > 20000 && this.#slots.length > this.#docs.size * 4; }

  /** Versions in force whose own trigger fits what the caller is doing. */
  #fitting(can: Set<string>, spaces: string[], s: Situation, at: string, kind?: string) {
    const best = new Map<string, { weight: number; matched: string[] }>();
    for (const [id, m] of this.#triggers.match(s, (x) => {
      const t = this.#triggered.get(x)!, e = this.byId.get(t.entry)!, rev = this.inForce(e, at)?.rev;
      return can.has(t.audience) && !!rev && can.has(rev.audience) && x.startsWith(rev.id) && spaces.includes(e.space) && (!kind || e.kind === kind);
    })) { const rev = id.split(" ")[0]!, had = best.get(rev); if (!had || had.weight < m.weight) best.set(rev, m); }
    return best;
  }

  /**
   * Words, misspellings and (given vectors) meaning, over what is in force at `at`. Other wordings and a situation add to
   * that without drowning the question: their words count for less, and an entry whose trigger fits is lifted.
   * `vectors` holds the question first, then its other wordings.
   */
  search(actor: Actor, spaces: string[], query: string, o: { at: string; now: string; kind?: string; limit?: number; also?: string[]; vectors?: Float32Array[]; situation?: Situation }): SearchHit[] {
    const can = this.schema.readable(actor.audience), limit = count(o.limit, 8, 1000);
    const scope = { audiences: [...can].map((a) => this.#audienceIds.get(a)!), spaces: spaces.flatMap((s) => this.#spaceIds.get(s) ?? []) };
    const doing = o.situation ? wordsOf(o.situation) : "", fitting = o.situation ? this.#fitting(can, spaces, o.situation, o.at, o.kind) : new Map<string, { weight: number; matched: string[] }>();
    const heirs = new Map<string, { doc: number; by: number } | null>();
    /** Only what may be shown, before anything is weighed: an old version must not set the scale. What was replaced speaks for its successor, so asking in the old words finds the new answer. */
    const shown = (list: { doc: number; score: number }[]) => {
      const best = new Map<number, number>();
      for (const h of list) { const to = this.#shown(h.doc, o.at, can, heirs, o.kind); if (to) best.set(to.doc, Math.max(best.get(to.doc) ?? 0, h.score * to.by)); }
      return [...best].map(([doc, score]) => ({ doc, score })).sort((a, b) => b.score - a.score);
    };
    // One list adds up with nothing, so the first that fill the answer will do.
    const alone = !doing && !fitting.size && !o.also?.length && !o.vectors?.length;
    // Dates and kinds are checked afterwards, so ask for more until enough survive or nothing is left.
    for (let ask = Math.max(limit * 4 + 20, o.also?.length ? DEEP : 0); ; ask *= 8) {
      let more = false;
      // Each list by itself, before they are added up: otherwise old versions fill one, and what is in force is missing from the sum.
      const deep = (look: (n: number) => { doc: number; score: number }[]) => {
        for (let n = ask; ; n *= 8) {
          const hits = look(n), list = shown(hits), all = hits.length < n;
          if (!all && !alone && list.length < ask) continue;
          more ||= !all || list.length > ask;
          return list.slice(0, ask);
        }
      };
      const words = (q: string) => deep((n) => this.kernel.search(q, scope, n)), near = (o.vectors ?? []).map((v) => deep((n) => this.kernel.nearest(v, scope, n, 0.25)));
      const asked = added([query, ...o.also ?? []].map(words)), around = doing ? words(doing) : [];
      const lists = [doing || fitting.size ? this.#weigh(asked, around, fitting) : asked, ...(near.length ? [added(near)] : [])];
      const score = new Map<number, number>();
      // Two methods are merged by rank: agreement beats a high score in one.
      if (lists.length === 1) for (const h of lists[0]!) score.set(h.doc, h.score);
      else for (const l of lists) l.forEach((h, i) => score.set(h.doc, (score.get(h.doc) ?? 0) + 1 / (61 + i)));
      const out: SearchHit[] = [], keys = new Set<string>();
      const keyOf = (doc: number) => this.byId.get(this.#slots[doc]!.entry)!.key;
      // Ties go by key, so two copies of one knowledge base always answer alike.
      for (const [doc, s] of [...score].sort((a, b) => b[1] - a[1] || (keyOf(a[0]) < keyOf(b[0]) ? -1 : 1))) {
        const slot = this.#slots[doc]!, entry = this.byId.get(slot.entry)!;
        if (keys.has(entry.key)) continue;
        keys.add(entry.key);
        // A nearer space may override this key even if only the main version matched.
        const best = this.resolve(spaces, entry.key, o.at);
        if (!best || !can.has(best.period.rev.audience)) continue;
        const e = this.present(actor, best, entry.key, o);
        out.push({ citation: e.citation, space: e.space, key: e.key, kind: e.kind, title: e.title, trust: e.trust, stale: e.stale, score: s, snippet: snippet(this.content(entry.kind, e.data)), ...(fitting.has(slot.rev) ? { matched: fitting.get(slot.rev)!.matched } : {}) });
        if (out.length >= limit) return out;
      }
      if (!more) return out;
    }
  }
  /** Where a match counts: its own document while its version is in force, its successor's once it was replaced, or nowhere. */
  #shown(doc: number, at: string, can: Set<string>, heirs: Map<string, { doc: number; by: number } | null>, only?: string): { doc: number; by: number } | null {
    const slot = this.#slots[doc]!, entry = this.byId.get(slot.entry)!, now = this.inForce(entry, at)?.rev;
    if (now) return now.id === slot.rev && can.has(now.audience) && (!only || entry.kind === only) ? { doc, by: 1 } : null;
    if (!entry.successor) return null;
    let heir = heirs.get(slot.rev);
    if (heir === undefined) {
      // Only its last words count, not every version it went through.
      const last = entry.periods.filter((p) => p.to <= at).sort((a, b) => (a.to < b.to ? 1 : -1))[0], to = last?.rev.id === slot.rev ? this.resolve([entry.space], entry.key, at) : undefined;
      heir = to && can.has(to.period.rev.audience) && (!only || to.entry.kind === only) ? { doc: this.#docs.get(to.period.rev.id)![0]!, by: HEIR } : null;
      heirs.set(slot.rev, heir);
    }
    return heir;
  }
  #weigh(asked: { doc: number; score: number }[], around: { doc: number; score: number }[], fitting: Map<string, { weight: number }>) {
    const score = new Map(asked.map((h) => [h.doc, h.score])), add = (doc: number, s: number) => score.set(doc, (score.get(doc) ?? 0) + s);
    // Measured against the best answer to the question, so a situation joins the good answers and does not replace them.
    const best = asked[0]?.score, unit = best || around[0]?.score || 1, most = best ? best * MOST_AROUND / (around[0]?.score || 1) : Infinity;
    for (const h of around) add(h.doc, h.score * Math.min(AROUND, most));
    for (const [rev, m] of fitting) add(this.#docs.get(rev)![0]!, (best ? Math.min(m.weight, 1) : m.weight) * unit * FITS);
    return [...score].map(([doc, s]) => ({ doc, score: s })).sort((a, b) => b.score - a.score);
  }
  /** Existing entries of this kind that read like the same thing to a caller with these audiences, closest first, each once. Versions that ended do not count. */
  lookalikes(can: Set<string>, space: string, kind: CompiledKind, claim: string, value: unknown, now: string): { entry: Held; rev: Rev; score: number }[] {
    const id = this.#spaceIds.get(space), seen = new Set<string>();
    if (id === undefined) return [];
    this.#name();
    return this.kernel.lookalikes(id, this.#kindIds.get(kind.name)!, claim, kind.inline && value !== undefined ? SAME_VALUE : ALIKE).flatMap((h) => {
      const slot = this.#slots[h.doc]!, entry = this.byId.get(slot.entry)!, rev = entry.periods.find((p) => p.rev.id === slot.rev && p.to > now)?.rev;
      if (!rev || !can.has(rev.audience) || seen.has(entry.id) || !(h.score >= ALIKE || (kind.inline && value !== undefined && rev.data.value === value))) return [];
      seen.add(entry.id);
      return [{ entry, rev, score: h.score }];
    });
  }
  /** Pairs of existing entries that may compete, closest first, as far as the kernel compares: it stops at 100,000 close pairs. Not yet cut to a caller's list, so what a caller may not see can be left out first. */
  competing(now: string): { a: Held; b: Held; score: number }[] {
    if (this.#pairs && this.#pairs.from <= now && now < this.#pairs.until) return this.#pairs.list;
    this.#name();
    const standing: [number, number][] = [];
    let until = MAX_TIME, n = 0;
    for (const e of this.byId.values()) {
      n++;
      for (const { rev, to } of e.periods) if (to > now) {
        if (to < until) until = to;
        for (const doc of this.#docs.get(rev.id)!) if (this.#slots[doc]!.audience === rev.audience) standing.push([doc, n]);
      }
    }
    const at = (n: number) => this.byId.get(this.#slots[n]!.entry)!, best = new Map<string, { a: Held; b: Held; score: number }>();
    for (const [x, y, score] of this.kernel.competing(ALIKE, LATEST, standing)) {
      let a = at(x), b = at(y);
      if (a.space + a.key > b.space + b.key) [a, b] = [b, a];
      const pair = `${a.space}/${a.key} ${b.space}/${b.key}`;
      if (!best.has(pair)) best.set(pair, { a, b, score });
    }
    // Ties go by name, so two copies of one knowledge base always answer alike.
    const list = [...best].sort(([p, x], [q, y]) => y.score - x.score || (p < q ? -1 : 1)).map((x) => x[1]);
    this.#pairs = { from: now, until, list };
    return list;
  }
  #wakes(e: Held): number {
    const kind = this.schema.kind(e.kind);
    return Math.min(...e.periods.map(({ rev: r, to }) => Math.min(
      !r.human && r.audience === "public" ? 0 : Infinity, Date.parse(r.recorded_at) + UNUSED_DAYS * 864e5,
      kind.reviewDays === null ? Infinity : Date.parse(r.verified_at) + kind.reviewDays * 864e5,
      to === MAX_TIME || kind.expiresDays ? Infinity : Date.parse(to) - ENDING_DAYS * 864e5)));
  }
  /** What this caller would read now and might need a curator, in the order `each` gives. Healthy entries cost one comparison. */
  attention(actor: Actor, spaces: string[], now: string): Found[] {
    const can = this.schema.readable(actor.audience), t = Date.parse(now), out: Found[] = [];
    for (const e of this.byId.values()) {
      if (!((e.wake ??= this.#wakes(e)) <= t)) continue;
      const near = spaces.indexOf(e.space), period = near < 0 ? undefined : this.inForce(e, now);
      if (!period || !can.has(period.rev.audience)) continue;
      if (spaces.slice(0, near).some((s) => { const h = this.find(s, e.key); return h && this.inForce(h, now); })) continue;
      out.push({ entry: e, period });
    }
    return out.sort(({ entry: a }, { entry: b }) => spaces.indexOf(a.space) - spaces.indexOf(b.space) || (a.key < b.key ? -1 : 1));
  }
  /** Text still waiting for a vector. */
  unembedded(have: Set<string>, limit: number): { revision: string; audience: string; entry: string; text: string }[] {
    const out = [];
    for (const e of this.byId.values()) for (const r of new Set(e.periods.map((p) => p.rev))) for (const d of docsOf(this, this.schema.kind(e.kind), e.key, r)) {
      if (have.has(`${r.id} ${d.audience}`)) continue;
      out.push({ revision: r.id, audience: d.audience, entry: e.id, text: `${d.head}\n${d.body}` });
      if (out.length >= limit) return out;
    }
    return out;
  }
}
/** One list from the results for a question and for its other wordings: an entry that several of them find rises. */
function added(lists: { doc: number; score: number }[][]) {
  if (lists.length === 1) return lists[0]!;
  const score = new Map<number, number>();
  lists.forEach((l, i) => { for (const h of l) score.set(h.doc, (score.get(h.doc) ?? 0) + h.score * (i ? ALSO : 1)); });
  return [...score].map(([doc, s]) => ({ doc, score: s })).sort((a, b) => b.score - a.score);
}
/** Entries are listed this long before they end, and once nobody has cited them for this long. */
export const ENDING_DAYS = 30, UNUSED_DAYS = 90;
/** How close two names must be to count as the same topic, and the lower bar when their values agree as well. */
export const ALIKE = 0.75, SAME_VALUE = 0.5;

export function snippet(data: Json): string { const s = String(data.answer ?? data.statement ?? data.value ?? data.definition ?? data.decision ?? data.text ?? strings(data).join(" ")); return s.length > 240 ? `${s.slice(0, 239)}…` : s; }
export const pack = (v: ArrayLike<number>) => Buffer.from(Float32Array.from(v).buffer).toString("base64");
const unpack = (s: string) => { const b = Buffer.from(s, "base64"); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };

/** What makes two entries the same thing, as one comparable text; null when the kind has no identity or a part is missing. */
export function identityOf(kind: CompiledKind, key: string, data: Json): string | null {
  if (!kind.identity.length) return null;
  // Symbols that carry meaning ("C" and "C++") must survive the folding.
  const norm = (v: unknown) => { const s = (typeof v === "string" ? v : JSON.stringify(v)).replace(/\+/g, " plus ").replace(/#/g, " sharp "); return topicOf(s) || s; };
  const cut = key.lastIndexOf("."), implied: Json = { subject: spaced(key.slice(0, Math.max(cut, 0))), attribute: spaced(key.slice(cut + 1)) };
  const parts = kind.identity.map((f) => data[f] ?? (kind.inline ? implied[f] : undefined));
  return parts.some((p) => p === undefined) ? null : JSON.stringify([kind.name, ...parts.map(norm)]);
}
