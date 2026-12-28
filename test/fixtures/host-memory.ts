// A host's memory and documents, carried from its own SQLite store into an AKB row by row and proved equal afterwards.
// The host owns this schema and plan. The library knows nothing of them, and the source is only ever read.
import { DatabaseSync } from "node:sqlite";
import { defineSchema, importRecords, type Actor, type Akb, type MigrationRecord } from "../../src/index.ts";
import { digest as digestOf, sha256 } from "../../src/util.ts";

export const GLOBAL_SPACE = "shared:host", BATCH = 250;
/** Leaves room for the rest of an entry under the library's limit of 1,000,000 characters. */
export const MOST_ORIGIN = 800_000;

/** Proposed and unverified rows are never told as accepted ones. */
export const STANDINGS = ["proposed", "accepted", "superseded", "invalidated", "unverified"] as const;
const text = { type: "string" }, origin = { type: "string", "x-akb-audience": "restricted", description: "The source row, cell by cell, with its identity" };
const row = (description: string) => ({
  description, spaces: ["project", "shared"], required: ["text", "standing", "origin"],
  fields: { text, standing: { enum: [...STANDINGS] }, origin },
});
export const HOST_SCHEMA = defineSchema({
  name: "host-memory", version: "1.0.0", extends: "akb-core",
  // Collaborators read internal. What one owner's agents noted for themselves needs one step more, and source rows two.
  audiences: { personal: { includes: ["internal"] }, restricted: { includes: ["internal", "personal"] } },
  spaces: { shared: { description: "What one owner's agents know in every project" } },
  kinds: {
    memory_decision: row("A decision as the host recorded it, proposals included"),
    memory_pattern: row("A pattern as the host recorded it"),
    memory_learning: row("A learning as the host recorded it"),
    memory_observation: row("An observation that does not expire"),
    memory_note: row("Any other authored text of the host"),
    memory_document: row("One version of a document. Its bytes stay in the host's blob store under the digest in the source row"),
    memory_node: row("A point of the host's graph that has no other row"),
    memory_edge: {
      description: "A directed, typed tie. Each end is an entry here, or the name of something the host keeps elsewhere",
      spaces: ["project", "shared"], required: ["edge", "live", "origin"],
      // The library itself leaves out an end that the reader may not know, also when it was closed after the import.
      fields: { edge: text, live: { type: "boolean" }, from: { "x-akb-relation": "link" }, to: { "x-akb-relation": "link" }, from_outside: text, to_outside: text, origin },
    },
  },
});

type Cell = string | null;
export type Row = { [column: string]: Cell };
/** Which source row: the scope and table are part of the name, since ids repeat across stores. */
export type Identity = { scope: string; table: string; id: string[] };
/** Who may read a row, from most to least open. */
export const LEVELS = ["internal", "personal", "restricted"] as const;
export type Level = typeof LEVELS[number];
const strictest = (...all: Level[]) => LEVELS[Math.max(...all.map((a) => LEVELS.indexOf(a)))]!;
/** An end of a tie: a source row by table and id, or something outside with who may know of it. */
export type End = { table: string; id: string; /** The column the id stands in, when it is not the key. */ by?: string } | { outside: string; level: Level };
type Kind = "memory_node" | "memory_decision" | "memory_pattern" | "memory_learning" | "memory_observation" | "memory_note" | "memory_document";
/** The kinds above, as types. */
export type HostKinds = Record<Kind, { text: string; standing: typeof STANDINGS[number]; origin: string }> &
  { memory_edge: { edge: string; live: boolean; from?: string[]; to?: string[]; from_outside?: string; to_outside?: string; origin: string } };
export type TablePlan =
  | { as: "entry"; kind: Kind; key: string[]; says: string[]; from: string; to?: string; successor?: string; /** The column a successor is named by, when it is not the key. */ successorBy?: string; standing?: (r: Row) => string | undefined;
      level: Level; /** Rows that need more than their table does. */ closed?: (r: Row) => boolean; /** Another row this one repeats something of. It is never more open than that one. */ about?: (r: Row) => End | undefined }
  | { as: "edge"; key: string[]; from: (r: Row) => End; to: (r: Row) => End; edge: (r: Row) => string; at?: string; level: Level; /** False for a tie the host has ended but keeps. */ live?: (r: Row) => boolean }
  | { as: "held"; key: string[]; why: string };
export type Plan = Record<string, TablePlan>;
export type Carried = { identity: Identity; digest: string; origin: string; row: Row; plan: TablePlan };
export type Finding = { row: string; what: string };
export type Snapshot = { scope: string; rows: Carried[]; tables: Record<string, { rows: number; digest: string; as: "entry" | "edge" | "held"; why?: string }>; unplanned: string[]; digest: string };

const name = (s: string) => '"' + s.replaceAll('"', '""') + '"';
/** Only ASCII, and no brace or bracket inside a string, so stored text never reads as an embedded fact or a mark, and no normalization can change it. */
const quoted = (s: string) => JSON.stringify(s).replace(/[{[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
const encoded = (id: Identity, cells: Row) => "{\"scope\":" + quoted(id.scope) + ",\"table\":" + quoted(id.table) + ",\"id\":[" + id.id.map(quoted).join(",") + "],\"cells\":{" +
  Object.keys(cells).sort().map((c) => quoted(c) + ":" + (cells[c] === null ? "null" : quoted(cells[c]!))).join(",") + "}}";
/** Letters only: a key never carries a version, and digits of a hash can look like one. */
const lettered = (s: string) => sha256(s).slice(0, 40).replace(/[0-9]/g, (d) => String.fromCharCode(103 + Number(d)));
export const identityText = ({ scope, table, id }: Identity) => [scope, table, ...id].map((p) => encodeURIComponent(p.toWellFormed())).join("/");
export const keyOf = (id: Identity, kind: string) => kind.replace("memory_", "") + "." + lettered(identityText(id));
export const spaceOf = (scope: string) => scope === "global" ? GLOBAL_SPACE : "project:" + lettered(scope);

/** A cell keeps its storage class. Integers and reals are text, so none is rounded. Text that is not clean UTF-8 is kept as bytes. */
function cell(type: string, value: unknown, bytes: unknown): Cell {
  if (type === "null") return null;
  if (type === "integer") return "i" + String(value);
  if (type === "real") return "r" + (Object.is(value, -0) ? "-0" : String(value));
  const raw = Buffer.from(bytes as Uint8Array ?? []);
  if (type === "blob") return "b" + raw.toString("base64");
  const s = String(value);
  return Buffer.from(s, "utf8").equals(raw) ? "t" + s : "x" + raw.toString("base64");
}
/** What a cell says, for people and search. The exact cell is in the origin. */
export const plain = (c: Cell | undefined) => c == null ? "" : c[0] === "x" ? Buffer.from(c.slice(1), "base64").toString("utf8") : c.slice(1);

/** Everything the store holds in tables of these names, from one read transaction. A table the plan does not know is reported, never skipped. */
export function readStore(path: string, scope: string, plan: Plan, mine: RegExp): Snapshot {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("BEGIN");
    const found = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => String(r.name)).filter((t) => mine.test(t));
    const out: Snapshot = { scope, rows: [], tables: {}, unplanned: found.filter((t) => !Object.hasOwn(plan, t)), digest: "" };
    for (const t of found) {
      const how = plan[t];
      if (!how) continue;
      const columns = db.prepare("SELECT name FROM pragma_table_xinfo(?) WHERE hidden<>1 ORDER BY cid").all(t).map((r) => String(r.name));
      // The table's own key, unless the plan names one.
      const own = db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk>0 ORDER BY pk").all(t).map((r) => String(r.name)), key = how.key.length ? how.key : own;
      if (!key.length) throw new Error(t + " has no key, so its rows cannot be told apart");
      const read = db.prepare("SELECT " + columns.map((c, i) => "typeof(" + name(c) + ") AS t" + i + ", " + name(c) + " AS v" + i + ", CAST(" + name(c) + " AS BLOB) AS b" + i).join(", ") + " FROM " + name(t));
      read.setReadBigInts(true);
      const digests: string[] = [];
      for (const r of read.iterate()) {
        const cells: Row = {};
        columns.forEach((c, i) => { cells[c] = cell(String(r["t" + i]), r["v" + i], r["b" + i]); });
        const identity = { scope, table: t, id: key.map((k) => { if (!(k in cells)) throw new Error(t + " has no column " + k); return cells[k] ?? "n"; }) };
        const origin = encoded(identity, cells), digest = sha256(origin);
        digests.push(digest);
        out.rows.push({ identity, digest, origin, row: cells, plan: how });
      }
      out.tables[t] = { rows: digests.length, digest: sha256(digests.sort().join("\n")), as: how.as, ...(how.as === "held" ? { why: how.why } : {}) };
    }
    out.digest = digestOf({ scope, tables: out.tables });
    db.exec("COMMIT");
    return out;
  } finally { db.close(); }
}

/** A stored moment as an instant: SQLite's own form is UTC without saying so, and integers are milliseconds. Undefined when it is no date. */
export function instant(c: Cell | undefined): string | undefined {
  const s = plain(c);
  if (!s) return undefined;
  const d = c![0] === "i" ? new Date(Number(s)) : new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s) ? s.replace(" ", "T") + "Z" : s);
  return Number.isNaN(d.getTime()) || d.getUTCFullYear() < 1970 || d.getUTCFullYear() > 9000 ? undefined : d.toISOString();
}
const readable = (s: string) => s.replaceAll("\0", " ").replaceAll("{{", "{ {").replace(/\[(?=unavailable)/g, "(");

export type Prepared = { batches: { name: string; records: MigrationRecord<any>[] }[]; findings: Finding[]; held: Carried[]; expected: Map<string, Carried> };

/** Turns a snapshot into import batches. Replacements come before what replaced them, in one batch. */
export function prepare(snap: Snapshot): Prepared {
  const findings: Finding[] = [], held: Carried[] = [], expected = new Map<string, Carried>();
  const at = new Map(snap.rows.map((r) => [identityText(r.identity), r]));
  const records = new Map<string, MigrationRecord<any>>(), space = spaceOf(snap.scope);
  // A tie is as private as its more private end. An end that should be here and is not may have been private, so only whoever sees everything is told.
  const others = new Map<string, Map<string, Carried>>();
  const where = (e: End) => {
    if ("outside" in e) return undefined;
    if (!e.by) return at.get(identityText({ scope: snap.scope, table: e.table, id: [e.id] }));
    const { by } = e, name = e.table + " " + by;
    let index = others.get(name);
    if (!index) others.set(name, index = new Map(snap.rows.flatMap((r) => { const c = r.row[by]; return r.identity.table === e.table && c != null ? [[c, r] as const] : []; })));
    return index.get(e.id);
  };
  const audience = (r: Carried, deep = 0): Level => {
    if (r.plan.as !== "entry") return "restricted";
    if (r.plan.closed?.(r.row)) return "restricted";
    const about = r.plan.about?.(r.row);
    return about && deep < 3 ? strictest(r.plan.level, endLevel(about, deep + 1)) : r.plan.level;
  };
  const endLevel = (e: End, deep = 0): Level => { if ("outside" in e) return e.level; const r = where(e); return r ? audience(r, deep) : "restricted"; };
  /** When the source says a row stopped being true. */
  const over = (r: Carried) => r.plan.as === "entry" && r.plan.to ? instant(r.row[r.plan.to]) : undefined;
  const next = new Map<string, string>();
  for (const r of snap.rows) {
    if (r.plan.as !== "entry" || !r.plan.successor) continue;
    const to = r.row[r.plan.successor];
    if (to == null) continue;
    const me = identityText(r.identity), other = where({ table: r.identity.table, id: to, by: r.plan.successorBy });
    if (!other) findings.push({ row: me, what: "names a successor that does not exist" });
    else next.set(me, identityText(other.identity));
  }
  for (const start of [...next.keys()]) {
    const seen = new Set<string>();
    for (let k: string | undefined = start; k; k = next.get(k)) {
      if (seen.has(k)) { for (const one of seen) if (next.delete(one)) findings.push({ row: one, what: "is in a circle of successors, so each stands alone" }); break; }
      seen.add(k);
    }
  }
  const replaces = new Map<string, string[]>();
  for (const [old, heir] of next) {
    const a = at.get(old)!, b = at.get(heir)!;
    const from = (r: Carried) => r.plan.as === "entry" ? instant(r.row[r.plan.from]) : undefined;
    if (!from(a) || !from(b) || from(a)! >= from(b)!) { findings.push({ row: old, what: "was replaced by something no newer, so the tie is kept in its source row only" }); next.delete(old); continue; }
    if (LEVELS.indexOf(audience(a)) > LEVELS.indexOf(audience(b))) { findings.push({ row: old, what: "is more private than its successor, so the tie is kept in its source row only" }); next.delete(old); continue; }
    replaces.set(heir, [...replaces.get(heir) ?? [], old]);
  }
  for (const r of snap.rows) {
    const me = identityText(r.identity), p = r.plan;
    if (p.as === "held") { held.push(r); continue; }
    if (r.origin.length > MOST_ORIGIN) { held.push(r); findings.push({ row: me, what: "is too large for one entry and stays with the host" }); continue; }
    const kind = p.as === "edge" ? "memory_edge" : p.kind, key = keyOf(r.identity, kind), evidence = [{ type: "system" as const, ref: me }];
    expected.set(key, r);
    if (p.as === "edge") {
      const from = p.from(r.row), to = p.to(r.row);
      // A link needs an end that is in force. What the source ended keeps its name, for whoever sees everything: a name in text cannot be closed later.
      const past = (e: End) => { const x = where(e); return x !== undefined && over(x) !== undefined && !next.has(identityText(x.identity)); };
      const side = (e: End) => { const x = where(e); return x && x.plan.as === "entry" && x.origin.length <= MOST_ORIGIN && !past(e) ? keyOf(x.identity, x.plan.kind) : undefined; };
      const level = (e: End) => "outside" in e || side(e) ? endLevel(e) : "restricted";
      const told = (e: End) => "outside" in e ? e.outside : identityText({ scope: snap.scope, table: e.table, id: [...e.by ? [e.by] : [], e.id] }), a = side(from), b = side(to);
      for (const e of [from, to]) if (!("outside" in e) && !side(e)) findings.push({ row: me, what: !where(e) ? "has an end that does not exist" : past(e) ? "has an end that is over, so only its name is kept" : "has an end that stays with the host" });
      records.set(me, { id: sha256(me), date: (p.at && instant(r.row[p.at])) || "1970-01-01", sources: evidence, entry: { key, space, kind, title: "Tie", audience: strictest(p.level, level(from), level(to)),
        data: { edge: p.edge(r.row), live: p.live?.(r.row) ?? true, ...(a ? { from: [a] } : { from_outside: readable(told(from)) }), ...(b ? { to: [b] } : { to_outside: readable(told(to)) }), origin: r.origin } } });
      continue;
    }
    const said = p.says.map((c) => plain(r.row[c])).filter(Boolean).map(readable).join("\n\n"), from = instant(r.row[p.from]), ended = over(r);
    if (!from) findings.push({ row: me, what: "has no readable start date" });
    if (p.to && r.row[p.to] != null && !ended) findings.push({ row: me, what: "has an end date that is no date" });
    const starts = from ?? "1970-01-01T00:00:00.000Z", until = ended && !next.has(me) ? ended > starts ? ended : new Date(Date.parse(starts) + 1).toISOString() : undefined;
    const says = p.standing?.(r.row), known = STANDINGS.find((x) => x === says), standing = next.has(me) ? "superseded" : ended ? "invalidated" : known ?? "unverified";
    if (says !== undefined && !known) findings.push({ row: me, what: "has a standing nobody knows, so it counts as unverified" });
    records.set(me, { id: sha256(me), date: starts, sources: evidence, ...(replaces.has(me) ? { replaces: replaces.get(me)!.map((o) => sha256(o)) } : {}),
      entry: { key, space, kind, title: kind.replace("memory_", "Host "), audience: audience(r), ...(until ? { valid: { to: until } } : {}), data: { text: said || "(empty)", standing, origin: r.origin } } });
  }
  // Chains stay whole. The rest is cut into parts of a fixed order, so the same source always gives the same batches.
  const root = (k: string): string => next.has(k) ? root(next.get(k)!) : k, groups = new Map<string, string[]>();
  for (const k of [...records.keys()].sort()) groups.set(root(k), [...groups.get(root(k)) ?? [], k]);
  const depth = (k: string): number => next.has(k) ? 1 + depth(next.get(k)!) : 0;
  const batches: Prepared["batches"] = [];
  let part: MigrationRecord<any>[] = [];
  const close = () => { if (part.length) batches.push({ name: "host-" + digestOf([snap.scope, snap.digest, batches.length]), records: part }); part = []; };
  const tie = (group: string[]) => records.get(group[0]!)!.entry.kind === "memory_edge" ? 1 : 0;
  for (const group of [...groups.values()].sort((a, b) => tie(a) - tie(b))) {
    if (part.length && part.length + group.length > BATCH) close();
    part.push(...group.sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : 1)).map((k) => records.get(k)!));
  }
  close();
  // Ends come before the ties that name them.
  return { batches, findings, held, expected };
}

export type Receipt = { run: string; ids: string[]; repeated: number; pending: number };
/** Previews and applies every batch. Stopped halfway, the same call again goes on where it stopped. */
export async function carry(kb: Akb<any>, actor: Actor, snap: Snapshot, stop?: (batch: number) => void): Promise<{ receipts: Receipt[]; findings: Finding[]; held: Carried[] }> {
  if (snap.unplanned.length) throw new Error("no plan for " + snap.unplanned.join(", ") + "; nothing was carried");
  const { batches, findings, held } = prepare(snap), receipts: Receipt[] = [];
  for (const [i, b] of batches.entries()) {
    stop?.(i);
    let r = await importRecords(kb, actor, b.name, b.records);
    if (!r.results) r = await importRecords(kb, actor, b.name, b.records, { apply: r.digest });
    receipts.push({ run: r.run, ids: r.results!.map((x) => x.id), repeated: r.results!.filter((x) => x.repeated).length, pending: r.results!.filter((x) => x.status !== "published").length });
  }
  return { receipts, findings, held };
}

export type Proof = { tables: Record<string, { source: number; carried: number; held: number; digest: string; equal: boolean }>; missing: string[]; changed: string[]; extra: string[] };
/** Reads every carried row back out of the AKB and compares it, cell for cell, with a fresh read of the source. */
export async function prove(kb: Akb<any>, actor: Actor, snap: Snapshot): Promise<Proof> {
  const { expected, held } = prepare(snap), space = spaceOf(snap.scope), out: Proof = { tables: {}, missing: [], changed: [], extra: [] };
  const back = new Map<string, string[]>(Object.keys(snap.tables).map((t) => [t, []]));
  for (const [key, r] of expected) {
    const first = (await kb.history(actor, key, { space })).at(-1), origin = first?.data.origin;
    if (typeof origin !== "string") out.missing.push(identityText(r.identity));
    else { if (origin !== r.origin) out.changed.push(identityText(r.identity)); back.get(r.identity.table)!.push(sha256(origin)); }
  }
  const { tables } = await kb.dump();
  for (const e of tables.akb_entry ?? []) if (e.space === space && !expected.has(String(e.key))) out.extra.push(String(e.key));
  const kept = new Map<string, number>();
  for (const r of held) { kept.set(r.identity.table, (kept.get(r.identity.table) ?? 0) + 1); back.get(r.identity.table)!.push(r.digest); }
  for (const [t, { rows, digest }] of Object.entries(snap.tables)) {
    const all = back.get(t)!, now = sha256(all.sort().join("\n")), n = kept.get(t) ?? 0;
    out.tables[t] = { source: rows, carried: all.length - n, held: n, digest: now, equal: now === digest && all.length === rows };
  }
  return out;
}

/** One end of a tie, as a reader is told of it: an entry here, or the name of something the host keeps. */
export type Name = { key: string } | { outside: string };
export type Tie = { edge: string; live: boolean; other: Name; citation: string };
export type Graph = { from: Map<string, Tie[]>; to: Map<string, Tie[]> };
const point = (n: Name) => "key" in n ? "=" + n.key : "~" + n.outside;
/**
 * Every tie one reader may know of, read once and good until the next change. A tie whose other end is hidden from
 * them is left out whole. No tag or index names an end, since that would outlast its closing.
 */
export async function graph(kb: Akb<any>, actor: Actor, scope: string): Promise<Graph> {
  const spaces = [spaceOf(scope)], out: Graph = { from: new Map(), to: new Map() };
  const add = (m: Map<string, Tie[]>, at: Name, t: Tie) => { const k = point(at), list = m.get(k); if (list) list.push(t); else m.set(k, [t]); };
  for (const f of await kb.list(actor, { spaces, kind: "memory_edge", limit: 1_000_000 })) {
    const e = await kb.get(actor, f.key, { spaces, kind: "memory_edge" });
    const end = (way: string): Name | undefined => { const held = e?.data[way], outside = e?.data[way + "_outside"]; return Array.isArray(held) && held.length ? { key: String(held[0]) } : typeof outside === "string" ? { outside } : undefined; };
    const a = end("from"), b = end("to");
    if (!e || !a || !b) continue;
    const tie = { edge: String(e.data.edge), live: e.data.live === true, citation: e.citation };
    add(out.from, a, { ...tie, other: b });
    add(out.to, b, { ...tie, other: a });
  }
  return out;
}
/** The ties of one end, either way. Those the host has ended come only when asked for. */
export const ties = (g: Graph, of: Name, way: "from" | "to", opts: { ended?: boolean } = {}): Tie[] =>
  (g[way].get(point(of)) ?? []).filter((t) => t.live || opts.ended).sort((a, b) => (a.edge + " " + point(a.other) < b.edge + " " + point(b.other) ? -1 : 1));
/** Everything reachable from one end over live ties, nearest first. Circles end by themselves. */
export function reach(g: Graph, start: Name, way: "from" | "to", most = 1000): { name: Name; depth: number }[] {
  const seen = new Set([point(start)]), out: { name: Name; depth: number }[] = [];
  let edge: Name[] = [start];
  for (let depth = 1; edge.length && out.length < most; depth++) {
    const next: Name[] = [];
    for (const n of edge) for (const { other } of ties(g, n, way)) if (!seen.has(point(other)) && out.length < most) { seen.add(point(other)); out.push({ name: other, depth }); next.push(other); }
    edge = next;
  }
  return out;
}

/** The value a cell stands for, as the database driver takes it. */
function value(c: Cell): string | number | bigint | null | Uint8Array {
  if (c === null) return null;
  const s = c.slice(1);
  switch (c[0]) {
    case "i": return BigInt(s);
    case "r": return Number(s);
    case "t": return s;
    default: return Buffer.from(s, "base64");
  }
}
/** The way back: writes every carried row of one scope into empty tables, from what the AKB holds and nothing else. */
export async function writeBack(kb: Akb<any>, actor: Actor, scope: string, db: DatabaseSync): Promise<number> {
  const space = spaceOf(scope), { tables } = await kb.dump();
  let n = 0;
  db.exec("BEGIN");
  for (const e of tables.akb_entry ?? []) {
    if (e.space !== space) continue;
    const origin = (await kb.history(actor, String(e.key), { space })).at(-1)?.data.origin;
    if (typeof origin !== "string" || !origin.startsWith("{")) continue;
    const { table, cells } = JSON.parse(origin) as { table: string; cells: Row }, columns = Object.keys(cells);
    db.prepare("INSERT INTO " + name(table) + " (" + columns.map(name).join(",") + ") VALUES (" + columns.map((c) => cells[c]?.[0] === "x" ? "CAST(? AS TEXT)" : "?").join(",") + ")").run(...columns.map((c) => value(cells[c]!)));
    n++;
  }
  db.exec("COMMIT");
  return n;
}

/** Takes the import back, newest first. Work done on top of it since stays, and is named. */
export async function takeBack(kb: Akb<any>, person: Actor, receipts: Receipt[]) {
  const undone: string[] = [], skipped: { id: string; why: string }[] = [];
  for (const r of [...receipts].reverse()) { const got = await kb.undoRun(person, r.run, "take back the import"); undone.push(...got.undone); skipped.push(...got.skipped); }
  return { undone, skipped };
}
