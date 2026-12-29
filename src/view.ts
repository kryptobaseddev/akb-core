import type { Actor, Entry, SearchHit } from "./engine.ts";
import { Kernel, topicOf, type Doc, type Hit } from "./kernel.ts";
import { isJson, textsIn, type CompiledKind, type Json, type JsonValue, type Schema } from "./schema.ts";
import { Triggers, triggersIn, wordsOf, type Situation } from "./triggers.ts";
import { ALIKE, DAY_MS, ENDING_DAYS, LATEST, MOST, PAGE, PART, RANK, RECENT_MS, SAME_VALUE, UNUSED_DAYS, WORN, count } from "./limits.ts";
import { MAIN, OVERRIDE, PUBLIC, REF, UNAVAILABLE, UNNAMED, UNSEEN, around, cite, nameOf, unseen, type Layer } from "./names.ts";
import { marks, parsed, rows, type Db } from "./sql.ts";
import type { JsonText, Tables } from "./ddl.ts";
import type { SqlValue } from "./driver.ts";
import { MAX_TIME, MIN_TIME, canonical, day, must, start } from "./util.ts";

/** May this caller use a space? Without a list, only the shared one. */
export const mayEnter = (schema: Schema, actor: Pick<Actor, "spaces">, space: string) => { const type = schema.spaceType(space); return (actor.spaces ?? [MAIN]).some((s) => s === space || s === `${type}:*`); };
export const strings = (v: JsonValue | undefined): string[] => typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];
export function mapStrings(v: Json, f: (s: string) => string): Json;
export function mapStrings(v: JsonValue | undefined, f: (s: string) => string): JsonValue | undefined;
export function mapStrings(v: JsonValue | undefined, f: (s: string) => string): JsonValue | undefined {
  return typeof v === "string" ? f(v) : Array.isArray(v) ? v.map((x) => mapStrings(x, f) ?? null) : isJson(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, f)])) : v;
}
export const refsIn = (v: JsonValue | undefined): string[] => [...new Set(strings(v).flatMap((s) => s.includes("{{") ? [...s.matchAll(REF)].flatMap((m) => m[1] ?? []) : []))];
/** Which facts a version embeds, and who can read the fields that do. */
export const referencesOf = (view: View, kind: CompiledKind, data: Json, audience: string) => Object.entries(data).flatMap(([field, value]) => refsIn(value).map((key) => ({ key, audience: view.fieldAudience(kind, field, audience) })));
/** Every place where a fact is embedded, in order. One that comes twice counts twice, or its marks would tell that they are the same. */
export const placesIn = (data: Json): string[] => strings(data).flatMap((s) => [...s.matchAll(REF)].flatMap((m) => m[1] ?? []));
/** Do two texts read the same to someone who cannot tell one hidden fact from another? */
export const alike = (a: JsonValue | undefined, b: JsonValue | undefined) => { const plain = (v: JsonValue | undefined) => canonical(mapStrings(v, (s) => s.replace(UNSEEN, UNAVAILABLE)) ?? null); return plain(a) === plain(b); };
export const addDays = (iso: string, days: number) => new Date(Date.parse(iso) + days * DAY_MS).toISOString();
const slices = <T>(list: T[], n: number) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));
/** Parts for an IN list. Filled up to a power of two by repeating the last, so few different statements are ever compiled. */
export const chunks = <T>(list: T[], n: number = PART.ids) => slices(list, n).map((part) => {
  const size = 2 ** Math.ceil(Math.log2(part.length));
  return [...part, ...part.slice(-1).flatMap((last) => Array<T>(size - part.length).fill(last))];
});

export type Rev = {
  id: string; rev: number; title: string; audience: string; tags: string[]; pinned: boolean; data: Json; refs: string[];
  human: boolean; verified_at: string; /** The change that wrote it or last confirmed it. */ verified_seq: number; recorded_at: string; author: string;
  /** For each entry it rests on, what that said at that moment. Fixed from then on, so it is worked out once. */ saw?: Map<string, Saw | undefined>;
};
/** What someone who confirmed a version found under one of the keys it rests on: the text, when it would stop applying and who could read each version up to there, and the facts it embeds. */
type Saw = { entry: string; rev: Rev; ends: { to: string; audience: string }[]; facts: Map<string, Fact | undefined>;
  /** Whether version `of` says the same, by audience: the same two are compared at every read. */ same?: { of: string; to: Map<string, boolean> } };
type Fact = { text: string; audience: string; /** The entry that stood under the name first, if this one replaced it. */ old?: Held };
/** The changes between which something stood. */
type Stood = { since: number; ended: number | null };
export type Period = { rev: Rev; layer: Layer; from: string; to: string } & Stood;
/** An entry and the versions of it in force, scheduled or just ended. One that was replaced or has nothing in force keeps its last words, for each audience. */
export type Held = { id: string; space: string; key: string; kind: string; managed_by: string | null; successor: string | null; last_rev: number; /** Who may read its newest version. Once nothing of it is in force, that decides who may know of it. */ last_audience: string; periods: Period[];
  /** Every successor it had, the last change to it, and when the last version ended that is not held here. After both of those moments, what is held here is all there was. */
  heirs: ({ id: string } & Stood)[]; changed: number; edge: string;
  /** The first moment any of its versions could need a curator, in milliseconds. Worked out when first asked. */ wake?: number };
export type Found = { entry: Held; period: Period };
/** What a key will read as from a later moment on. */
export type Ahead = { from: string; entry: Entry | null };
/** Someone reported a problem with an entry and nobody has closed it yet. */
export type Flag = { kind: string; at: string; by: string; audience: string | null };
export async function loadFlags(db: Db, keys?: string[], since?: { opened: Set<string>; closed: Set<string> }): Promise<Map<string, Flag[]>> {
  const out = new Map<string, Flag[]>();
  if (keys && !keys.length) return out;
  for (const part of keys ? chunks(keys) : [undefined]) for (const s of await db.all(`SELECT id, status, space, key, kind, at, actor_id, audience FROM akb_signal WHERE ${since ? "" : "status='open' AND "}key IS NOT NULL${part ? ` AND key IN (${marks(part.length)})` : ""} ORDER BY id`, part)) {
    // As it was before those were opened and closed.
    if (since && (since.opened.has(s.id) || (s.status !== "open" && !since.closed.has(s.id)))) continue;
    const id = `${s.space}/${s.key}`, l = out.get(id), f = { kind: s.kind, at: s.at, by: s.actor_id, audience: s.audience };
    if (l) l.push(f); else out.set(id, [f]);
  }
  return out;
}

const stood = (s: Stood, seq: number) => s.since <= seq && (s.ended === null || s.ended > seq);
/** The version for one moment as it stood after change `seq`. An override goes first. */
const covering = (list: Period[], at: string, seq: number) => { let best: Period | undefined; for (const p of list) if (stood(p, seq) && p.from <= at && at < p.to && (!best || p.layer > best.layer)) best = p; return best; };
/** Versions that ended before this are left out of the copy in memory. A little is kept, for reads that began a moment ago. */
export const cutoff = (now: string) => new Date(Date.parse(now) - RECENT_MS).toISOString();

const STANDING = "p.published_seq<=? AND (p.retired_seq IS NULL OR p.retired_seq>?)";
/** The same with its values. What stands now is found in the index, without passing by all that was taken back. */
const standing = (seq: number): [string, number[]] => seq === LATEST ? ["p.retired_seq IS NULL", []] : [STANDING, [seq, seq]];
const texts = (db: Db, where: string, params: SqlValue[]) => db.all(`SELECT p.entry_id, p.layer, p.valid_from, p.valid_to, p.published_seq, p.retired_seq, r.id, r.rev, r.title, r.audience, r.tags, r.pinned, r.data, r.trust, r.recorded_at, r.author_id, c.published_seq AS written FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id JOIN akb_changeset c ON c.id=r.changeset_id WHERE ${where}`, params);
type TextRow = Awaited<ReturnType<typeof texts>>[number];
function periodOf(p: TextRow, revs: Map<string, Rev>): Period {
  let rev = revs.get(p.id);
  if (!rev) {
    const data = parsed(p.data);
    revs.set(p.id, rev = { id: p.id, rev: p.rev, title: p.title, audience: p.audience, tags: p.tags === "[]" ? [] : parsed(p.tags), pinned: p.pinned === 1, data, refs: p.data.includes("{{") ? refsIn(data) : [], human: p.trust === "human", verified_at: p.recorded_at, /* The change that is being made now has no number of its own yet. */ verified_seq: p.written ?? p.published_seq, recorded_at: p.recorded_at, author: p.author_id });
  }
  return { rev, layer: p.layer, from: p.valid_from, to: p.valid_to, since: p.published_seq, ended: p.retired_seq };
}

/**
 * Reads entries as they stood after change `seq`, without the versions that had ended by `floor`. How much comes back depends on
 * what stands, never on how many versions came before.
 */
export async function loadEntries(db: Db, seq: number, pick: { ids: string[] } | { spaces: string[] } | "all", floor: string): Promise<Held[]> {
  if (typeof pick === "object" && "ids" in pick && pick.ids.length > PART.ids) { const out = []; for (const ids of chunks(pick.ids)) out.push(...await loadEntries(db, seq, { ids }, floor)); return out; }
  const args = pick === "all" ? [] : "ids" in pick ? pick.ids : pick.spaces;
  if (pick !== "all" && !args.length) return [];
  const only = pick === "all" ? "" : `AND e.${"ids" in pick ? "id" : "space"} IN (${marks(args.length)})`;
  const held = new Map<string, Held>(), revs = new Map<string, Rev>(), [stands, as] = standing(seq);
  // Of everything that is over, only the last moment.
  for (const e of await rows<Pick<Tables["akb_entry"], "id" | "space" | "key" | "kind" | "managed_by"> & { last_rev: number; last_audience: string; gone: number | null; edge: string | null }>(db, `SELECT e.id, e.space, e.key, e.kind, e.managed_by, (SELECT MAX(r.rev) FROM akb_revision r WHERE r.entry_id=e.id) AS last_rev, (SELECT r.audience FROM akb_revision r WHERE r.entry_id=e.id ORDER BY r.rev DESC LIMIT 1) AS last_audience, (SELECT MAX(p.retired_seq) FROM akb_publication p WHERE p.entry_id=e.id AND p.retired_seq<=?) AS gone, (SELECT MAX(p.valid_to) FROM akb_publication p WHERE p.entry_id=e.id AND ${stands} AND p.valid_to<=?) AS edge FROM akb_entry e WHERE 1=1 ${only}`, [seq, ...as, floor, ...args])) {
    held.set(e.id, { id: e.id, space: e.space, key: e.key, kind: e.kind, managed_by: e.managed_by, last_rev: e.last_rev, last_audience: e.last_audience, periods: [], successor: null, heirs: [], changed: e.gone ?? 0, edge: e.edge ?? "" });
  }
  const theirs = (id: string) => pick === "all" ? "" : "ids" in pick ? `AND ${id} IN (${marks(args.length)})` : `AND ${id} IN (SELECT id FROM akb_entry WHERE space IN (${marks(args.length)}))`;
  const note = (e: Held, s: Stood) => { e.changed = Math.max(e.changed, stood(s, seq) ? s.since : s.ended ?? 0); };
  for (const s of await db.all(`SELECT s.entry_id, s.successor_id, s.published_seq, s.retired_seq FROM akb_successor s WHERE s.published_seq<=? ${theirs("s.entry_id")}`, [seq, ...args])) {
    const e = must(held.get(s.entry_id), "an entry"), heir = { id: s.successor_id, since: s.published_seq, ended: s.retired_seq };
    e.heirs.push(heir); note(e, heir);
    if (stood(heir, seq)) e.successor = heir.id;
  }
  for (const p of await texts(db, `${stands} AND p.valid_to>? ${theirs("p.entry_id")}`, [...as, floor, ...args])) { const e = must(held.get(p.entry_id), "an entry"), period = periodOf(p, revs); e.periods.push(period); note(e, period); }
  for (const v of await rows<{ revision_id: string; seq: number; at: string; human: number }>(db, `SELECT v.revision_id, v.seq, v.at, l.human FROM (SELECT w.revision_id, MAX(w.seq) AS seq, MAX(CASE WHEN w.by_kind='human' THEN 1 ELSE 0 END) AS human FROM akb_verification w WHERE w.seq<=? AND NOT EXISTS (SELECT 1 FROM akb_changeset c WHERE c.published_seq=w.seq AND c.undone_seq<=?) AND w.revision_id IN (SELECT p.revision_id FROM akb_publication p WHERE ${stands} AND p.valid_to>? ${theirs("p.entry_id")}) GROUP BY w.revision_id) l JOIN akb_verification v ON v.seq=l.seq AND v.revision_id=l.revision_id`, [seq, seq, ...as, floor, ...args])) {
    const r = must(revs.get(v.revision_id), "a version");
    r.verified_at = v.at; r.verified_seq = v.seq; r.human ||= v.human === 1;
  }
  const silent = [...held.values()].filter((e) => e.edge && (e.successor || !covering(e.periods, floor, seq))).map((e) => e.id), last: { entry_id: string; audience: string; at: string }[] = [];
  if (silent.length) for (const part of chunks(silent)) last.push(...await rows<typeof last[number]>(db, `SELECT p.entry_id, r.audience, MAX(p.valid_to) AS at FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id WHERE ${stands} AND p.valid_to<=? AND p.entry_id IN (${marks(part.length)}) GROUP BY p.entry_id, r.audience`, [...as, floor, ...part]));
  for (const part of slices(last, PART.moments)) for (const p of await texts(db, `${stands} AND (${part.map(() => "(p.entry_id=? AND p.valid_to=?)").join(" OR ")})`, [...as, ...part.flatMap((l) => [l.entry_id, l.at])]))
    if (part.some((l) => l.entry_id === p.entry_id && l.at === p.valid_to && l.audience === p.audience)) must(held.get(p.entry_id), "an entry").periods.push(periodOf(p, revs));
  // Overrides first, then by date, which is the order they are looked through.
  for (const e of held.values()) if (e.periods.length > 1) e.periods.sort((a, b) => b.layer - a.layer || (a.from < b.from ? -1 : 1));
  return [...held.values()];
}

/** A set of entries at one moment, with the reading rules: spaces in order, dates, overrides, successors, audiences. */
export class View {
  schema: Schema;
  byId = new Map<string, Held>();
  /** Open reports, by `space/key`. */
  flags = new Map<string, Flag[]>();
  pinned = new Set<string>();
  /** Each space by key, and once someone lists it, in key order as well. */
  spaces = new Map<string, { held: Map<string, Held>; order: string[] | null; rows: Held[] }>();
  #due = { now: "", before: new Map<number, string>() };
  /** For a state of the past: the same entries as they stand now, which decide who may read them. */
  today?: { view: View; now: string };
  /** Where to look for entries that are not here. */
  #under: View | undefined;
  constructor(schema: Schema, entries: Held[] = [], under?: View) { this.schema = schema; this.#under = under; for (const e of entries) this.put(e); }

  put(e: Held) {
    this.byId.set(e.id, e);
    let s = this.spaces.get(e.space);
    if (!s) this.spaces.set(e.space, s = { held: new Map<string, Held>(), order: null, rows: [] });
    if (s.order) {
      const i = lowerBound(s.order, e.key);
      if (s.held.has(e.key)) s.rows[i] = e; else { s.order.splice(i, 0, e.key); s.rows.splice(i, 0, e); }
    }
    s.held.set(e.key, e);
  }
  find(space: string, key: string): Held | undefined { return this.spaces.get(space)?.held.get(key) ?? this.#under?.find(space, key); }
  entry(id: string): Held | undefined { return this.byId.get(id) ?? this.#under?.entry(id); }
  keys(space: string): string[] { const s = this.spaces.get(space); if (!s) return []; if (!s.order) { const list = [...s.held].sort(([a], [b]) => (a < b ? -1 : 1)); s.order = list.map(([k]) => k); s.rows = list.map(([, e]) => e); } return s.order; }
  /** Most often the last, so look there first: periods of one layer never overlap, and they are in order of layer and date. */
  inForce(e: Held, at: string): Period | undefined { const last = e.periods.at(-1); if (last && last.layer === e.periods[0]?.layer && last.from <= at && at < last.to) return last; for (const p of e.periods) if (p.from <= at && at < p.to) return p; return undefined; }
  /** The entry of a name, and all that took its place one after another. */
  *line(space: string, key: string): Generator<Held, void, void> { for (let e = this.find(space, key); e; e = e.successor ? this.entry(e.successor) : undefined) yield e; }
  /** The version in force, following supersession when the old key has nothing. */
  resolve(spaces: string[], key: string, at: string): Found | undefined {
    for (const space of spaces) for (let e = this.find(space, key); e; e = e.successor ? this.entry(e.successor) : undefined) {
      const period = this.inForce(e, at);
      if (period) return { entry: e, period };
    }
    return undefined;
  }
  /** Is this entry open to the caller as it stands now, or as it last stood? */
  #open(actor: Pick<Actor, "audience">, id: string, now: string): boolean {
    const v = this.today?.view ?? this, e = v.entry(id);
    return !!e && this.schema.canRead(actor.audience, v.inForce(e, this.today?.now ?? now)?.rev.audience ?? e.last_audience);
  }
  /** May this caller read a version? What was in force in the past also has to be open to them today. */
  may(actor: Pick<Actor, "audience">, f: Found, at: string, now: string): boolean {
    return this.schema.canRead(actor.audience, f.period.rev.audience) && ((!this.today && at >= now) || this.#open(actor, f.entry.id, now));
  }
  /** What this caller finds under a key. An old name leads on only for who could read something it stood for, or it would show that there was something. */
  seen(actor: Pick<Actor, "audience">, spaces: string[], key: string, at: string, now = at): Found | undefined {
    const f = this.resolve(spaces, key, at), old = !f || f.entry.key === key ? undefined : spaces.map((s) => this.find(s, key)).find((e) => e?.successor);
    return f && this.may(actor, f, at, now) && leadsOn(old, this.schema.readable(actor.audience)) ? f : undefined;
  }
  /** When the last thing this caller could read under a name stopped applying. Nothing if what it said last, or says now, is not for them. */
  ended(actor: Pick<Actor, "audience">, spaces: string[], key: string, at: string, now = at): string | undefined {
    for (const space of spaces) {
      let end: string | undefined;
      for (const e of this.line(space, key)) {
        const last = e.periods.filter((p) => p.to <= at).sort((a, b) => (a.to < b.to ? 1 : -1))[0];
        if (!last || !this.schema.canRead(actor.audience, last.rev.audience) || !this.#open(actor, e.id, now)) break;
        end = last.to;
      }
      if (end) return end;
    }
    return undefined;
  }
  /**
   * Works out, for each version of these entries that rests on others, what those said when it was last confirmed. Nearly always
   * that is still held here. The rest comes from the database, all in one go: first those entries, then the facts they embedded.
   */
  async recall(db: Db, entries: Held[]): Promise<void> {
    const ties = entries.flatMap((e) => { const kind = this.schema.kind(e.kind); return Object.keys(kind.relations).length ? [...new Set(e.periods.map((p) => p.rev))].flatMap((rev) => this.related(kind, rev.data, "requires").map((key) => ({ space: e.space, rev, key }))) : []; });
    if (!ties.length) return;
    const then = new Map<string, Period[]>(), asked = new Set<string>(), revs = new Map<string, Rev>();
    const here = (e: Held, r: Rev) => e.changed <= r.verified_seq && e.edge <= r.verified_at;
    const held = (e: Held, r: Rev, at: string) => covering(here(e, r) ? e.periods : then.get(e.id) ?? [], at, r.verified_seq);
    const fetch = async (list: { space: string; key: string; rev: Rev }[]) => {
      const want: { e: Held; rev: Rev }[] = [];
      for (const { space, key, rev } of list) for (const s of around(space)) for (let todo = [this.find(s, key)]; todo.length;) {
        const e = todo.pop();
        if (!e) continue;
        const id = `${e.id} ${rev.verified_seq} ${rev.verified_at}`;
        todo.push(...e.heirs.map((h) => this.entry(h.id)));
        if (!here(e, rev) && !asked.has(id)) { asked.add(id); want.push({ e, rev }); for (const p of e.periods) revs.set(p.rev.id, p.rev); }
      }
      const had = new Set<string>();
      for (const part of slices(want, PART.moments)) for (const p of await texts(db, part.map(() => `(p.entry_id=? AND ${STANDING} AND p.valid_to>?)`).join(" OR "), part.flatMap(({ e, rev: r }) => [e.id, r.verified_seq, r.verified_seq, r.verified_at]))) {
        const id = `${p.id} ${p.layer} ${p.valid_from} ${p.published_seq}`, l = then.get(p.entry_id) ?? [];
        if (!had.has(id)) { had.add(id); l.push(periodOf(p, revs)); then.set(p.entry_id, l); }
      }
    };
    const find = (space: string, key: string, r: Rev) => {
      for (const s of around(space)) for (let first = this.find(s, key), e = first; e;) {
        const period = held(e, r, r.verified_at), heir = e.heirs.find((h) => stood(h, r.verified_seq));
        if (period) return { entry: e, period, ...(e !== first ? { old: first } : {}) };
        e = heir && this.entry(heir.id);
      }
      return undefined;
    };
    await fetch(ties);
    const found = ties.map((t) => ({ ...t, on: find(t.space, t.key, t.rev) }));
    await fetch(found.flatMap(({ rev, on }) => on ? on.period.rev.refs.map((key) => ({ space: on.entry.space, key, rev })) : []));
    for (const { rev: r, key, on } of found) {
      r.saw ??= new Map<string, Saw | undefined>();
      if (!on) { r.saw.set(key, undefined); continue; }
      const ends = [];
      for (let p: Period | undefined = on.period; p; p = p.to === MAX_TIME ? undefined : held(on.entry, r, p.to)) ends.push({ to: p.to, audience: p.rev.audience });
      r.saw.set(key, { entry: on.entry.id, rev: on.period.rev, ends, facts: new Map(on.period.rev.refs.map((k) => [k, factOf(find(on.entry.space, k, r))])) });
    }
  }
  /** Every readable version in force, most specific space first. A key hidden by a nearer space is left out. */
  *each(actor: Actor, spaces: string[], at: string, now: string, prefix?: string, after?: string): Generator<Found, void, void> {
    const seen = new Set<string>();
    for (const space of spaces) {
      const keys = this.keys(space), rows = this.spaces.get(space)?.rows ?? [], inside = `${prefix}.`;
      for (let i = Math.max(prefix ? lowerBound(keys, prefix) : 0, after ? lowerBound(keys, after) : 0); i < keys.length; i++) {
        const key = keys[i], entry = rows[i];
        if (key === undefined || !entry || key === after) continue;
        // "a-b" sorts between "a" and "a.b", so skip past what only shares letters.
        if (prefix && key !== prefix && !key.startsWith(inside)) { if (key > inside) break; i = lowerBound(keys, inside) - 1; continue; }
        const period = this.inForce(entry, at);
        if (!period || (seen.size && seen.has(key))) continue;
        // A nearer version the caller may not read still hides the key, as it does for `get`.
        if (spaces.length > 1) seen.add(key);
        if (!this.may(actor, { entry, period }, at, now)) continue;
        yield { entry, period };
      }
    }
  }

  /** Must-know entries, nearest space first. */
  pinnedKeys(spaces: string[], at: string): string[] {
    return [...this.pinned].map((id) => must(this.byId.get(id), "an entry")).filter((e) => spaces.includes(e.space) && this.inForce(e, at)?.rev.pinned)
      .sort((a, b) => spaces.indexOf(a.space) - spaces.indexOf(b.space) || (a.key < b.key ? -1 : 1)).map((e) => e.key);
  }
  /** The content without the fields that only help to find it. */
  content(kind: string, data: Json): Json {
    const k = this.schema.kind(kind), hide = [...k.triggers, ...Object.keys(k.relations), "phrasings"];
    return hide.some((f) => f in data) ? Object.fromEntries(Object.entries(data).filter(([f]) => !hide.includes(f))) : data;
  }
  /** What others can rest on, as one comparable text: what it says and to whom. Not what only helps to find it. */
  says(kind: string, e: Pick<Rev, "title" | "audience" | "data">): string { return canonical([e.title, e.audience, this.content(kind, e.data)]); }
  fieldAudience(kind: CompiledKind, field: string, entryAudience: string): string {
    const own = kind.fields[field]?.["x-akb-audience"];
    return typeof own === "string" && !this.schema.canRead(entryAudience, own) ? own : entryAudience;
  }
  visible(kind: CompiledKind, data: Json, audience: string, reader: string): Json {
    const out: Json = {};
    // Nested values are copied, so a caller can change its answer without changing ours.
    for (const f in data) if (this.schema.canRead(reader, this.fieldAudience(kind, f, audience))) { const v = data[f]; out[f] = v && typeof v === "object" ? structuredClone(v) : v; }
    return out;
  }
  /** What this reader is shown of a fact where text names it. Where it comes from is only told to those who can look there. */
  fact(actor: Pick<Actor, "audience" | "spaces">, spaces: string[], key: string, at: string, now = at): { text: string; name: string; cited: string | null } | undefined {
    const on = this.seen(actor, spaces, key, at, now), fact = factOf(on);
    return on && fact ? { text: fact.text, name: this.#called(actor, on.entry), cited: mayEnter(this.schema, actor, on.entry.space) ? cite(on.entry.space, on.entry.key, on.period.rev.rev) : null } : undefined;
  }
  #called(actor: Pick<Actor, "spaces">, e: Held) { return mayEnter(this.schema, actor, e.space) ? nameOf(e.space, e.key) : UNNAMED; }
  /** The keys a version says it rests on (`requires`), or is tied to in any way. */
  related(kind: CompiledKind, data: Json, only?: "requires"): string[] {
    return Object.entries(kind.relations).flatMap(([f, how]) => only && how !== only ? [] : textsIn(data[f]));
  }
  /** What this reader will find under a key after `at`, each time that it is another version, or nothing they may read. */
  ahead(actor: Actor, spaces: string[], key: string, at: string, now = at): Ahead[] {
    const turns = new Set<string>(), out: Ahead[] = [];
    for (const s of spaces) for (const e of this.line(s, key)) for (const p of e.periods) for (const t of [p.from, p.to]) if (t > at && t < MAX_TIME) turns.add(t);
    let was = turns.size ? this.seen(actor, spaces, key, at, now) : undefined;
    for (const from of [...turns].sort()) {
      const is = this.seen(actor, spaces, key, from, now);
      if (is?.period.rev.id !== was?.period.rev.id) out.push({ from, entry: is ? this.present(actor, is, key, { at: from, now }) : null });
      was = is;
    }
    return out;
  }
  /** Whether an entry, found as `on`, says something else to this reader than when `r`, which rests on it, was last confirmed. Whatever led there: both answers are looked up, not the steps between. */
  #moved(spaces: string[], key: string, on: Found, r: Rev, at: string, actor: Pick<Actor, "audience">, today: string): boolean {
    // Someone who asks about a time before the confirmation is told whether that has been rewritten since.
    const now = at > r.verified_at ? at : r.verified_at, was = r.saw?.get(key), is = now === at ? on : this.resolve(spaces, key, now);
    const reader = actor.audience, can = this.schema.readable(reader);
    // What they may not read is the same as nothing there.
    if (!was || !is || was.entry !== is.entry.id || !can.has(was.rev.audience) || !this.may(actor, is, now, today)) return true;
    const { kind: name, space } = is.entry, a = was.rev, b = is.period.rev, read = (v: Rev) => ({ ...v, data: this.visible(this.schema.kind(name), v.data, v.audience, reader) });
    // It ends for this reader where a version takes over that they may not read, exactly as if nothing did.
    let until = was.ends[0]?.to, end = is.period;
    for (const later of was.ends.slice(1)) { if (!can.has(later.audience)) break; until = later.to; }
    for (let next: Period | undefined = end; next && can.has(next.rev.audience); next = next.to === MAX_TIME ? undefined : this.inForce(is.entry, next.to)) end = next;
    if (until !== end.to) return true;
    if (a.id !== b.id) {
      if (was.same?.of !== b.id) was.same = { of: b.id, to: new Map<string, boolean>() };
      let same = was.same.to.get(reader);
      if (same === undefined) was.same.to.set(reader, same = this.says(name, read(a)) === this.says(name, read(b)));
      if (!same) return true;
    }
    // An embedded fact is part of the text, for who can read that part. It embeds nothing itself, so there is nothing further to follow.
    const shown = (f: Fact | undefined) => f && can.has(f.audience) && leadsOn(f.old, can) ? f.text : undefined;
    const other = b.refs.filter((k) => shown(was.facts.get(k)) !== shown(factOf(this.seen(actor, around(space), k, now, today))));
    return other.length > 0 && refsIn(this.content(name, read(b).data)).some((k) => other.includes(k));
  }
  /** May this caller know of the entry that answers to a key at that time? */
  knows(actor: Pick<Actor, "audience" | "spaces">, space: string, key: string, at: string, now = at): boolean {
    const f = this.seen(actor, around(space), key, at, now);
    return !!f && mayEnter(this.schema, actor, f.entry.space);
  }
  /**
   * What to call the entry that a key leads to, for this caller: the key itself, or that of its successor if only that one is
   * open to them by now. Null if they may not know of it. Undefined if there is nothing under it and nothing to hide.
   */
  named(actor: Pick<Actor, "audience" | "spaces">, space: string, key: string, at: string, now = at): string | null | undefined {
    const f = this.resolve(around(space), key, at), leads = (e?: Held): boolean => !!e && (!f || e === f.entry || (!!e.successor && leads(this.entry(e.successor))));
    const own = around(space).map((s) => this.find(s, key)).find(leads), open = !!own && mayEnter(this.schema, actor, own.space) && this.#open(actor, own.id, now);
    if (!f) return !own || open ? undefined : null;
    return !this.knows(actor, space, key, at, now) ? null : open || own === f.entry ? key : f.entry.key;
  }
  /** Leaves out the names this reader may not know, and those of entries that are gone, or the difference would show. */
  #unnamed(actor: Actor, space: string, kind: CompiledKind, data: Json, at: string, now: string) {
    for (const f in kind.relations) if (data[f]) {
      const known = [...new Set(textsIn(data[f]).flatMap((k) => this.named(actor, space, k, at, now) ?? []))];
      if (known.length) data[f] = known; else delete data[f];
    }
  }
  /** Is nothing here hidden from this caller? */
  seesAll(actor: Pick<Actor, "audience" | "spaces">): boolean { return mayEnter(this.schema, actor, MAIN) && this.schema.readable(actor.audience).size === this.schema.audiences().length; }
  /** The fields of a version as they were written, for this reader. Someone nothing is hidden from also reads the names of what is gone. */
  written(actor: Actor, space: string, kind: CompiledKind, data: Json, from: string, at: string, now = at): Json {
    if (this.seesAll(actor)) return data;
    this.#unnamed(actor, space, kind, data, at, now);
    return this.masked(actor, space, data, from, at, now);
  }
  /** Embedded facts under the names this reader may know. The others get a mark: `from`, the version this is, and their place in it. */
  masked(actor: Pick<Actor, "audience" | "spaces">, space: string, data: Json, from: string, at: string, now = at): Json {
    const all = refsIn(data), names = new Map(all.map((k) => [k, this.named(actor, space, k, at, now)]));
    let i = 0;
    return all.length ? mapStrings(data, (s) => s.replace(REF, (_: string, k: string) => { const n = names.get(k); i++; return n ? `{{${n}}}` : unseen(from, i); })) : data;
  }
  /** Every entry that can alter what a reader sees of `e`: those it shows or names, what those rest on, and what replaced any of them. */
  needs(e: Held, at: string): Set<Held> {
    const out = new Set<Held>(), rev = this.inForce(e, at)?.rev;
    const add = (from: Held, key: string, deeper: boolean) => {
      for (const space of around(from.space)) for (const x of this.line(space, key)) {
        if (out.has(x)) break;
        out.add(x);
        const its = deeper && this.inForce(x, at)?.rev;
        if (its) for (const k of this.related(this.schema.kind(x.kind), its.data)) add(x, k, false);
      }
    };
    if (rev) { for (const k of rev.refs) add(e, k, true); for (const k of this.related(this.schema.kind(e.kind), rev.data)) add(e, k, false); }
    return out;
  }
  /** What an entry rests on that changed after someone last confirmed it. `missing` covers what is gone and what this reader may not see, alike. */
  basis(e: Held, r: Rev, at: string, actor: Pick<Actor, "audience" | "spaces">, now = at): { changed: string[]; missing: boolean } {
    const kind = this.schema.kind(e.kind), spaces = around(e.space), changed: string[] = [];
    let missing = false;
    for (const f in kind.relations) if (kind.relations[f] === "requires" && r.data[f] && this.schema.canRead(actor.audience, this.fieldAudience(kind, f, r.audience))) for (const key of textsIn(r.data[f])) {
      const on = this.seen(actor, spaces, key, at, now);
      if (!on || !mayEnter(this.schema, actor, on.entry.space)) { missing = true; continue; }
      if (this.#moved(spaces, key, on, r, at, actor, now)) changed.push(cite(on.entry.space, on.entry.key, on.period.rev.rev));
    }
    return { changed, missing };
  }
  /** Problems reported since the entry was last written or confirmed, as far as this reader may know of them. */
  flagged(actor: Pick<Actor, "id" | "audience">, e: Held, r: Rev): string[] {
    const list = this.flags.get(`${e.space}/${e.key}`);
    return list ? [...new Set(list.filter((f) => f.at > r.verified_at && mayKnow(this.schema, actor, f.by, f.audience)).map((f) => f.kind))] : [];
  }
  /** The first moment a version is overdue for review. */
  #overdue(e: Held, r: Rev): string {
    const days = this.schema.kind(e.kind).reviewDays;
    return days === null ? MAX_TIME : new Date(Date.parse(r.verified_at) + days * DAY_MS + 1).toISOString();
  }
  /** Every moment at which one of these may start to look different by itself, in order. Of what is over and no longer held, the last moment. */
  turns(list: Held[]): string[] {
    return [...new Set(list.flatMap((e) => [e.edge || MIN_TIME, ...e.periods.flatMap((p) => [p.from, p.to, this.#overdue(e, p.rev)])]))].sort();
  }
  isStale(kind: CompiledKind, r: Rev, now: string) {
    if (kind.reviewDays === null) return false;
    // The same few cut-off dates serve every entry of one read.
    if (this.#due.now !== now) this.#due = { now, before: new Map<number, string>() };
    let t = this.#due.before.get(kind.reviewDays);
    if (t === undefined) this.#due.before.set(kind.reviewDays, t = addDays(now, -kind.reviewDays));
    return r.verified_at < t;
  }

  /**
   * What a reader must know before relying on a version. This alone decides it, and every view of an entry shows its `marks`.
   * Text is no better than the facts it shows, so it carries their marks too, unless it is asked for `raw`.
   */
  warnings(actor: Actor, { entry: e, period: { rev, layer, from, to } }: Found, o: { at: string; now: string; raw?: boolean }): { stale: boolean; flagged: string[]; basis?: { changed: string[]; missing: boolean }; marks: string[] } {
    const kind = this.schema.kind(e.kind), stale = this.isStale(kind, rev, o.now), flagged = this.flagged(actor, e, rev), basis = Object.keys(kind.relations).length ? this.basis(e, rev, o.at, actor, o.now) : undefined;
    const marks = [
      ...(layer === OVERRIDE ? ["temporary"] : []), ...(from > o.now ? [starts(from)] : []), ...(to === MAX_TIME ? [] : [ends(to)]), ...(stale ? ["overdue"] : []),
      ...flagged.map((f) => `reported ${f}`), ...(basis?.changed.length ? [`basis changed: ${basis.changed.join(" ")}`] : []), ...(basis?.missing ? ["basis missing"] : []),
    ];
    // Only from fields this reader may see, or a mark would name what the text does not.
    if (rev.refs.length && !o.raw) for (const key of refsIn(this.visible(kind, rev.data, rev.audience, actor.audience))) {
      const f = this.seen(actor, around(e.space), key, o.at, o.now), its = f ? this.warnings(actor, f, { ...o, raw: true }).marks : [];
      if (f && its.length) marks.push(`${this.#called(actor, f.entry)} ${its.join(" ")}`);
    }
    return { stale, flagged, basis, marks };
  }

  /** Only the last readable revision of a replaced entry can speak for its successor. */
  heir(entry: Held, rev: string, at: string, can: Set<string>) {
    const last = entry.periods.filter(p => p.to <= at && can.has(p.rev.audience)).sort((a, b) => a.to < b.to ? 1 : -1)[0];
    return last?.rev.id === rev ? this.resolve([entry.space], entry.key, at) : undefined;
  }

  hit(actor: Actor, found: Found, o: { at: string; now: string }, score: number, entry = found.entry, matched?: string[]): SearchHit {
    const e = this.present(actor, found, entry.key, o);
    return { citation: e.citation, space: e.space, key: e.key, kind: e.kind, title: e.title, trust: e.trust, stale: e.stale, score, snippet: snippet(this.content(entry.kind, e.data)), ...(e.marks ? { marks: e.marks } : {}), ...(matched ? { matched } : {}) };
  }

  present(actor: Actor, found: Found, asked: string, o: { at: string; now: string; raw?: boolean }): Entry {
    const { entry, period: { rev, layer, from, to } } = found, kind = this.schema.kind(entry.kind);
    const own = cite(entry.space, entry.key, rev.rev), citations = [own];
    let data = this.visible(kind, rev.data, rev.audience, actor.audience), unresolved = false;
    if (o.raw) data = this.written(actor, entry.space, kind, data, own, o.at, o.now);
    else if (rev.refs.length) {
      const values = new Map<string, string>(), spaces = around(entry.space);
      for (const key of refsIn(data)) {
        const fact = this.fact(actor, spaces, key, o.at, o.now);
        if (!fact) { unresolved = true; continue; }
        values.set(key, fact.text);
        // The value is part of this entry's text. Its source is only named to those who can look there.
        if (fact.cited) citations.push(fact.cited);
      }
      data = mapStrings(data, (s) => s.replace(REF, (_: string, k: string) => values.get(k) ?? UNAVAILABLE));
    }
    if (!o.raw) this.#unnamed(actor, entry.space, kind, data, o.at, o.now);
    const { stale, flagged, basis, marks } = this.warnings(actor, found, o);
    return {
      citation: own, space: entry.space, key: entry.key, kind: entry.kind, rev: rev.rev, title: rev.title, audience: rev.audience,
      tags: [...rev.tags], pinned: rev.pinned, data,
      valid: { from: from === MIN_TIME ? null : from, to: to === MAX_TIME ? null : to }, override: layer === OVERRIDE,
      trust: rev.human ? "human" : "machine", stale, verified_at: rev.verified_at,
      ...(entry.key !== asked ? { redirected_from: asked } : {}), citations, ...(unresolved ? { unresolved } : {}),
      ...(marks.length ? { marks } : {}), ...(flagged.length ? { flagged } : {}), ...(basis?.changed.length ? { basis_changed: basis.changed } : {}), ...(basis?.missing ? { basis_missing: true as const } : {}),
    };
  }
}
/** A fact as the text around it shows it. */
function factOf(f: Found & { old?: Held } | undefined): Fact | undefined {
  if (!f || f.period.rev.data.value === undefined) return undefined;
  const { data: d, audience } = f.period.rev;
  return { text: String(d.display ?? (d.unit ? `${d.value} ${d.unit}` : d.value)), audience, ...(f.old ? { old: f.old } : {}) };
}
/** Whether an old name may lead a reader on to what replaced it. */
const leadsOn = (old: Held | undefined, can: Set<string>) => !old?.periods.length || old.periods.some((p) => can.has(p.rev.audience));
/** The marks of a version that does not apply yet, and of one that will stop. */
export const starts = (from: string) => `from ${day(from)}`;
export const ends = (to: string | null) => `until ${to && day(to)}`;
/** A report may quote what its writer could read, so readers with less access do not hear of it. */
export const mayKnow = (schema: Schema, actor: Pick<Actor, "id" | "audience">, by: string, audience: string | null) =>
  by === actor.id || (audience ? schema.canRead(actor.audience, audience) : schema.readable(actor.audience).size === schema.audiences().length);
function lowerBound(list: string[], x: string): number { let a = 0, b = list.length; while (a < b) { const m = (a + b) >> 1; if ((list[m] ?? "") < x) a = m + 1; else b = m; } return a; }


const HEADLINE = new Set(["question", "phrasings", "term", "aliases", "topic", "subject", "attribute", "summary", "when"]);
const spaced = (key: string) => key.replace(/[._-]/g, " ");
/** The words that say what an entry is about, for comparing it with others of its kind. */
export function claimOf(kind: CompiledKind, key: string, title: string, data: Json): string {
  return [spaced(key), title, ...Object.keys(data).filter((f) => kind.fields[f]?.["x-akb-name"] || kind.identity.includes(f)).flatMap((f) => strings(data[f]))].join(" ");
}
/** The searchable text of one version, split by who may read it. */
export function docsOf(view: View, kind: CompiledKind, key: string, r: Rev): { audience: string; head: string; body: string }[] {
  const by = new Map<string, { head: string[]; body: string[] }>([[r.audience, { head: [r.title, spaced(key), ...r.tags], body: [] }]]);
  for (const [f, v] of Object.entries(r.data)) {
    if (kind.relations[f]) continue;
    const a = view.fieldAudience(kind, f, r.audience);
    const t = by.get(a) ?? { head: [r.title], body: [] };
    t[HEADLINE.has(f) ? "head" : "body"].push(...strings(v).map((s) => s.replace(REF, " ")));
    by.set(a, t);
  }
  return [...by].map(([audience, t]) => ({ audience, head: t.head.join(" | "), body: t.body.join("\n") }));
}

/** Resolve superseded matches before combining scores. Live and saved indexes must use the same cutoff. */
export function rankMatches(look: (ask: number) => Hit[], shown: (doc: number) => { doc: number; by: number } | null, want: number, alone: boolean) {
  for (let ask = alone ? want : want * RANK.slack; ; ask *= RANK.wider) {
    const hits = look(alone ? ask + 1 : ask), own: typeof hits = [], passed = new Map<number, number>();
    if (alone) {
      // Only the caller knows the keys that decide a tie. Never cut through one in document order.
      const next = hits.length > ask ? hits.pop() : undefined;
      if (next && next.score === hits.at(-1)?.score) continue;
      want = ask;
    }
    let floor = hits.length < ask ? 0 : hits.at(-1)?.score ?? 0;
    for (const h of hits) {
      const to = shown(h.doc);
      if (!to) continue;
      // They come best first, so nothing further down can pass one that speaks for itself.
      if (to.by === 1) { own.push(h); if (own.length === want) { floor = h.score; break; } }
      else if (!passed.has(to.doc)) passed.set(to.doc, h.score * to.by);
    }
    // A successor may still be passed by what the index has not said yet, so it counts from the lowest score seen.
    const sure = passed.size ? [...own.map((h) => { const score = Math.max(h.score, passed.get(h.doc) ?? 0); passed.delete(h.doc); return { doc: h.doc, score }; }), ...[...passed].map(([doc, score]) => ({ doc, score })).filter((h) => h.score >= floor)].sort((a, b) => b.score - a.score) : own;
    if (sure.length < want && floor && !alone) continue;
    return { more: floor > 0 || sure.length > want, hits: sure.slice(0, want) };
  }
}

type Slot = { entry: string; rev: string; audience: string; /** Set while the kernel holds its name, until the version ends: the audience of what its entry says now, "" before that starts. */ named?: string };
type Alike = { total: number; stopped: boolean; pairs: { entries: [string, string]; score: number }[] };
/**
 * Everything in force or scheduled, in memory with its search index. The event log says which entries each change
 * touched, so keeping up costs as much as the change and not as much as the knowledge base.
 */
export class Snapshot extends View {
  seq = 0; hash = ""; head = 0; version = NaN; checked = 0;
  kernel = new Kernel();
  #slots: (Slot | undefined)[] = [];
  #docs = new Map<string, number[]>(); #unnamed = new Set<string>();
  /** When the entries that will start or stop saying something next do so, the first of those moments, and the moment the names were last right for. */
  #turns = new Map<string, string>(); #turn = MAX_TIME; #named = "";
  #spaceIds = new Map<string, number>(); #entryIds = new Map<string, number>(); #entries: string[] = []; #kindIds: Map<string, number>; #audienceIds: Map<string, number>;
  #model: string | undefined;
  #edges: [string, Held, Rev][] | null = null; #alike = new Map<string, Alike>();
  /** Every moment at which some version starts, stops or becomes overdue, in order. Each is the time and the entry. */
  #turning: string[] | null = null;
  /** Versions that ended by this time are only in the database. Empty in a copy that holds them all. */
  floor = ""; #whole: boolean;
  /** No version starts or ends between `floor` and this. */
  #until = MAX_TIME;
  /** For each key, the entries that name it in a relation or show its value. And for each entry, those it took the place of. */
  #users = new Map<string, Set<string>>(); #before = new Map<string, Set<string>>();
  /** Each trigger field apart, since a field may be more private than its entry. */
  #triggers = new Triggers(); #triggered = new Map<string, { entry: string; audience: string }>();

  private constructor(schema: Schema, whole: boolean, model?: string) {
    super(schema);
    this.#whole = whole;
    this.#model = model;
    this.#kindIds = new Map([...schema.kinds.keys()].map((k, i) => [k, i]));
    this.#audienceIds = new Map(schema.audiences().map((a, i) => [a, i]));
  }
  static async load(db: Db, schema: Schema, now: string, whole: boolean, model?: string): Promise<Snapshot> {
    const s = new Snapshot(schema, whole, model);
    if (!whole) s.floor = cutoff(now);
    const [last] = await db.all("SELECT seq, hash FROM akb_event ORDER BY seq DESC LIMIT 1");
    if (last) { s.seq = last.seq; s.hash = last.hash; }
    s.head = (await db.all("SELECT seq FROM akb_event WHERE action IN ('changeset.published','changeset.undone','space.erased') ORDER BY seq DESC LIMIT 1"))[0]?.seq ?? 0;
    s.flags = await loadFlags(db);
    const held = await loadEntries(db, LATEST, "all", s.floor);
    s.#take(held, model ? await db.all("SELECT * FROM akb_vector WHERE model=?", [model]) : []);
    await s.recall(db, held);
    return s;
  }
  /** Whether a version has started or ended since the last look, so that a fresh copy would hold something else. */
  due(now: string) { return !this.#whole && cutoff(now) >= this.#until; }
  /** Applies changes made since the last look, by this process or another, and lets go of what is over. False means: load again from scratch. */
  async follow(db: Db, now: string): Promise<boolean> {
    for (;;) {
      const from = this.seq, before = this.floor, floor = this.#whole || cutoff(now) < before ? before : cutoff(now), events = await db.all("SELECT seq, action, details, hash FROM akb_event WHERE seq>=? ORDER BY seq", [from]);
      if (this.seq !== from || this.floor !== before) continue;
      // The change this copy stands on must still be there: a commit can fail, and a file can be swapped for a backup.
      if (from && events.shift()?.hash !== this.hash) return false;
      if (!events.length && floor < this.#until) { this.floor = floor; return true; }
      if (events.some((e) => e.action === "schema.changed" || e.action === "space.erased")) return false;
      const ids = floor < this.#until ? new Set<string>() : this.turned(before, floor);
      let head = 0;
      for (const e of events) {
        if (e.action !== "index.embedded" && e.action !== "changeset.published" && e.action !== "changeset.undone") continue;
        for (const id of parsed(e.details).entries ?? []) ids.add(id);
        if (e.action !== "index.embedded") head = e.seq;
      }
      const held = await loadEntries(db, LATEST, { ids: [...ids] }, floor), vectors: Tables["akb_vector"][] = [], flags = events.some((e) => e.action.startsWith("signal.")) ? await loadFlags(db) : undefined;
      if (this.#model) for (const part of chunks([...ids])) vectors.push(...await db.all(`SELECT v.* FROM akb_vector v JOIN akb_revision r ON r.id=v.revision_id WHERE v.model=? AND r.entry_id IN (${marks(part.length)})`, [this.#model, ...part]));
      await new View(this.schema, held, this).recall(db, held);
      // Another reader may have moved this copy forward while we waited for the database.
      if (this.seq !== from || this.floor !== before) continue;
      this.floor = floor;
      this.#take(held, vectors);
      if (flags) this.flags = flags;
      const last = events.at(-1);
      if (last) { this.seq = last.seq; this.hash = last.hash; }
      this.head = Math.max(this.head, head);
      return true;
    }
  }
  #spaceId(s: string) { let id = this.#spaceIds.get(s); if (id === undefined) this.#spaceIds.set(s, id = this.#spaceIds.size); return id; }
  #entryId(e: string) { let id = this.#entryIds.get(e); if (id === undefined) this.#entryIds.set(e, id = this.#entries.push(e) - 1); return id; }
  #take(entries: Held[], vectors: Tables["akb_vector"][]) {
    const docs: Doc[] = [], slots: Slot[] = [], gone: number[] = [];
    // A few moments are put in their place. After a larger change it is cheaper to sort them all again, when someone asks.
    if (entries.length > PART.sorted) this.#turning = null;
    const list = this.#turning, was = new Set(list ? this.#moments(entries.flatMap((e) => this.byId.get(e.id) ?? [])) : []), is = new Set(list ? this.#moments(entries) : []);
    if (list) { for (const t of was) if (!is.has(t)) list.splice(lowerBound(list, t), 1); for (const t of is) if (!was.has(t)) list.splice(lowerBound(list, t), 0, t); }
    for (const e of entries) {
      // What is over and has no successor to lead to is never found, so its words must not count in what is.
      const live = new Map(e.periods.flatMap((p) => p.to > this.floor || e.successor ? [[p.rev.id, p.rev]] : [])), kind = this.schema.kind(e.kind);
      for (const p of this.byId.get(e.id)?.periods ?? []) if (!live.has(p.rev.id)) { gone.push(...this.#docs.get(p.rev.id) ?? []); this.#docs.delete(p.rev.id); for (const f of kind.triggers) if (this.#triggered.delete(`${p.rev.id} ${f}`)) this.#triggers.remove(`${p.rev.id} ${f}`); }
      for (const r of live.values()) {
        if (this.#docs.has(r.id)) continue;
        this.#docs.set(r.id, []);
        for (const f of kind.triggers) if (r.data[f]) { this.#triggered.set(`${r.id} ${f}`, { entry: e.id, audience: this.fieldAudience(kind, f, r.audience) }); this.#triggers.add(`${r.id} ${f}`, triggersIn(r.data[f])); }
        for (const d of docsOf(this, kind, e.key, r)) {
          docs.push({ audience: must(this.#audienceIds.get(d.audience), "an audience"), space: this.#spaceId(e.space), kind: must(this.#kindIds.get(e.kind), "a kind"), head: d.head, body: d.body });
          slots.push({ entry: e.id, rev: r.id, audience: d.audience });
        }
      }
      const had = this.byId.get(e.id), add = (to: Map<string, Set<string>>, k: string) => { const u = to.get(k); if (u) u.add(e.id); else to.set(k, new Set([e.id])); };
      for (const p of had?.periods ?? []) for (const k of [...p.rev.refs, ...this.related(kind, p.rev.data)]) this.#users.get(k)?.delete(e.id);
      for (const p of e.periods) for (const k of [...p.rev.refs, ...this.related(kind, p.rev.data)]) add(this.#users, k);
      if (had?.successor) this.#before.get(had.successor)?.delete(e.id);
      if (e.successor) add(this.#before, e.successor);
      this.put(e);
      if (kind.expiresDays === null) this.#unnamed.add(e.id);
      if (e.periods.some((p) => p.rev.pinned)) this.pinned.add(e.id); else this.pinned.delete(e.id);
    }
    if (gone.length) { this.kernel.remove(gone); for (const g of gone) this.#slots[g] = undefined; }
    // In parts of a few megabytes, however large the entries are.
    for (let i = 0; i < docs.length;) {
      let end = i, size = 0;
      for (const d of docs.slice(i, i + PART.docs)) { if (end > i && size >= PART.text) break; size += d.head.length + d.body.length; end++; }
      this.kernel.add(docs.slice(i, end)).forEach((n, j) => { const s = must(slots[i + j], "a text"); this.#slots[n] = s; this.#docs.get(s.rev)?.push(n); });
      i = end;
    }
    for (const v of vectors) for (const n of this.#docs.get(v.revision_id) ?? []) if (this.#slots[n]?.audience === v.audience) this.kernel.setVector(n, unpack(v.vector));
    this.#edges = null; this.#alike.clear();
    // What is still to come is looked through again only once the first of it has come.
    const over = this.#until <= this.floor;
    if (over) this.#until = MAX_TIME;
    if (!this.#whole) for (const e of over ? this.byId.values() : entries) for (const p of e.periods) for (const t of [p.from, p.to]) if (t > this.floor && t < this.#until) this.#until = t;
  }
  /** Names are only needed to compare entries, which a program that just reads never does. A version that has ended competes with nothing, so its name goes. Gives the moment they are right for. */
  #name(at: string): string {
    // Callers that read the clock together may arrive in any order, so time only goes on here.
    const now = this.#named = at > this.#named ? at : this.#named;
    if (now >= this.#turn) for (const [id, turn] of this.#turns) if (turn <= now) this.#unnamed.add(id);
    if (!this.#unnamed.size) return now;
    this.#alike.clear();
    const docs: Parameters<Kernel["name"]>[0] = [];
    for (const id of this.#unnamed) {
      const e = this.#entry(id), standing = e.periods.filter((p) => p.to > now), several = e.periods.length > 1 ? new Set(standing.map((p) => p.rev)) : undefined, shown = this.inForce(e, now)?.rev.audience ?? "";
      for (const { rev: r } of e.periods) for (const doc of this.#docs.get(r.id) ?? []) {
        const { slot: s } = this.#of(doc), named = (several ? several.has(r) : standing.length) ? shown : undefined;
        if (s.audience !== r.audience || s.named === named) continue;
        s.named = named;
        docs.push({ doc, kind: must(this.#kindIds.get(e.kind), "a kind"), entry: this.#entryId(id), shown: this.#audienceIds.get(shown), claim: named === undefined ? "" : claimOf(this.schema.kind(e.kind), e.key, r.title, r.data) });
      }
      const next = standing.reduce((t, p) => { const at = p.from > now ? p.from : p.to; return at < t ? at : t; }, MAX_TIME);
      if (next < MAX_TIME) this.#turns.set(id, next); else this.#turns.delete(id);
    }
    this.#unnamed.clear();
    this.#turn = [...this.#turns.values()].reduce((a, b) => a < b ? a : b, MAX_TIME);
    for (const part of slices(docs, PART.docs)) this.kernel.name(part);
    return now;
  }
  /** The next moment something this caller may read starts or stops applying. */
  nextEdge(actor: Actor, spaces: string[], now: string): string | null {
    this.#edges ??= [...this.byId.values()].flatMap((e) => e.periods.flatMap((p) => [p.from, p.to].filter((t) => t !== MIN_TIME && t !== MAX_TIME).map((t): [string, Held, Rev] => [t, e, p.rev]))).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const can = this.schema.readable(actor.audience), sees = (e: Held, at: string) => { const p = this.inForce(e, at); return !!p && can.has(p.rev.audience); };
    // One they may not read counts only where it takes the place of one they do, or gives it back.
    return this.#edges.find(([t, e, r]) => t > now && (spaces.includes(e.space) || e.space === MAIN) && (can.has(r.audience) || sees(e, t) || sees(e, new Date(Date.parse(t) - 1).toISOString())))?.[0] ?? null;
  }
  /** Removed text leaves gaps behind. Once they outweigh what is held, loading again is cheaper. */
  get worn() { return this.#slots.length > WORN.places && this.#slots.length > this.#docs.size * WORN.share; }

  /** Versions in force whose own trigger fits what the caller is doing. */
  #fitting(can: Set<string>, spaces: string[], s: Situation, at: string, kind?: string) {
    const best = new Map<string, { weight: number; matched: string[] }>();
    for (const [id, m] of this.#triggers.match(s, (x) => {
      const t = must(this.#triggered.get(x), "a trigger"), e = this.#entry(t.entry), rev = this.inForce(e, at)?.rev;
      return can.has(t.audience) && !!rev && can.has(rev.audience) && x.startsWith(rev.id) && spaces.includes(e.space) && (!kind || e.kind === kind);
    })) { const rev = id.slice(0, id.indexOf(" ")), had = best.get(rev); if (!had || had.weight < m.weight) best.set(rev, m); }
    return best;
  }

  #scope(can: Set<string>, spaces: string[]) { return { audiences: [...can].flatMap((a) => this.#audienceIds.get(a) ?? []), spaces: spaces.flatMap((s) => this.#spaceIds.get(s) ?? []) }; }
  /**
   * Words, misspellings and (given vectors) meaning, over what is in force at `at`. Other wordings and a situation add to
   * that without drowning the question: their words count for less, and an entry whose trigger fits is lifted.
   * `vectors` holds the question first, then its other wordings.
   */
  search(actor: Actor, spaces: string[], query: string, o: { at: string; now: string; kind?: string; limit?: number; also?: string[]; vectors?: Float32Array[]; situation?: Situation; spaceFirst?: boolean; prefixes?: boolean }): SearchHit[] {
    const can = this.schema.readable(actor.audience), limit = count(o.limit, PAGE.search);
    const scope = this.#scope(can, spaces), grouped = o.spaceFirst && spaces.length > 1;
    const doing = o.situation ? wordsOf(o.situation) : "", fitting = o.situation ? this.#fitting(can, spaces, o.situation, o.at, o.kind) : new Map<string, { weight: number; matched: string[] }>();
    const heirs = new Map<string, { doc: number; by: number } | null>();
    // One list adds up with nothing, so the first that fill the answer will do.
    const alone = !doing && !fitting.size && !o.also?.length && !o.vectors?.length;
    for (let want = Math.max(limit * RANK.spare + RANK.extra, o.also?.length ? RANK.deep : 0, grouped ? this.#slots.length + 1 : 0); ; want *= RANK.wider) {
      let more = false;
      const deep = (look: (ask: number) => Hit[]) => {
        const ranked = rankMatches(look, doc => this.#shown(doc, o.at, can, heirs, o.kind), want, alone);
        more ||= ranked.more;
        return ranked.hits;
      };
      const words = (q: string, prefixes: boolean) => deep(ask => this.kernel.search(q, scope, ask, prefixes));
      const near = (o.vectors ?? []).map(v => deep(ask => this.kernel.nearest(v, scope, ask, RANK.nearest)));
      const asked = (prefixes: boolean) => added([query, ...o.also ?? []].map(q => words(q, prefixes)));
      // A prefix can suggest an entry without establishing that a missing word is known.
      const text = doing || fitting.size ? this.#weigh(asked(false), doing ? words(doing, false) : [], fitting) : asked(alone && !!o.prefixes);
      const lists = [text, ...(near.length ? [added(near)] : [])];
      // A guessed word in any phrasing must not displace an answer from another source.
      if (o.prefixes && !alone && lists.every(l => !l.length)) lists[0] = asked(true);
      const score = new Map<number, number>();
      // Two methods are merged by rank: agreement beats a high score in one.
      const [list] = lists;
      if (list && lists.length === 1) for (const h of list) score.set(h.doc, h.score);
      // Equal scores share a place, or the order in which entries were loaded would show.
      else for (const l of lists) { let at = 0, last = Infinity; l.forEach((h, i) => { if (h.score !== last) { at = i; last = h.score; } score.set(h.doc, (score.get(h.doc) ?? 0) + 1 / (RANK.places + at)); }); }
      const out: SearchHit[] = [], keys = new Set<string>();
      const keyOf = (doc: number) => this.#of(doc).entry.key;
      // A weak project match can precede even the strongest shared match. Use the space of the resolved key.
      const order = new Map<number, number>();
      if (grouped) for (const doc of score.keys()) {
        const best = this.resolve(spaces, keyOf(doc), o.at);
        if (best) order.set(doc, spaces.indexOf(best.entry.space));
      }
      // Ties go by key, so two copies of one knowledge base always answer alike.
      for (const [doc, s] of [...score].sort((a, b) => (grouped ? (order.get(a[0]) ?? 0) - (order.get(b[0]) ?? 0) : 0) || b[1] - a[1] || (keyOf(a[0]) < keyOf(b[0]) ? -1 : 1))) {
        const { slot, entry } = this.#of(doc);
        if (keys.has(entry.key)) continue;
        keys.add(entry.key);
        // A nearer space may override this key even if only the main version matched.
        const best = this.resolve(spaces, entry.key, o.at);
        if (!best || !this.may(actor, best, o.at, o.now)) continue;
        out.push(this.hit(actor, best, o, s, entry, fitting.get(slot.rev)?.matched));
        if (out.length >= limit) return out;
      }
      if (!more) return out;
    }
  }
  #entry(id: string): Held { return must(this.byId.get(id), "an entry"); }
  /** What a text in the search index belongs to. */
  #of(doc: number) { const slot = must(this.#slots[doc], "a text"); return { slot, entry: this.#entry(slot.entry) }; }
  /** The first text of a version, which holds its title. */
  #first(rev: string): number { return must(this.#docs.get(rev)?.[0], "a text"); }
  /** Where a match counts: its own document while its version is in force, its successor's once it was replaced, or nowhere. */
  #shown(doc: number, at: string, can: Set<string>, heirs: Map<string, { doc: number; by: number } | null>, only?: string): { doc: number; by: number } | null {
    const { slot, entry } = this.#of(doc), now = this.inForce(entry, at)?.rev;
    if (now) return now.id === slot.rev && can.has(now.audience) && (!only || entry.kind === only) ? { doc, by: 1 } : null;
    if (!entry.successor) return null;
    let heir = heirs.get(slot.rev);
    if (heir === undefined) {
      const to = this.heir(entry, slot.rev, at, can);
      heir = to && can.has(to.period.rev.audience) && (!only || to.entry.kind === only) ? { doc: this.#first(to.period.rev.id), by: RANK.heir } : null;
      heirs.set(slot.rev, heir);
    }
    return heir;
  }
  #weigh(asked: { doc: number; score: number }[], around: { doc: number; score: number }[], fitting: Map<string, { weight: number }>) {
    const score = new Map(asked.map((h) => [h.doc, h.score])), add = (doc: number, s: number) => score.set(doc, (score.get(doc) ?? 0) + s);
    // Measured against the best answer to the question, so a situation joins the good answers and does not replace them.
    const best = asked[0]?.score, unit = best || around[0]?.score || 1, most = best ? best * RANK.mostAround / (around[0]?.score || 1) : Infinity;
    for (const h of around) add(h.doc, h.score * Math.min(RANK.around, most));
    for (const [rev, m] of fitting) add(this.#first(rev), (best ? Math.min(m.weight, 1) : m.weight) * unit * RANK.fits);
    return [...score].map(([doc, s]) => ({ doc, score: s })).sort((a, b) => b.score - a.score);
  }
  /** The version a name belongs to, if this caller may read it and it is in force or still to come. */
  #stands(doc: number, can: Set<string>, now: string): Found | undefined {
    const { slot, entry } = this.#of(doc), period = can.has(slot.audience) ? entry.periods.find((p) => p.rev.id === slot.rev && p.to > now) : undefined;
    return period && { entry, period };
  }
  /** Existing entries of this kind that read like the same thing to this caller, closest first, each once. `spaces` are those it reads, for telling common words from rare ones. */
  lookalikes(can: Set<string>, spaces: string[], space: string, kind: CompiledKind, claim: string, value: JsonValue | undefined, at: string): { entry: Held; rev: Rev; score: number }[] {
    const id = this.#spaceIds.get(space), found = new Map<string, { entry: Held; rev: Rev; score: number }>();
    if (id === undefined) return [];
    const now = this.#name(at);
    for (const { doc, score } of this.kernel.lookalikes(this.#scope(can, spaces.includes(space) ? spaces : [...spaces, space]), id, must(this.#kindIds.get(kind.name), "a kind"), claim, kind.inline && value !== undefined ? SAME_VALUE : ALIKE)) {
      const f = this.#stands(doc, can, now);
      if (f && !found.has(f.entry.id) && (score >= ALIKE || f.period.rev.data.value === value)) found.set(f.entry.id, { entry: f.entry, rev: f.period.rev, score });
    }
    return [...found.values()];
  }
  /** Who names each of these entries, in a version that applies now or later, by its own key or one it replaced. */
  naming(ids: Set<string>): { user: string; key: string; on: Held }[] {
    const out: { user: string; key: string; on: Held }[] = [];
    for (const id of ids) for (const on of [this.byId.get(id) ?? []].flat()) for (const key of this.#names(on)) for (const user of this.#users.get(key) ?? []) {
      const u = this.#entry(user), kind = this.schema.kind(u.kind);
      if (u.periods.some((p) => this.related(kind, p.rev.data).includes(key)) && around(u.space).some((s) => [...this.line(s, key)].includes(on))) out.push({ user, key, on });
    }
    return out;
  }
  /** Entries whose version in force names this one, by its own key or one it replaced, in a field this caller may read. */
  users(e: Held, at: string, actor: Actor): Found[] {
    const out: Found[] = [];
    for (const key of this.#names(e)) for (const id of this.#users.get(key) ?? []) {
      const entry = this.#entry(id), period = this.inForce(entry, at);
      if (!period || this.seen(actor, around(entry.space), key, at)?.entry !== e) continue;
      const kind = this.schema.kind(entry.kind);
      if (this.related(kind, this.visible(kind, period.rev.data, period.rev.audience, actor.audience)).includes(key) && !out.some((f) => f.entry === entry)) out.push({ entry, period });
    }
    return out;
  }
  /** Its own key, and those of all it took the place of. */
  #names(e: Held): Set<string> {
    const out = new Set<string>(), seen = new Set([e.id]);
    for (const id of seen) { out.add(this.#entry(id).key); for (const b of this.#before.get(id) ?? []) seen.add(b); }
    return out;
  }
  /** Entries that a change to one of these may make read differently, each with those of them it `needs`. */
  touched(ids: Set<string>, at: string): Map<string, string[]> {
    const named = (list: Iterable<string>) => new Set([...list].flatMap((id) => { const e = this.byId.get(id); return e ? [...this.#names(e)].flatMap((k) => [...this.#users.get(k) ?? []]) : []; })), near = named(ids), out = new Map<string, string[]>();
    // What rests on it is marked, and so is the text that shows what is marked.
    for (const id of new Set([...near, ...named(near)])) { const by = [...this.needs(this.#entry(id), at)].flatMap((x) => ids.has(x.id) ? [x.id] : []); if (by.length) out.set(id, by); }
    return out;
  }
  /** Entries in force that rest on something which has changed since. */
  shaken(actor: Actor, spaces: string[], at: string): { entry: string; changed: string[] }[] {
    const ids = new Set([...this.#users.values()].flatMap((s) => [...s])), can = this.schema.readable(actor.audience), out = [];
    for (const id of ids) {
      const e = this.#entry(id), p = spaces.includes(e.space) ? this.inForce(e, at) : undefined;
      if (!p || !can.has(p.rev.audience)) continue;
      const { changed } = this.basis(e, p.rev, at, actor);
      if (changed.length) out.push({ entry: cite(e.space, e.key, p.rev.rev), changed });
    }
    return out.sort((a, b) => (a.entry < b.entry ? -1 : 1));
  }
  /** Entries of which some version started, stopped or became overdue between two times. */
  turned(from: string, to: string): Set<string> {
    const list = this.#turning ??= this.#moments(this.byId.values()).sort(), after = (t: string) => lowerBound(list, `${t}~`);
    return new Set(list.slice(after(from), after(to)).map((t) => t.slice(t.indexOf(" ") + 1)));
  }
  #moments(entries: Iterable<Held>): string[] {
    return [...entries].flatMap((e) => this.turns([e]).filter((t) => t !== MIN_TIME && t !== MAX_TIME).map((at) => `${at} ${e.id}`));
  }
  /** The closest pairs of entries that read alike to this caller, and how many there are: at least that many if the search `stopped` early. */
  competing(can: Set<string>, spaces: string[], at: string): Alike {
    const now = this.#name(at), caller = JSON.stringify([[...can], spaces]), known = this.#alike.get(caller);
    if (known) return known;
    const { pairs, ...found } = this.kernel.competing(this.#scope(can, spaces), ALIKE, MOST.pairs);
    // Ties go by name, so two copies of one knowledge base always answer alike. Each name gets its place first, since many pairs may share a few names.
    const named = [...new Set(pairs.flatMap(([a, b]) => [a, b]))].map((n) => { const e = this.#entry(must(this.#entries[n], "an entry")); return { n, name: `${e.space}/${e.key}`, cited: cite(e.space, e.key, must(this.inForce(e, now), "a version in force").rev.rev) }; }).sort((a, b) => (a.name < b.name ? -1 : 1)), place = new Map(named.map((x, i) => [x.n, i]));
    const top = pairs.map(([x, y, score]) => { const a = must(place.get(x), "a place"), b = must(place.get(y), "a place"); return { score, at: Math.min(a, b) * named.length + Math.max(a, b) }; }).sort((a, b) => b.score - a.score || a.at - b.at).slice(0, MOST.pairs);
    const alike: Alike = { ...found, pairs: top.map(({ score, at }) => ({ entries: [must(named[Math.floor(at / named.length)], "an entry").cited, must(named[at % named.length], "an entry").cited], score })) };
    this.#alike.set(caller, alike);
    return alike;
  }
  #wakes(e: Held): number {
    const kind = this.schema.kind(e.kind);
    return Math.min(...e.periods.map(({ rev: r, to }) => Math.min(
      !r.human && r.audience === PUBLIC ? 0 : Infinity, Date.parse(r.recorded_at) + UNUSED_DAYS * DAY_MS,
      kind.reviewDays === null ? Infinity : Date.parse(r.verified_at) + kind.reviewDays * DAY_MS,
      to === MAX_TIME || kind.expiresDays ? Infinity : Date.parse(to) - ENDING_DAYS * DAY_MS)));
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
  const [only, other] = lists;
  if (only && !other) return only;
  const score = new Map<number, number>();
  lists.forEach((l, i) => { for (const h of l) score.set(h.doc, (score.get(h.doc) ?? 0) + h.score * (i ? RANK.also : 1)); });
  return [...score].map(([doc, s]) => ({ doc, score: s })).sort((a, b) => b.score - a.score);
}

export function snippet(data: Json): string { const s = String(data.answer ?? data.statement ?? data.value ?? data.definition ?? data.decision ?? data.text ?? strings(data).join(" ")); return s.length > MOST.snippet ? `${start(s, MOST.snippet - 1)}…` : s; }
/** A vector as text. */
export const pack = (v: ArrayLike<number>) => Buffer.from(Float32Array.from(v).buffer).toString("base64");
const unpack = (s: string) => { const b = Buffer.from(s, "base64"); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };

/** What makes two entries the same thing, as one comparable text; null when the kind has no identity or a part is missing. */
export function identityOf(kind: CompiledKind, key: string, data: Json): string | null {
  if (!kind.identity.length) return null;
  // Symbols that carry meaning ("C" and "C++") must survive the folding.
  const norm = (v: JsonValue | undefined) => { const s = (typeof v === "string" ? v : canonical(v)).replace(/\+/g, " plus ").replace(/#/g, " sharp "); return topicOf(s) || s; };
  const cut = key.lastIndexOf("."), implied: Json = { subject: spaced(key.slice(0, Math.max(cut, 0))), attribute: spaced(key.slice(cut + 1)) };
  const parts = kind.identity.map((f) => data[f] ?? (kind.inline ? implied[f] : undefined));
  return parts.some((p) => p === undefined) ? null : JSON.stringify([kind.name, ...parts.map(norm)]);
}
