// A host's memory and documents, carried from its own SQLite store into an AKB row by row and proved equal afterwards.
// The host owns this schema and plan. The library knows nothing of them, and the source is only ever read.
import { hash, randomBytes } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { AkbError, defineSchema, importRecords, type Actor, type Akb, type Driver, type MigrationRecord, type Op, type Sql, type Submission } from "../../src/index.ts";
import { MOST } from "../../src/limits.ts";
import type { Json } from "../../src/schema.ts";
import { MAX_TIME, canonical, digest as digestOf, sha256, toTime } from "../../src/util.ts";

export const GLOBAL_SPACE = "shared:host", BATCH = 250;
/** What an entry holds beside its text and its source row: a standing, and the keys it names. */
const ROOM = 1_000;
/**
 * Where the secret of a space, the receipts of its carries, and the digest of every row at the last carry stand. A name that was used once is never free again, also
 * after an undo. So the secret has the first of these names that nobody used, and the names of the ledger are made from what only the carrier knows. While someone
 * else's record is in force under one of these and the carrier has no secret, nothing is done here: it may be the secret of the real carrier, and this one's id wrong.
 * Known limit: once all of these were used nothing is carried there, and someone who reads everything can still work out a name of the ledger and use it first.
 */
export const SECRETS = ["host.secret", "host.secret.two", "host.secret.three", "host.secret.four", "host.secret.five"], RECEIPT = "host.receipt.", LEDGER = "host.ledger.", MARK = "host.mark.";
/** How many ids one receipt holds, and about how many rows one part of the ledger, unless a caller says otherwise. */
const LINES = 10_000, SHARE = 500;
/** How many changes since the last carry are looked through before the whole scope is carried instead. */
const LOOKED = 1_000;

/** Proposed and unverified rows are never told as accepted ones. */
export const STANDINGS = ["proposed", "accepted", "superseded", "invalidated", "unverified"] as const;
const text = { type: "string" }, link = { "x-akb-relation": "link" }, origin = { type: "string", "x-akb-audience": "restricted", description: "The source row, cell by cell, with its identity" };
const row = (description: string) => ({
  description, spaces: ["project", "shared"], required: ["text", "standing", "origin"],
  fields: { text, standing: { enum: [...STANDINGS] }, origin, replaced_by: { ...link, description: "What replaced this, where the library itself could not tie the two" }, about: { ...link, description: "The entry this repeats something of" } },
});
const paper = row("One version of a document, with its body");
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
    // The library keeps entries and no files, so a body is text in one. Its field has no audience of its own: whoever may read the document may read its bytes.
    memory_document: { ...paper, fields: { ...paper.fields, bytes: { type: "string", description: "The body, byte for byte, as base64. Empty for an empty body" } } },
    memory_node: row("A point of the host's graph that has no other row"),
    memory_edge: {
      description: "A directed, typed tie. Each end is an entry here, or the name of something the host keeps elsewhere",
      spaces: ["project", "shared"], required: ["edge", "live", "level", "origin"],
      // The library judges a tie by its own audience, so one that readers could open would still be listed after someone restricted an end of it.
      // Hence every tie is restricted, and only `graph` tells readers of it, once it has asked whether they may know both ends. `level` is the rest of what decides.
      fields: { edge: text, live: { type: "boolean" }, level: { enum: ["internal", "personal", "restricted"] }, from: link, to: link, from_outside: text, to_outside: text, origin },
    },
    memory_record: { description: "What the carrier keeps for itself: which changes are its own, and what the source held at the last carry", spaces: ["project", "shared"], required: ["text"], fields: { text } },
    memory_secret: { description: "What the names of ties are made with, so that nobody can work out from one what it ties", spaces: ["project", "shared"], required: ["text"], fields: { text } },
  },
});

type Cell = string | null;
export type Row = { [column: string]: Cell };
/** Which source row: the scope and table are part of the name, since ids repeat across stores. */
export type Identity = { scope: string; table: string; id: string[] };
/** Who may read a row, from most to least open. */
export const LEVELS = ["internal", "personal", "restricted"] as const;
export type Level = typeof LEVELS[number];
const rank = (audience: string) => LEVELS.findIndex((l) => l === audience), stricter = (a: string, b: string) => rank(a) > rank(b);
const strictest = (...all: string[]): Level => LEVELS[Math.max(0, ...all.map(rank))]!;
/** An end of a tie: a source row by table and id, or something outside with who may know of it. */
export type End = { table: string; id: string; /** The column the id stands in, when it is not the key. */ by?: string } | { outside: string; level: Level };
type Kind = "memory_node" | "memory_decision" | "memory_pattern" | "memory_learning" | "memory_observation" | "memory_note" | "memory_document";
/** The kinds above, as types. */
export type HostKinds = Record<Kind, { text: string; standing: typeof STANDINGS[number]; origin: string; replaced_by?: string[]; about?: string[] }> &
  { memory_document: { bytes?: string }; memory_secret: { text: string }; memory_record: { text: string }; memory_edge: { edge: string; live: boolean; level: Level; from?: string[]; to?: string[]; from_outside?: string; to_outside?: string; origin: string } };
/** Columns the host knows to be UTC where their text does not say so. Without that, a row with such a date stays with the host. */
type Utc = { utc?: string[] };
/**
 * The other way round for `from`, `to` and `about`: which rows of the table name this one, whether it exists or not. Each answer is the columns and
 * what they hold, and any of them will do. One too many costs a read. One too few would leave a row as it was, so where it cannot be told, give undefined, and the whole scope is carried.
 */
export type Names = (row: Identity) => Row[] | undefined;
export type TablePlan =
  | Utc & { as: "entry"; kind: Kind; key: string[]; says: string[]; from: string; to?: string; successor?: string; /** The column a successor is named by, when it is not the key. */ successorBy?: string; standing?: (r: Row) => string | undefined;
      /** The column that holds the body of a document, and the one with its SHA-256 in hex. A row whose body is missing or is another stays with the host. */ bytes?: { body: string; digest: string };
      level: Level; /** Rows that need more than their table does. */ closed?: (r: Row) => boolean; /** Another row this one repeats something of. It is never more open than that one. */ about?: (r: Row) => End | undefined; names?: Names }
  | Utc & { as: "edge"; key: string[]; from: (r: Row) => End; to: (r: Row) => End; edge: (r: Row) => string; at?: string; level: Level; /** False for a tie the host has ended but keeps. */ live?: (r: Row) => boolean; names?: Names }
  | { as: "held"; key: string[]; why: string };
export type Plan = Record<string, TablePlan>;
export type Carried = { identity: Identity; digest: string; origin: string; row: Row; plan: TablePlan };
export type Finding = { row: string; what: string };
/** A row that stays with the host, and why. */
export type Held = { row: Carried; why: string; /** What it would be called here. None for a table that is not carried at all. */ key?: string; /** What it reads as from now on if it was carried before. */ standing: "superseded" | "unverified" };
export type Snapshot = { scope: string; plan: Plan; /** What the host calls this state of its store. Only with that can the next carry be one of named rows. */ mark?: string; rows: Carried[]; tables: Record<string, { rows: number; digest: string; as: "entry" | "edge" | "held"; why?: string }>; /** Tables of the host that its plan does not know. */ unplanned: { table: string; rows: number }[]; digest: string };

const name = (s: string) => '"' + s.replaceAll('"', '""') + '"';
/** Only ASCII, and no brace or bracket inside a string, so stored text never reads as an embedded fact or a mark, and no normalization can change it. */
const quoted = (s: string) => JSON.stringify(s).replace(/[{[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
const encoded = (id: Identity, cells: Row) => "{\"scope\":" + quoted(id.scope) + ",\"table\":" + quoted(id.table) + ",\"id\":[" + id.id.map(quoted).join(",") + "],\"cells\":{" +
  Object.keys(cells).sort().map((c) => quoted(c) + ":" + (cells[c] === null ? "null" : quoted(cells[c]!))).join(",") + "}}";
/** Letters only: a key never carries a version, and digits of a hash can look like one. */
const lettered = (s: string) => sha256(s).slice(0, 40).replace(/[0-9]/g, (d) => String.fromCharCode(103 + Number(d)));
export const identityText = ({ scope, table, id }: Identity) => [scope, table, ...id].map((p) => encodeURIComponent(p.toWellFormed())).join("/");
/** Whoever may write in the space can work this out from a guess and learn that the name is taken: names are unique, which is a known limit of the library. They learn nothing of what the entry says. */
export const keyOf = (id: Identity, kind: string) => kind.replace("memory_", "") + "." + lettered(identityText(id));
/** The name of a tie outlives the closing of its ends, so it needs the secret to be worked out from them. */
export const tieKey = (id: Identity, secret: string) => "edge." + lettered(secret + "\n" + identityText(id));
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
/** The very bytes of a cell that holds text or bytes. A number has none. */
const bytesOf = (c: Cell | undefined) => c == null || c[0] === "i" || c[0] === "r" ? undefined : Buffer.from(c.slice(1), c[0] === "t" ? "utf8" : "base64");

/** What the host calls the state its store is in, read in the same transaction as the rows: the number of its last change, say. It must differ after every change to a table of the plan. */
export type Marker = (db: DatabaseSync) => string;
/** How many rows of the source were read, and what was looked up without an index, which reads the whole table each time. */
export type Read = { rows: number; unindexed: string[] };
type Table = { how: TablePlan; key: string[]; read: (where?: Row) => Generator<Carried> };
/** The tables of these names that the plan knows, each with a way to read its rows. A table it does not know is reported, never skipped. */
function tablesOf(db: DatabaseSync, scope: string, plan: Plan, mine: RegExp, count: Read = { rows: 0, unindexed: [] }): { tables: Map<string, Table>; unplanned: Snapshot["unplanned"] } {
  const found = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => String(r.name)).filter((t) => mine.test(t)), tables = new Map<string, Table>();
  for (const t of found) {
    const how = plan[t];
    if (!how) continue;
    const columns = db.prepare("SELECT name FROM pragma_table_xinfo(?) WHERE hidden<>1 ORDER BY cid").all(t).map((r) => String(r.name));
    // The table's own key, unless the plan names one.
    const own = db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk>0 ORDER BY pk").all(t).map((r) => String(r.name)), key = how.key.length ? how.key : own;
    if (!key.length) throw new Error(t + " has no key, so its rows cannot be told apart");
    const all = "SELECT " + columns.map((c, i) => "typeof(" + name(c) + ") AS t" + i + ", " + name(c) + " AS v" + i + ", CAST(" + name(c) + " AS BLOB) AS b" + i).join(", ") + " FROM " + name(t), ready = new Map<string, StatementSync>();
    const read = function* (where: Row = {}) {
      const by = Object.keys(where), sql = all + (by.length ? " WHERE " + by.map((c) => name(c) + (where[c] === null ? " IS NULL" : "=?")).join(" AND ") : ""), given = by.flatMap((c) => { const x = value(where[c] ?? null); return x === null ? [] : [x]; });
      let s = ready.get(sql);
      if (!s) {
        ready.set(sql, s = db.prepare(sql));
        s.setReadBigInts(true);
        if (by.length && db.prepare("EXPLAIN QUERY PLAN " + sql).all(...given).some((x) => String(x.detail).startsWith("SCAN"))) count.unindexed.push(t + " by " + by.join(", "));
      }
      // All at once for a lookup, since the same statement may be asked again before the last answer was used up.
      for (const r of by.length ? s.all(...given) : s.iterate()) {
        const cells: Row = {};
        columns.forEach((c, i) => { cells[c] = cell(String(r["t" + i]), r["v" + i], r["b" + i]); });
        const identity = { scope, table: t, id: key.map((k) => { if (!(k in cells)) throw new Error(t + " has no column " + k); return cells[k] ?? "n"; }) }, origin = encoded(identity, cells);
        count.rows++;
        yield { identity, digest: sha256(origin), origin, row: cells, plan: how };
      }
    };
    tables.set(t, { how, key, read });
  }
  return { tables, unplanned: found.filter((t) => !Object.hasOwn(plan, t)).map((table) => ({ table, rows: Number(db.prepare("SELECT count(*) AS n FROM " + name(table)).get()!.n) })) };
}
/** Opens the source for reading only, in one transaction. */
function within<T>(path: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true });
  try { db.exec("BEGIN"); const out = read(db); db.exec("COMMIT"); return out; } finally { db.close(); }
}
/** Everything the store holds in tables of these names, from one read transaction. */
export const readStore = (path: string, scope: string, plan: Plan, mine: RegExp, mark?: Marker): Snapshot => within(path, (db) => {
  const { tables, unplanned } = tablesOf(db, scope, plan, mine), out: Snapshot = { scope, plan, ...(mark ? { mark: mark(db) } : {}), rows: [], tables: {}, unplanned, digest: "" };
  for (const [t, { how, read }] of tables) {
    const digests: string[] = [];
    for (const r of read()) { digests.push(r.digest); out.rows.push(r); }
    out.tables[t] = { rows: digests.length, digest: sha256(digests.sort().join("\n")), as: how.as, ...(how.as === "held" ? { why: how.why } : {}) };
  }
  out.digest = digestOf({ scope, tables: out.tables, unplanned });
  return out;
});

/** Why the short way is not safe. The whole scope is carried instead. */
class Unsure extends Error {}
/** Where the rows are, and how the host tells one state of them from another. */
export type Source = { path: string; scope: string; plan: Plan; mine: RegExp; mark: Marker };
/** The rows that were made, changed or deleted between two states of the source: every one of them, each by its table and whole key. */
export type Named = { since: string; at: string; rows: Identity[] };
/** What a row leads to: its successor and what it repeats, or the two ends of a tie. */
const heirEnd = (r: Pick<Carried, "identity" | "row" | "plan">): End | undefined => { const p = r.plan, to = p.as === "entry" && p.successor ? r.row[p.successor] : undefined; return p.as !== "entry" || !plain(to) ? undefined : { table: r.identity.table, id: to!, ...(p.successorBy ? { by: p.successorBy } : {}) }; };
/** The key of the successor a row names by its key. */
const heirKey = (r: Pick<Carried, "identity" | "row" | "plan">) => { const e = heirEnd(r); return e && "table" in e && !e.by && r.plan.as === "entry" ? keyOf({ scope: r.identity.scope, table: e.table, id: [e.id] }, r.plan.kind) : undefined; };
/** What a row is called here. Nothing for one that stays with the host. */
const keyIn = (id: Identity, p: TablePlan, secret: string) => p.as === "edge" ? tieKey(id, secret) : p.as === "entry" ? keyOf(id, p.kind) : "";
const endsOf = (r: Carried): End[] => { const p = r.plan; return (p.as === "edge" ? [p.from(r.row), p.to(r.row)] : p.as === "entry" ? [heirEnd(r), p.about?.(r.row)] : []).flatMap((e) => e ?? []); };
/**
 * The named rows, every row that names one of them however far off, and everything all of these lead to. What a row has to say here follows from itself and what it
 * leads to and from nothing else, so nobody else's can have changed, and all of these can be worked out just as in a full carry. `asked` also has those that are not there.
 */
const readNamed = ({ path, scope, plan, mine, mark }: Source, named: Named, count: Read): { snap: Snapshot; asked: Identity[] } => within(path, (db) => {
  // Another connection may still write while this one reads, and this one is not told. So it is asked again when this is over.
  if (mark(db) !== named.at) throw new Unsure("the source moved after its changes were listed");
  const { tables, unplanned } = tablesOf(db, scope, plan, mine, count), rows = new Map<string, Carried>(), asked = new Map<string, Identity>();
  const look = (t: Table, where: Row): Carried[] => {
    if (Object.values(where).some((c) => c?.[0] === "x")) throw new Unsure("a name that is no clean text cannot be looked up");
    return [...t.read(where)].map((r) => { const me = identityText(r.identity), was = rows.get(me); if (!was) rows.set(me, r); return was ?? r; });
  };
  const back = [...named.rows];
  for (const q of back) {
    const me = identityText(q), t = tables.get(q.table);
    if (asked.has(me)) continue;
    asked.set(me, q);
    if (q.scope !== scope) throw new Unsure("a row of another scope is named");
    if (!t || q.id.length !== t.key.length) throw new Unsure("a row is named that no table of the plan can hold: " + me);
    // A part "n" of a key stands for no value, and no row can name one that has such a part.
    const id = q.id.map((x) => x === "n" ? null : x);
    look(t, Object.fromEntries(t.key.map((k, i) => [k, id[i] ?? null])));
    if (id.includes(null)) continue;
    for (const [table, x] of tables) {
      const { how } = x, where: Row[] = [], [only = null] = q.id;
      if (how.as === "held") continue;
      if (how.as === "entry" && how.successor && table === q.table) { if (how.successorBy) throw new Unsure(table + " names a successor by another column than its key"); if (q.id.length === 1) where.push({ [how.successor]: only }); }
      if (how.as === "edge" || how.about) { const found = how.names?.(q); if (!found) throw new Unsure("the plan does not say which rows of " + table + " name another"); where.push(...found); }
      for (const w of where) back.push(...look(x, w).map((r) => r.identity));
    }
  }
  const ahead = new Set(rows.values());
  for (const r of ahead) for (const e of endsOf(r)) {
    if ("outside" in e) continue;
    if (e.by) throw new Unsure("a row is named by another column than its key");
    const t = tables.get(e.table), [k, more] = t?.key ?? [];
    if (t && k !== undefined && more === undefined && !rows.has(identityText({ scope, table: e.table, id: [e.id] }))) for (const x of look(t, { [k]: e.id })) ahead.add(x);
  }
  return { snap: { scope, plan, mark: named.at, rows: [...rows.values()], tables: {}, unplanned, digest: "" }, asked: [...asked.values()] };
});

const MOMENT = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(:\d{2}(?:\.\d+)?)?)? ?(?:(Z)|([+-]\d{2}):?(\d{2})?)?$/i;
/** A moment that does not say in which zone. */
export const zoneless = (c: Cell | undefined) => { const m = c?.[0] === "i" ? null : MOMENT.exec(plain(c)); return !!m && !m[4] && !m[5]; };
/** A stored moment as an instant, the same on every machine. Integers are milliseconds. Undefined when it is no date, or says no zone and the host does not vouch for UTC. */
export function instant(c: Cell | undefined, utc = false): string | undefined {
  const s = plain(c), m = MOMENT.exec(s), whole = c?.[0] === "i" ? new Date(Number(s)) : undefined;
  if (whole ? Number.isNaN(whole.getTime()) : !m || zoneless(c) && !utc) return undefined;
  try {
    const at = whole ? whole.toISOString() : toTime(m![1] + "T" + (m![2] ?? "00:00") + (m![3] ?? ":00") + (m![5] ? m![5] + ":" + (m![6] ?? "00") : "Z")), year = new Date(at).getUTCFullYear();
    return year < 1970 || year > 9000 ? undefined : at;
  } catch (e) { if (e instanceof AkbError) return undefined; throw e; }
}
const EPOCH = "1970-01-01T00:00:00.000Z";
const dateOf = (p: TablePlan, row: Row, column: string | undefined) => column === undefined || p.as === "held" ? undefined : instant(row[column], p.utc?.includes(column));
const readable = (s: string) => s.replaceAll("\0", " ").replaceAll("{{", "{ {").replace(/\[(?=unavailable)/g, "(");

/** The same database, counting every row it hands out. */
export function counting(driver: Driver): { driver: Driver; rows: () => number } {
  let rows = 0;
  const counted = (db: Sql): Sql => ({ all: async (q, p) => { const found = await db.all(q, p); rows += found.length; return found; }, script: (q) => db.script(q) });
  return { rows: () => rows, driver: { ...driver, read: (fn) => driver.read((db) => fn(counted(db))), write: (fn) => driver.write((db) => fn(counted(db))) } };
}

type Host = Akb<HostKinds>;
type Piece = { rev: number; layer: number; from: string; to: string };
/** Where one entry stands in the AKB, in force or not. */
export type Stand = { key: string; kind: string; title: string; audience: string; /** No tags, and not pinned. */ bare: boolean; data: Json;
  /** The revision an edit has to name, and the last one there is. */ base: number; last: number;
  /** Every period it is published for. None when all of it was undone. */ pieces: Piece[];
  /** What the library says replaced it. */ successor?: string;
  /** Someone else changed it after this carrier did, or undid what the carrier wrote last. */ foreign: boolean; /** It was only undone. */ undone: boolean;
  /** The digest of the source row that a carry wrote here last, if that carry was stopped, so that no ledger knows it. */ late?: string };
/** A change of the carrier: "w" for one that wrote, "c" for one that closed. A closing says only who may read, not what is said, so it never counts as having written a row again. */
type Use = "w" | "c";
type Book = { seed: string; done: boolean; /** The use and id of every change set. */ ids: string[] };
/**
 * The digest of each row as the source held it at the last carry, by key. Before it stand "-" for one that did not follow, "*" for one whose key, history and
 * origin do not tell all there is to know of it, such as one that was changed here, and "^" for one that the library itself ties to its successor. After it stand the last
 * version there was here and when that ends. A version never changes, so these and the "^" tell whether anyone touched the entry since, also where it is long over.
 */
type Ledger = { [key: string]: string };
const bare = (was: string) => was.replace(/^[-*^]+|@.*$/g, ""), leftAt = (rev: number, to = "") => "@" + rev + (to === MAX_TIME ? "" : "/" + to);
/** What a change to a record builds on, and whether that is in force. */
type Base = { rev: number; live: boolean };
/** Where the last carry ended, so that the next one can begin there. */
type Mark = { /** The state of the source, in the host's words. */ mark: string; /** The last change of the AKB before this was written. While that carry ran, nobody else changed anything. */ seq: number; /** How many rows the ledger holds, and how many a part is meant for. */ rows: number; share: number;
  /** When time alone next changes something, as when a row is over. */ until: string; /** Something that no row of the source stands for names others, and is not in force, so that the library does not tell whom it names. */ stray: boolean };
type Standing = { space: string; secret: string; /** The first name for a secret that nobody has used. */ free: string | undefined; now: string; person: boolean; all: Map<string, Stand>;
  /** Who carries here, as the host says. Nothing in the store decides that. */ carrier: string;
  /** Records in this space that the carrier did not write or that do not hold together, records of others under a name of its secret, and changes a receipt names that are not its own. None of it counts. */ refused: Finding[]; /** Whether one of the carrier's own is among them, so that what it knew is not known. */ damaged: boolean;
  /** The receipts this actor began and never finished, with what was found of them. */ open: (Base & { key: string; book: Book })[]; /** Whether there is such a receipt, or a ledger that went back because someone undid the last one. Nobody can tell then which rows are out of date. */ unfinished: boolean;
  /** The carrier's own changes that count now, newest first. */ own: string[]; /** What became of each change to a row that the carrier sent in this space, by the first part of its key, which says what it was. */ sent: Map<string, string>;
  ledger: Ledger; /** Every part of the ledger, with what it says. No text for one that went back. */ parts: Map<string, Base & { text: string }>;
  /** Entries the carrier made in any space, that no ledger there knows. */ made: { space: string; key: string }[];
  /** The last event this knows of. */ seen: number; /** The record of where the last carry ended, if there is one. */ mark?: Base & { says?: Mark } };
const inForce = (s: Stand, now: string) => s.pieces.some((p) => p.from <= now && now < p.to);
/**
 * The period an edit builds on, as it was read. Ending an entry makes no revision, so only this lets the library refuse an edit that did not know of the end. An entry
 * may have several periods, and only this one is compared. There is none for a row of which nothing stands, and then nothing is.
 */
const periodOf = (s: Stand, now: string) => { const its = s.pieces.filter((p) => p.rev === s.base), p = its.find((p) => p.from <= now && now < p.to) ?? its[0]; return p ? { read: { from: p.from, to: p.to } } : {}; };
/** The library refused to edit what someone changed, ended or replaced since it was read. */
const wasLate = (e: unknown) => e instanceof AkbError && (e.code === "STALE_BASE" || e.code === "SUPERSEDED");
/** The library does not edit an entry whose successor has taken over. */
const frozen = (s: Stand, now: string) => !!s.successor && !s.pieces.some((p) => p.to > now);

/** Who may be told of an entry. For a tie its own field says so, beside its ends. */
const openTo = (s: Stand) => s.kind === "memory_edge" ? String(s.data.level) : s.audience;
const parse = (s: string): unknown => { try { return JSON.parse(s); } catch { return undefined; } };
const fields = (x: unknown): Record<string, unknown> | undefined => typeof x === "object" && x !== null && !Array.isArray(x) ? x as Record<string, unknown> : undefined;
/** Every entry a change set names: those it changes, and those it replaces. */
const touchedBy = (ops: unknown[]) => ops.map(fields).flatMap((o) => [o, ...Array.isArray(o?.replaces) ? o.replaces.map(fields) : []]);
function bookOf(text: string): Book | undefined { const x = fields(parse(text)); return typeof x?.seed === "string" && typeof x.done === "boolean" && Array.isArray(x.ids) && x.ids.every((i): i is string => typeof i === "string" && /^[wc]./.test(i)) ? { seed: x.seed, done: x.done, ids: [...x.ids] } : undefined; }
function partOf(text: string): Ledger | undefined { const x = fields(parse(text)), out: Ledger = {}; for (const [k, v] of Object.entries(x ?? {})) { if (typeof v !== "string") return undefined; out[k] = v; } return x && out; }
function markOf(text: string): Mark | undefined {
  const x = fields(parse(text));
  return typeof x?.mark === "string" && typeof x.seq === "number" && typeof x.rows === "number" && typeof x.share === "number" && typeof x.until === "string" && typeof x.stray === "boolean" ? { mark: x.mark, seq: x.seq, rows: x.rows, share: x.share, until: x.until, stray: x.stray } : undefined;
}
/** How many letters of its key's digest say in which part of the ledger a row stands, and the name of that part. So one new row changes one part and not all of them. */
const lettersFor = (rows: number, share: number) => { let n = 0; while (rows / 16 ** n > share) n++; return n; }, partName = (secret: string, key: string, letters: number) => LEDGER + lettered(secret + "\n" + lettered(key).slice(0, letters));
const markName = (secret: string) => MARK + lettered(secret);
/** A name such as only the carrier gives, or that of a record. */
const isCarried = (key: string) => key.startsWith("host.") || /\.[a-p]{40}$/.test(key);
/** What an entry names. */
const linksOf = (data: Json) => ["from", "to", "about"].flatMap((f) => { const x = data[f]; return Array.isArray(x) ? x.map(String) : []; });
/** The run of a carry, and the runs `importRecords` gives its batches, on which it bases the keys it sends under. Only the carrier reads the seed. The name of a batch holds how many rows it has, so its run tells all its keys. */
const runOf = (seed: string) => "carry-" + sha256(seed), batchOf = (seed: string, n: number, size: number) => sha256(seed + " " + n + " " + size), importRun = (author: string, seed: string, n: number, size: number) => "migration-" + digestOf([author, batchOf(seed, n, size)]);
/** The key of any other change of a carry: "w-" or "c-" and what it is, and then what only the seed gives. So a key is the carry's own or it is not. */
const sealed = (seed: string, what: string) => what + "-" + sha256(seed + " " + what), isSealed = (seed: string, key: string) => /^[wc]-/.test(key) && key === sealed(seed, key.slice(0, -65));
const receiptKey = (seed: string, n: number) => RECEIPT + lettered(seed + " " + n);

/** A dump asks nobody. So the library's own guard is asked first whether this space is still theirs, and it throws if not. */
async function guard(kb: Host, actor: Actor, space: string) {
  if (!kb.schema.canRead(actor.audience, "restricted")) throw new AkbError("DENIED", "only whoever may read everything carries, proves or closes");
  await kb.list(actor, { spaces: [space], limit: 1 });
}
/** What one scope of the AKB holds. Only for whoever may read everything. The host says who carries: the store holds names that anyone could write. */
async function standing(kb: Host, actor: Actor, scope: string, carrier = actor.id): Promise<Standing> {
  const space = spaceOf(scope), now = new Date().toISOString();
  await guard(kb, actor, space);
  const { tables } = await kb.dump(), all = new Map<string, Stand>();
  const by = <T,>(list: T[] | undefined, key: (x: T) => unknown) => { const m = new Map<unknown, T[]>(); for (const x of list ?? []) { const k = key(x), l = m.get(k); if (l) l.push(x); else m.set(k, [x]); } return m; };
  const revs = by(tables.akb_revision, (r) => r.entry_id), pubs = by(tables.akb_publication, (p) => p.entry_id), heirs = by(tables.akb_successor, (s) => s.entry_id), sets = by(tables.akb_changeset, (c) => c.published_seq), names = new Map<unknown, string>(tables.akb_entry?.map((e) => [e.id, String(e.key)]));
  // A run, a name and a shape are what anyone may use. So a record counts only if the host's carrier wrote it, for nobody else to read, and a change only if a
  // record names its very id, the carrier sent it, and all of it lies in this space.
  const uses = new Map<string, Use>(), open: Standing["open"] = [], refused: Finding[] = [], parts: Standing["parts"] = new Map(), marks = new Map<string, NonNullable<Standing["mark"]>>(), ledger: Ledger = {}, explained = new Set<string>(), late = new Set<string>(), used = new Set<string>(), entries = tables.akb_entry ?? [], changes = tables.akb_changeset ?? [], ids = new Map(changes.map((c) => [String(c.id), c])), runs = by(changes, (c) => c.run);
  const authors = new Map(changes.map((c) => [c.id, c.author_kind === "agent" ? "" : String(c.author_id)]));
  /** How many rows one batch may have. */
  const sizes = Array.from({ length: BATCH }, (_, i) => i + 1);
  let secret = "", unfinished = false, damaged = false;
  const owns = (c: typeof changes[number]) => { const ops = parse(String(c.ops)); return authors.get(c.id) === carrier && Array.isArray(ops) && ops.length > 0 && touchedBy(ops).every((o) => o?.space === space); };
  for (const e of entries) {
    const key = String(e.key);
    if (!SECRETS.includes(key) && e.kind !== "memory_record") continue;
    const versions = (revs.get(e.id) ?? []).map((v) => {
      const own = authors.get(v.changeset_id) === carrier && v.audience === "restricted", text = String(fields(parse(String(v.data)))?.text);
      return { id: v.id, rev: Number(v.rev), own, text, book: own && key.startsWith(RECEIPT) ? bookOf(text) : undefined, part: own && key.startsWith(LEDGER) ? partOf(text) : undefined, mark: own && key.startsWith(MARK) ? markOf(text) : undefined };
    }).sort((a, b) => a.rev - b.rev), newest = versions.at(-1), last = versions.filter((v) => v.book ?? v.part ?? v.mark).at(-1);
    for (const k of Object.keys(last?.part ?? {})) explained.add(String(e.space) + "/" + k);
    if (e.space !== space || !newest) continue;
    const live = new Set((pubs.get(e.id) ?? []).filter((p) => p.retired_seq === null && String(p.valid_to) > now).map((p) => p.revision_id)), stands = versions.filter((v) => live.has(v.id)).at(-1), said = stands ?? newest, base: Base = { rev: said.rev, live: !!stands };
    if (SECRETS.includes(key)) {
      used.add(key);
      if (e.kind !== "memory_secret" || !versions.some((v) => v.own)) { if (stands) refused.push({ row: key, what: "is a name for the secret of the carrier, and holds a record that is not the carrier's, so it counts for nothing" }); continue; }
      if (!said.own) throw new AkbError("CONFLICT", "the secret of this space is not the carrier's own; nothing here can be told as carried");
      secret ||= said.text;
    } else if (stands && !(stands.book ?? stands.part ?? stands.mark)) {
      refused.push({ row: key, what: "is a record that the carrier did not write, or that does not hold together, so it counts for nothing" });
      // One that was the carrier's once is worse than a stranger's: what it said is lost until someone undoes the change.
      if (last && !last.mark) damaged = true;
    } else if (last?.mark) {
      marks.set(key, { ...base, ...(stands?.mark ? { says: stands.mark } : {}) });
    } else if (last?.part) {
      // Revisions only ever rise, so if a lower one is in force than the carrier wrote, someone undid the last ledger. What it said still counts, and the next carry writes it again.
      const back = stands?.rev !== last.rev;
      if (back) unfinished = true;
      Object.assign(ledger, last.part);
      parts.set(key, { ...base, text: back ? "" : last.text });
    } else if (last?.book) {
      const book = last.book;
      if (!book.done) {
        // The carrier was stopped before it could write the ids down. The very keys it sent under tell which changes are of this carry. A run alone does not: anyone may name it.
        const claim = (run: string, isOurs: (key: string) => boolean) => { for (const c of runs.get(run) ?? []) if (owns(c)) { const sent = String(c.idempotency_key); if (isOurs(sent)) book.ids.push((sent.startsWith("c-") ? "c" : "w") + String(c.id)); else refused.push({ row: key, what: "is of a carry that was stopped, and a change under its run has a key which that carry did not send, so that change is left alone: " + String(c.id) }); } };
        claim(runOf(book.seed), (k) => isSealed(book.seed, k));
        // Every size whose run exists, since whoever reads the seed can file a change under the run of another size.
        for (let n = 0, there = sizes; there.length; n++) {
          there = sizes.filter((x) => runs.has(importRun(carrier, book.seed, n, x)));
          for (const size of there) { const run = importRun(carrier, book.seed, n, size), keys = new Set(sizes.slice(0, size).map((x) => run + "-" + (x - 1))); claim(run, (k) => keys.has(k)); }
        }
        unfinished = true;
        for (const x of book.ids) late.add(x.slice(1));
        if (carrier === actor.id) open.push({ key, ...base, book });
      }
      for (const x of book.ids) {
        const id = x.slice(1), c = ids.get(id);
        if (c && owns(c)) uses.set(id, x[0] === "c" ? "c" : "w"); else refused.push({ row: key, what: "names a change that the carrier did not make in this space, so that change is left alone: " + id });
      }
    }
  }
  const others = refused.map((r) => r.row).filter((k) => SECRETS.includes(k));
  if (!secret && others.length) throw new AkbError("CONFLICT", "someone other than " + carrier + " keeps a secret here, so nothing was done. Check the carrier id, or let a person undo that record if it is not the real carrier's: " + others.join(", "));
  for (const e of entries) {
    if (e.space !== space || SECRETS.includes(String(e.key)) || e.kind === "memory_record") continue;
    const mine = (pubs.get(e.id) ?? []), versions = (revs.get(e.id) ?? []).sort((a, b) => Number(a.rev) - Number(b.rev)), last = versions.at(-1);
    if (!last) continue;
    // Whoever touched it last, leaving out what was undone since.
    let ours = 0, theirs = 0;
    for (const seq of new Set([...mine, ...heirs.get(e.id) ?? []].flatMap((p) => [p.published_seq, p.retired_seq]))) for (const c of seq === null ? [] : sets.get(seq) ?? []) {
      const use = uses.get(String(c.id));
      if (c.undone_seq !== null || use === "c") continue;
      if (use === "w") ours = Math.max(ours, Number(seq)); else theirs = Math.max(theirs, Number(seq));
    }
    // Only a person undoes. What they undid of the carrier's last word on a row is not said again unasked.
    const wrote = versions.filter((v) => uses.get(String(v.changeset_id)) === "w").at(-1), undone = theirs <= ours && (wrote ? ids.get(String(wrote.changeset_id))?.undone_seq !== null : !mine.some((p) => p.retired_seq === null));
    const rev = new Map<unknown, typeof last>(versions.map((r) => [r.id, r]));
    const pieces = mine.filter((p) => p.retired_seq === null).map((p): Piece & { id: unknown } => ({ id: p.revision_id, rev: Number(rev.get(p.revision_id)?.rev), layer: Number(p.layer), from: String(p.valid_from), to: String(p.valid_to) })).sort((a, b) => b.layer - a.layer || (a.from < b.from ? -1 : 1));
    const said = rev.get((pieces.find((p) => p.from <= now && now < p.to) ?? pieces.find((p) => p.from > now) ?? pieces.at(-1))?.id ?? last.id) ?? last, open = pieces.filter((p) => p.to > now).map((p) => p.rev);
    const heir = names.get((heirs.get(e.id) ?? []).find((s) => s.retired_seq === null)?.successor_id ?? "");
    all.set(String(e.key), { key: String(e.key), kind: String(e.kind), title: String(said.title), audience: String(said.audience), bare: said.tags === "[]" && Number(said.pinned) === 0, data: JSON.parse(String(said.data)) as Json,
      base: open.length ? Math.max(...open) : Number(last.rev), last: Number(last.rev), pieces: pieces.map(({ id: _, ...p }) => p), ...(heir ? { successor: heir } : {}), foreign: theirs > ours || undone, undone, ...(wrote && late.has(String(wrote.changeset_id)) ? { late: sha256(String(fields(parse(String(wrote.data)))?.origin)) } : {}) });
  }
  const own = [...uses.keys()].map((id) => ids.get(id)!).filter((c) => c.status === "published" && c.undone_seq === null).sort((a, b) => Number(b.published_seq) - Number(a.published_seq)).map((c) => String(c.id));
  const made = entries.filter((e) => !SECRETS.includes(String(e.key)) && e.kind !== "memory_record" && !explained.has(String(e.space) + "/" + String(e.key)) && (pubs.get(e.id) ?? []).some((p) => p.retired_seq === null) && (revs.get(e.id) ?? []).some((v) => Number(v.rev) === 1 && authors.get(v.changeset_id) === carrier)).map((e) => ({ space: String(e.space), key: String(e.key) }));
  const mark = marks.get(markName(secret));
  return { space, secret, free: SECRETS.find((k) => !used.has(k)), now, person: actor.kind === "human", all, carrier, refused, damaged, open, unfinished, own, ledger, parts, made, seen: Number(tables.akb_event?.at(-1)?.seq ?? 0), ...(mark ? { mark } : {}), sent: new Map(changes.flatMap((c) => { const what = /^w-[0-9a-f]{64}(?=-)/.exec(String(c.idempotency_key))?.[0]; return what && owns(c) ? [[what, String(c.status)] as const] : []; })) };
}

/** How one source row has to stand in the AKB. */
export type Want = { row: Carried; me: string; key: string; kind: keyof HostKinds & string; title: string; audience: Level; /** Who may be told of it. For a tie that is wider than its audience, since `graph` tells them. */ told: Level; from: string; to: string; data: Json;
  /** What the library has to say replaced it. */ heir?: string;
  /** What it replaces the moment it is made. */ over: string[];
  /** Rows that have to stand before it does. */ after: string[] };
export type Prepared = { wants: Map<string, Want>; findings: Finding[]; held: Held[] };

/**
 * Works out what the source implies, given what the AKB holds. The library ties a successor only while it makes it. So a replacement
 * between two entries that both have a name here already is said by the older one itself: superseded, and by what.
 * Whatever cannot be told exactly and safely is held: it stays with the host, with the reason.
 */
function prepare(snap: Snapshot, { secret, all, now, person }: Pick<Standing, "secret" | "all" | "now" | "person">): Prepared {
  const findings: Finding[] = [], stays = new Map<Carried, string>(), wants = new Map<string, Want>(), names = new Map(snap.rows.map((r) => [r, identityText(r.identity)]));
  const nameOf = (r: Carried) => names.get(r)!, note = (r: Carried, what: string) => { findings.push({ row: nameOf(r), what }); };
  const at = new Map(snap.rows.map((r) => [nameOf(r), r])), keys = new Map(snap.rows.map((r) => [r, keyIn(r.identity, r.plan, secret)]));
  const keyFor = (r: Carried) => keys.get(r)!, rows = new Map(snap.rows.map((r) => [keyFor(r), r])), stand = (r: Carried) => all.get(keyFor(r));
  const others = new Map<string, Map<string, Carried[]>>();
  /** Every row an end may mean. */
  const answers = (e: End): Carried[] => {
    if ("outside" in e) return [];
    if (!e.by) { const one = at.get(identityText({ scope: snap.scope, table: e.table, id: [e.id] })); return one ? [one] : []; }
    const { by } = e, name = e.table + " " + by;
    let index = others.get(name);
    if (!index) { others.set(name, index = new Map()); for (const r of snap.rows) { const c = r.row[by]; if (r.identity.table === e.table && c != null) index.set(c, [...index.get(c) ?? [], r]); } }
    return index.get(e.id) ?? [];
  };
  const where = (e: End) => { const found = answers(e); return found.length === 1 ? found[0] : undefined; };
  const told = (e: End) => readable("outside" in e ? e.outside : identityText({ scope: snap.scope, table: e.table, id: [...e.by ? [e.by] : [], e.id] }));
  const said = (r: Carried) => r.plan.as === "entry" ? r.plan.says.map((c) => plain(r.row[c])).filter(Boolean).map(readable).join("\n\n") : "";
  const bodyOf = (r: Carried) => r.plan.as === "entry" && r.plan.bytes ? bytesOf(r.row[r.plan.bytes.body]) : undefined;
  /** What is wrong with the body of a document. Its digest is worked out from the bytes again each time, and nothing is ever made from the digest. */
  const spoiled = (r: Carried) => { const b = r.plan.as === "entry" ? r.plan.bytes : undefined, body = bodyOf(r); return !b ? undefined : !body ? "has no body" : hash("sha256", body) !== plain(r.row[b.digest]) ? "has a body that does not match its digest" : undefined; };
  const fits = (r: Carried) => nameOf(r).length <= MOST.evidenceRef && ROOM + JSON.stringify(r.plan.as === "edge" ? [readable(r.plan.edge(r.row)), told(r.plan.from(r.row)), told(r.plan.to(r.row)), r.origin] : [said(r), r.origin, bodyOf(r)?.toString("base64")]).length <= MOST.data;
  for (const r of snap.rows) {
    const p = r.plan, vague = p.as === "held" ? undefined : (p.as === "edge" ? [p.at] : [p.from, p.to]).find((c) => c !== undefined && !p.utc?.includes(c) && zoneless(r.row[c])), bad = spoiled(r);
    if (p.as === "held") stays.set(r, p.why);
    else if (bad) stays.set(r, bad);
    else if (!fits(r)) stays.set(r, "is too large for one entry");
    else if (vague !== undefined) stays.set(r, "has a date without a zone in " + vague + ", and the plan does not call that column UTC");
  }
  // Two rows that share what something names them by: nothing tells which is meant, so neither they nor what names them is carried.
  for (const r of snap.rows) {
    const p = r.plan;
    if (p.as === "held" || stays.has(r)) continue;
    for (const e of endsOf(r)) {
      const same = answers(e);
      if (same.length < 2 || !("by" in e)) continue;
      stays.set(r, "names a row by " + e.by + ", and more than one answers to it");
      for (const x of same) if (!stays.has(x)) stays.set(x, "shares its " + e.by + " with another row, and something names it by that");
    }
  }
  const date = (r: Carried, column: string | undefined) => dateOf(r.plan, r.row, column);
  const began = (r: Carried) => (r.plan.as === "entry" ? date(r, r.plan.from) : undefined), begins = (r: Carried) => began(r) ?? EPOCH;
  /** When the source says a row stopped being true. */
  const over = (r: Carried) => r.plan.as === "entry" ? date(r, r.plan.to) : undefined;

  // What replaced what. Where that cannot be told exactly the older row is held, since in force it would read as if nothing had replaced it.
  const replaced = new Set<Carried>(), next = new Map<Carried, Carried>();
  for (const r of snap.rows) {
    const end = heirEnd(r), heir = end && where(end);
    if (!end) continue;
    replaced.add(r);
    if (heir) next.set(r, heir);
    else if (!stays.has(r)) stays.set(r, "names a successor that does not exist");
  }
  for (const start of next.keys()) {
    const seen = new Set<Carried>();
    let r: Carried | undefined = start;
    for (; r && !seen.has(r); r = next.get(r)) seen.add(r);
    // Only those in the circle itself. What leads to it is held below, for its successor is.
    for (let one = r; one && !stays.has(one); one = next.get(one)) stays.set(one, "is in a circle of successors");
  }

  /**
   * Who may read a row, as the source says. A tie is as private as its more private end. What repeats something of another entry holds a copy of its
   * words, which would still be found after someone restricted that entry by itself. So a copy is for nobody but whoever reads everything.
   */
  const level = (r: Carried): Level => {
    if (r.plan.as !== "entry" || r.plan.closed?.(r.row)) return "restricted";
    const about = r.plan.about?.(r.row);
    return about ? strictest(r.plan.level, "outside" in about ? about.level : "restricted") : r.plan.level;
  };
  /** Opening something to more readers needs a person, so until one agrees it stays as closed as it is. */
  const waits = (r: Carried, s: Stand | undefined) => !person && !!s && stricter(s.audience, level(r));
  /** The key of what the library says, or will say, replaced a row. */
  const heirs = new Map<Carried, string>();
  const heirOf = (key: string) => all.get(key)?.successor ?? (rows.has(key) ? heirs.get(rows.get(key)!) : undefined);
  /** Who may know of an entry as it will stand, or of what it leads to. */
  const known = (key: string): Level => {
    const r = rows.get(key), s = all.get(key), heir = heirOf(key);
    return strictest(r ? level(r) : "internal", ...(s && (!r || s.foreign || waits(r, s)) ? [s.audience] : []), ...(heir ? [known(heir)] : []));
  };
  for (const [r, heir] of next) {
    if (stays.has(r)) continue;
    if (!began(r) || !began(heir) || begins(r) >= begins(heir)) stays.set(r, "was replaced by something no newer");
    else if (stricter(level(heir), level(r))) stays.set(r, "was replaced by something more private");
    else if (stricter(level(r), level(heir))) stays.set(r, "is more private than its successor");
  }
  // What leads to a held row is held as well, however long the way.
  for (let more = true; more;) { more = false; for (const [r, heir] of next) if (!stays.has(r) && stays.has(heir)) { stays.set(r, "names a successor that stays with the host"); more = true; } }
  for (const [r, heir] of next) if (!stays.has(r) && !stand(r)?.successor && !stand(r)?.foreign && !stand(heir)) heirs.set(r, keyFor(heir));
  /** A link needs an end that is in force, or leads to one. */
  const linkable = (key: string): boolean => {
    const r = rows.get(key), s = all.get(key), heir = heirOf(key);
    if (heir) return linkable(heir);
    if (!r || s?.foreign || waits(r, s)) return !!s && inForce(s, now);
    return !stays.has(r) && !over(r) && begins(r) <= now;
  };
  /** A row with everything it leads to. */
  const line = (r: Carried): string[] => { const heir = heirOf(keyFor(r)), then = heir === undefined ? undefined : rows.get(heir); return [nameOf(r), ...then ? line(then) : []]; };

  for (const r of snap.rows) {
    const me = nameOf(r), p = r.plan, key = keyFor(r);
    if (p.as === "held" || stays.has(r)) continue;
    if (p.as === "edge") {
      const from = p.from(r.row), to = p.to(r.row), began = date(r, p.at);
      const ends = [from, to].map((e) => {
        if ("outside" in e) return { level: e.level, why: e.level === "restricted" ? "has an end that is hidden" : undefined };
        const x = where(e), level = x && known(keyFor(x));
        return { x, level: level ?? "restricted" as const, why: !x ? "has an end that does not exist" : x.plan.as !== "entry" || stays.has(x) ? "has an end that stays with the host" : !linkable(keyFor(x)) ? "has an end that is not in force" : level === "restricted" ? "has an end that is hidden" : undefined };
      });
      // A tie with one end named would tell that there is another.
      const why = ends.find((e) => e.why)?.why, [a, b] = ends.map((e) => e.x);
      if (why) { stays.set(r, why); continue; }
      if (p.at && r.row[p.at] != null && !began) note(r, "has a date that is no date");
      wants.set(me, { row: r, me, key, kind: "memory_edge", title: "Tie", audience: "restricted", told: strictest(p.level, ...ends.map((e) => e.level)), from: began ?? EPOCH, to: MAX_TIME, over: [], after: [a, b].flatMap((x) => x ? line(x) : []),
        data: { edge: readable(p.edge(r.row)), live: p.live?.(r.row) ?? true, level: strictest(p.level, ...[from, to].flatMap((e) => "outside" in e ? [e.level] : [])), ...(a ? { from: [keyFor(a)] } : { from_outside: told(from) }), ...(b ? { to: [keyFor(b)] } : { to_outside: told(to) }), origin: r.origin } });
      continue;
    }
    const from = begins(r), ended = over(r), heir = next.get(r), tied = heirOf(key), audience = level(r), about = p.about?.(r.row), source = about && where(about), body = bodyOf(r);
    if (!began(r)) note(r, "has no readable start date");
    const unclear = p.to !== undefined && r.row[p.to] != null && !ended;
    if (unclear) note(r, "has an end date that is no date, so nobody can tell whether it still holds, and it counts as unverified");
    const says = p.standing?.(r.row), known_ = STANDINGS.find((x) => x === says);
    if (says !== undefined && !known_) note(r, "has a standing nobody knows, so it counts as unverified");
    const until = ended ? ended > from ? ended : new Date(Date.parse(from) + 1).toISOString() : MAX_TIME, named = heir && !tied && linkable(keyFor(heir)) && !stricter(known(keyFor(heir)), audience) ? heir : undefined;
    const copied = source && source !== r && source.plan.as === "entry" && !stays.has(source) && linkable(keyFor(source)) ? source : undefined;
    wants.set(me, { row: r, me, key, kind: p.kind, title: p.kind.replace("memory_", "Host "), audience, told: audience, from, to: heir && tied === keyFor(heir) && begins(heir) < until ? begins(heir) : until,
      ...(heir && heirs.has(r) ? { heir: keyFor(heir) } : tied && heir && tied === keyFor(heir) ? { heir: tied } : {}), over: [], after: [named, copied].flatMap((x) => x ? line(x) : []),
      data: { text: said(r) || "(empty)", standing: replaced.has(r) ? "superseded" : ended ? "invalidated" : unclear ? "unverified" : known_ ?? "unverified", origin: r.origin, ...(body ? { bytes: body.toString("base64") } : {}), ...(named ? { replaced_by: [keyFor(named)] } : {}), ...(copied ? { about: [keyFor(copied)] } : {}) } });
  }
  for (const [r] of heirs) { const heir = wants.get(nameOf(next.get(r)!)); heir?.over.push(keyFor(r)); heir?.after.push(nameOf(r)); }
  const held = [...stays].map(([row, why]): Held => ({ row, why, ...(row.plan.as === "held" ? {} : { key: keyFor(row) }), standing: replaced.has(row) ? "superseded" : "unverified" }));
  for (const { row, why } of held) note(row, why + ", so it stays with the host");
  return { wants, findings, held };
}

/** Everything in which an entry differs from what its source row implies. */
function differs(w: Want, s: Stand): string[] {
  const [p] = s.pieces, out: string[] = [];
  if (s.title !== w.title || !s.bare) out.push("title");
  if (s.audience !== w.audience) out.push("audience");
  if (s.pieces.length !== 1 || p?.layer !== 0 || p.from !== w.from || p.to !== w.to) out.push("validity");
  if (s.successor !== w.heir) out.push("supersession");
  for (const f of new Set([...Object.keys(w.data), ...Object.keys(s.data)])) if (canonical(w.data[f]) !== canonical(s.data[f])) out.push(f);
  return out;
}
type Origin = { scope: string; table: string; id: string[]; cells: Row };
/** The source row an entry says it was made from. Undefined where it says no such thing. Anyone who may edit it could have written that, so it proves nothing by itself. */
function originOf(s: Stand): Origin | undefined {
  const o = typeof s.data.origin === "string" ? fields(parse(s.data.origin)) : undefined, cells = fields(o?.cells);
  if (!o || !cells || typeof o.scope !== "string" || typeof o.table !== "string" || !Array.isArray(o.id) || !o.id.every((x): x is string => typeof x === "string")) return undefined;
  const row: Row = {};
  for (const [c, v] of Object.entries(cells)) { if (v !== null && typeof v !== "string") return undefined; row[c] = v; }
  return { scope: o.scope, table: o.table, id: o.id, cells: row };
}
const digestIn = (s: Stand) => sha256(String(s.data.origin));
/** The row an entry stands for, by a name that its own key bears out. Otherwise only the key is known. */
const rowOf = (s: Stand, secret: string) => { const o = originOf(s); return o && s.key === (s.kind === "memory_edge" ? tieKey(o, secret) : keyOf(o, s.kind)) ? identityText(o) : s.key; };
/** What stands here for a row the source no longer has. */
const gone = (scope: string, wants: Map<string, Want>, held: Held[], { all, ledger, secret }: Standing) => {
  const here = new Set([...[...wants.values()].map((w) => w.key), ...held.flatMap((h) => h.key ?? [])]);
  return [...all.values()].filter((s) => s.pieces.length && !here.has(s.key) && (s.key in ledger || originOf(s)?.scope === scope)).map((s) => ({ key: s.key, row: rowOf(s, secret) }));
};

const startOf = (p: TablePlan, cells: Row) => dateOf(p, cells, p.as === "edge" ? p.at : p.as === "entry" ? p.from : undefined) ?? EPOCH;
/** The plan of the row an entry was made from, if the key bears that out, with when it began and the key of what the source says replaced it. */
function madeFrom(s: Stand, plan: Plan, secret: string): { start: string; heir?: string } | undefined {
  const o = originOf(s), p = o && Object.hasOwn(plan, o.table) ? plan[o.table] : undefined;
  if (!o || !p || rowOf(s, secret) !== identityText(o)) return undefined;
  const heir = heirKey({ identity: o, row: o.cells, plan: p });
  return { start: startOf(p, o.cells), ...(heir ? { heir } : {}) };
}
/** Whether `near` would find an entry to stand exactly as it does. */
function isPlain(s: Stand, plan: Plan, secret: string): boolean {
  const [p] = s.pieces, from = madeFrom(s, plan, secret);
  return !!p && !!from && !s.foreign && s.pieces.length === 1 && p.layer === 0 && p.rev === s.last && s.base === s.last && p.from === from.start && (s.successor === undefined || s.successor === from.heir);
}

export type Receipt = { run: string; ids: string[]; pending: number };
type Sent = { ids: string[]; pending: number };
const REPLACED = "was replaced here, and the library edits nothing that was replaced. Undo what replaced it and carry again: ";
/** Whether what was carried of a row that is held now is out of everyone's way. */
const putAway = (h: Held, s: Stand) => openTo(s) === "restricted" && (s.foreign || s.kind === "memory_edge" || s.data.standing === h.standing);
/** These entries with every tie that names one and every copy of what one says. */
function around(all: Map<string, Stand>, keys: string[]): Set<string> {
  const naming = new Map<string, string[]>(), out = new Set(keys);
  for (const s of all.values()) for (const k of linksOf(s.data)) { const l = naming.get(k); if (l) l.push(s.key); else naming.set(k, [s.key]); }
  for (const key of out) for (const n of naming.get(key) ?? []) out.add(n);
  return out;
}
/** Closes entries to all but whoever sees everything, each together with every tie that names it and every copy of what it says, in one change. Gives those the library does not let anyone edit. */
async function shut(kb: Host, actor: Actor, { space, all, now }: Standing, keys: string[], opts: { run?: string; /** Called before anything is written. Gives the key to send it under. */ begin?: () => Promise<string>; /** What some of them read as from now on. */ standing?: Map<string, Held["standing"]> } = {}): Promise<Sent & { left: string[]; closed: string[] }> {
  const ops: Op<HostKinds>[] = [], left: string[] = [], done: Stand[] = [];
  for (const key of around(all, keys)) {
    const s = all.get(key);
    const standing = s?.foreign || s?.kind === "memory_edge" ? undefined : opts.standing?.get(key);
    if (!s?.pieces.length || openTo(s) === "restricted" && (standing === undefined || s.data.standing === standing)) continue;
    if (frozen(s, now)) { left.push(key); continue; }
    // For the whole time it covers, so that one that has ended is not brought back. No period is named, for it is closed also if someone ended it meanwhile.
    ops.push({ op: "update", space, key, base: s.base, correct: true, set: { audience: "restricted", ...(s.kind === "memory_edge" ? { data: { level: "restricted" as const } } : standing ? { data: { standing } } : {}) } });
    done.push(s);
    if (standing) s.data = { ...s.data, standing };
  }
  if (!ops.length) return { ids: [], pending: 0, left, closed: [] };
  const idempotency_key = await opts.begin?.(), r = await kb.submit(actor, { reason: "close to all but whoever sees everything", ops, ...(opts.run ? { run: opts.run } : {}), ...(idempotency_key ? { idempotency_key } : {}) });
  if (r.status === "published") for (const s of done) { if (s.kind === "memory_edge") s.data = { ...s.data, level: "restricted" }; s.audience = "restricted"; s.base = ++s.last; s.pieces = s.pieces.map((p) => ({ ...p, rev: s.last })); }
  return { ids: [r.id], pending: r.status === "published" ? 0 : 1, left, closed: done.map((s) => s.key) };
}
/** Closes one entry with everything that names it. The carrier leaves it closed, whatever the source says. */
export async function close(kb: Host, actor: Actor, carrier: Actor, scope: string, key: string): Promise<{ closed: string[]; left: string[]; pending: number }> {
  const { closed, left, pending } = await shut(kb, actor, await standing(kb, actor, scope, carrier.id), [key]);
  return { closed, left, pending };
}

export type Done = { receipts: Receipt[]; findings: Finding[]; held: Held[]; /** Rows that were changed or undone here since, and were left as they are. */ conflicts: Finding[]; /** Rows the source no longer has, which stay. */ gone: string[]; /** Rows that were undone here and are back, since the host asked for them. */ again: string[]; made: number; updated: number; closed: number; same: number };
type Limits = { stop?: (step: number) => void; again?: string[]; lines?: number; share?: number };
/**
 * Makes the AKB say what the source says, row by row, and touches nothing that says it already. So the same call goes on where a
 * stopped one left off. What a person undid here stays undone, unless `again` names the row. The secret stays when an import is taken back, or its ties would get new names.
 */
export async function carry(kb: Host, actor: Actor, snap: Snapshot, opts: Limits = {}): Promise<Done> {
  if (snap.unplanned.length) throw new Error("no plan for " + snap.unplanned.map((u) => u.table).join(", ") + "; nothing was carried");
  let is = await standing(kb, actor, snap.scope);
  const { space } = is, passed = is.secret || !is.free ? [] : SECRETS.slice(0, SECRETS.indexOf(is.free));
  if (!is.secret) {
    if (!is.free) throw new AkbError("CONFLICT", "every name for the secret of the carrier was used in this space before, and none is ever free again, so nothing was carried. Add a name to SECRETS and carry again: " + SECRETS.join(", "));
    await kb.submit(actor, { reason: "a secret for the names of ties", ops: [{ op: "create", space, key: is.free, kind: "memory_secret", title: "Secret of the carrier", audience: "restricted", data: { text: randomBytes(32).toString("hex") } }] });
    is = await standing(kb, actor, snap.scope);
    if (!is.secret) throw new Error("the secret needs someone whose changes count at once; nothing was carried");
  }
  if (is.damaged) throw new AkbError("CONFLICT", "a record of the carrier was changed by someone else or does not hold together, so nobody can tell what is its own. A person can undo that change: " + is.refused.map((r) => r.row).join(", "));
  return bring(kb, actor, is, snap, opts, passed);
}

/**
 * What the library tells of one space since some event. It is a `clash` if anything there that the carrier keeps was changed, other than its own mark, and `stray` if something else there names others.
 * This is not all there was. `changes` leaves out what is wholly over and got a correction or a successor, and `published` leaves out a change that also touches a space the
 * carrier may not enter. So nothing rests on its silence: `near` compares each row with how the last carry left it, and `end` counts the events.
 */
async function since(kb: Host, actor: Actor, space: string, seq: number, key: string, rev: number): Promise<{ head: number; clash: boolean; stray: boolean }> {
  const { head, changes, more } = await kb.changes(actor, { since: seq, spaces: [space], limit: LOOKED }), entry = (c: typeof changes[number]) => c.after ?? c.before;
  // A record of someone else counts under whatever name, for a full carry refuses it.
  const isKept = (c: typeof changes[number]) => isCarried(c.key) || entry(c)?.kind === "memory_record";
  return { head, clash: more || changes.some((c) => isKept(c) && !(c.key === key && c.after?.rev === rev)), stray: changes.some((c) => { const e = entry(c); return !isKept(c) && (!e || linksOf(e.data).length > 0); }) };
}

/** What the AKB holds of these rows and of what stands in their place, and nothing else. Whatever is not just as the last carry left it is a reason to carry the whole scope. */
async function near(kb: Host, actor: Actor, snap: Snapshot, asked: Identity[], named: Named, share: number): Promise<Standing & { mark: Base & { says: Mark } }> {
  const space = spaceOf(snap.scope), now = new Date().toISOString(), record = async (key: string) => { const e = await kb.get(actor, key, { spaces: [space], kind: "memory_record", raw: true }); return e?.key === key ? { rev: e.rev, text: e.data.text } : undefined; };
  let secret = "", mark: Base & { says: Mark } | undefined;
  for (const k of SECRETS) {
    const e = await kb.get(actor, k, { spaces: [space], kind: "memory_secret", raw: true }), key = e && markName(e.data.text), held = key ? await record(key) : undefined, says = held && markOf(held.text);
    // Only the carrier can have written it, so it also vouches for the secret its name is made with.
    const by = key && says ? await kb.trace(actor, key, { spaces: [space] }) : null;
    if (e && held && says && by?.author === actor.id && !by.approved_by.length) { secret = e.data.text; mark = { rev: held.rev, live: true, says }; break; }
  }
  if (!mark) throw new Unsure("nothing here tells where the last carry ended");
  // Whoever may not enter `main` is not told every name an entry holds.
  if (actor.spaces && !actor.spaces.includes("main")) throw new Unsure("this actor is not told everything that an entry names");
  // Asked before anything is read, so that whatever comes later counts as done meanwhile.
  const { says } = mark, letters = lettersFor(says.rows, share), seen = (await kb.checkpoint())?.seq ?? 0;
  // At the later state already: this very carry was done before.
  if (says.mark !== named.since && says.mark !== snap.mark) throw new Unsure("the last carry ended at another state of the source than the changes begin at");
  if (says.share !== share) throw new Unsure("the ledger is in parts of another size");
  if (says.until <= now) throw new Unsure("time has changed something since the last carry");
  const all = new Map<string, Stand>(), ledger: Ledger = {}, parts: Standing["parts"] = new Map(), looked = new Set<string>();
  const source = new Map(snap.rows.map((r) => [keyIn(r.identity, r.plan, secret), r])), told = new Set(named.rows.map(identityText));
  const keys = new Set([...source.keys(), ...asked.flatMap((id) => { const p = snap.plan[id.table]; return p ? [keyIn(id, p, secret)] : []; })]);
  // Rows that stay with the host have no key.
  keys.delete("");
  for (const key of keys) {
    const at = partName(secret, key, letters);
    if (!looked.has(at)) {
      looked.add(at);
      const r = await record(at), part = r && partOf(r.text);
      if (r && !part) throw new Unsure("a part of the ledger does not hold together");
      if (r && part) { Object.assign(ledger, part); parts.set(at, { rev: r.rev, live: true, text: r.text }); }
    }
    const was = ledger[key], [v] = await kb.history(actor, key, { space });
    if (was === undefined && v) throw new Unsure("something stands under the name of a row that was never carried");
    if (was === undefined) continue;
    const r = source.get(key);
    if (r && r.digest !== bare(was) && !told.has(identityText(r.identity))) throw new Unsure("a row says something else than at the last carry and was not named");
    if (!v || /^-?\*/.test(was)) throw new Unsure("a row was changed or undone here, or could not follow the source");
    const s: Stand = { key, kind: v.kind, title: v.title, audience: v.audience, bare: !v.tags.length && !v.pinned, data: v.data, base: v.rev, last: v.rev, pieces: [], foreign: false, undone: false }, from = madeFrom(s, snap.plan, secret);
    const e = from && await kb.get(actor, key, { spaces: [space], at: from.start, raw: true });
    if (!from || !e || e.key !== key || e.rev !== v.rev || e.override || e.valid.from !== from.start || !was.endsWith(bare(was) + leftAt(v.rev, e.valid.to ?? MAX_TIME))) throw new Unsure("a row does not stand as the last carry left it");
    s.pieces.push({ rev: v.rev, layer: 0, from: from.start, to: e.valid.to ?? MAX_TIME });
    // A successor of what was over already changes nothing else about it. Reading the old name leads to it when it is in force: at once, now, or for good.
    if (e.valid.to && !/^-?\^/.test(was)) for (const at of [e.valid.to, now, "9999-01-01T00:00:00.000Z"]) { const x = await kb.get(actor, key, { spaces: [space], at, raw: true }); if (x && x.key !== key) throw new Unsure("a row was replaced here since the last carry"); }
    if (/^-?\^/.test(was)) {
      if (!from.heir) throw new Unsure("a row does not say what replaced it");
      if (r && heirKey(r) !== from.heir) throw new Unsure("the library keeps another successor than the source names now");
      s.successor = from.heir;
      // Nothing that is carried leads over a row that is gone.
      if (r) keys.add(from.heir);
    }
    all.set(key, s);
  }
  const { head, clash, stray } = await since(kb, actor, space, says.seq, markName(secret), mark.rev);
  if (clash) throw new Unsure("something that the carrier keeps here was changed since the last carry");
  return { space, secret, free: undefined, now, person: actor.kind === "human", all, carrier: actor.id, refused: [], damaged: false, open: [], unfinished: false, own: [], sent: new Map(), ledger, parts, made: [], seen,
    // Beside the mark itself something was done somewhere, and it may be an entry that is over and names others, of which nothing here tells.
    mark: { ...mark, says: { ...says, stray: says.stray || stray || head !== says.seq + 1 } } };
}
/** Asked before the first change: what only a look at everything could answer. */
async function mayBeShort(kb: Host, actor: Actor, { space, all, person }: Standing, { rows, share, stray }: Mark, wants: Map<string, Want>, shutting: string[]) {
  let fresh = 0;
  for (const w of wants.values()) {
    const s = all.get(w.key);
    if (!s) fresh++;
    else if (!person && stricter(s.audience, w.audience)) throw new Unsure("something opens to more readers, and only the whole store tells whether a person was asked before");
  }
  if (lettersFor(rows + fresh, share) !== lettersFor(rows, share)) throw new Unsure("the ledger has grown and is parted anew");
  if (shutting.length && stray) throw new Unsure("something is closed, and what names it cannot all be found");
  for (const key of around(all, shutting)) {
    if (all.get(key)?.kind === "memory_edge") continue;
    const by = await kb.trace(actor, key, { spaces: [space] }), here = space + "/";
    if (!by?.citation.startsWith(here + key + "@") || by.used_by.some((c) => c.startsWith(here) && !all.has(c.slice(here.length, c.lastIndexOf("@"))))) throw new Unsure("something is closed that is named by what the source no longer has, or that is not in force");
  }
}

export type NamedDone = Done & { /** Why the whole scope was carried and not only the named rows. */ whole?: string; /** What was read of the source. */ read: Read };
/**
 * Carries the rows that changed between two states of the source, with all that touches them. It ends as a full carry would, by the same rules, and reads only what is
 * concerned, with every version there ever was of it, in a process that stays open. A new one first loads the whole AKB. `held`, `gone` and the findings tell of the concerned rows alone. Wherever it is not certain
 * of that, it carries the whole scope and says why in `whole`. What it cannot notice is a changed row that is missing from `named` and that no named row touches: that stays as it was here until a full carry.
 * The last carry must have been one that knew the state of the source, so the first is always a full one. While the library keeps another successor of a row than the source names,
 * every carry of that scope is a full one. So is the next one after anyone else did anything in the AKB while a carry ran, in whatever space.
 */
export async function carryNamed(kb: Host, actor: Actor, from: Source, named: Named, opts: Limits = {}): Promise<NamedDone> {
  const read: Read = { rows: 0, unindexed: [] }, { path, scope, plan, mine, mark } = from;
  await guard(kb, actor, spaceOf(scope));
  try {
    if (opts.again?.length) throw new Unsure("a row that was undone here is asked for by name");
    if (actor.kind === "agent") throw new Unsure("an agent is not the carrier, whatever its id");
    const { snap, asked } = readNamed(from, named, read);
    if (snap.unplanned.length) throw new Unsure("the source has a table that the plan does not know");
    const is = await near(kb, actor, snap, asked, named, opts.share ?? SHARE);
    if (within(path, mark) !== named.at) throw new Unsure("the source moved while it was read");
    return { ...await bring(kb, actor, is, snap, opts, [], is.mark.says), read };
  } catch (e) {
    // What closes or replaces something cannot be left out as one row can. A full carry goes on from there.
    const whole = e instanceof Unsure ? e.message : wasLate(e) ? "a row was changed or replaced here while it was carried" : undefined;
    if (whole === undefined) throw e;
    const snap = readStore(path, scope, plan, mine, mark);
    return { ...await carry(kb, actor, snap, opts), whole, read: { rows: read.rows + snap.rows.length, unindexed: read.unindexed } };
  }
}

/** The carry itself, of a whole scope or, with where the last one ended, of what `near` found. */
async function bring(kb: Host, actor: Actor, is: Standing, snap: Snapshot, { stop, again = [], lines = LINES, share = SHARE }: Limits, passed: string[], last?: Mark): Promise<Done> {
  const { space, all, now, secret } = is, asked = new Set(again), wanted = new Set([...all.values()].filter((s) => s.undone && asked.has(rowOf(s, secret))));
  for (const s of wanted) s.undone = s.foreign = false;
  const { wants, findings, held } = prepare(snap, is), left = gone(snap.scope, wants, held, is);
  findings.push(...is.refused, ...passed.map((row) => ({ row, what: "is a name for the secret of the carrier that was used before and is not in force, so the secret has another" })));
  const out: Done = { receipts: [], findings, held, conflicts: [], gone: left.map((g) => g.row), again: [], made: 0, updated: 0, closed: 0, same: 0 };
  for (const row of out.gone) findings.push({ row, what: "is gone from the source, and stays here" });
  // A receipt is begun before the first change and gets the ids after the last, so one that was never finished tells that a carry was stopped.
  let step = 0, imports = 0, begun = false;
  const seed = randomBytes(32).toString("hex"), name = runOf(seed), book: Book = { seed, done: false, ids: [] };
  // One that is not in force was ended or undone, and is written again whatever its period was.
  const record = (key: string, says: Book | Ledger | Mark, at?: Base): Op<HostKinds> => { const data = { text: canonical(says) }; return at ? { op: "update", space, key, base: at.rev, ...(at.live ? {} : { valid: { from: now } }), set: { data } } : { op: "create", space, key, kind: "memory_record", title: "Record of the carrier", audience: "restricted", data }; };
  // Every change of this carry is one event.
  let events = 0;
  const keep = async (ops: Op<HostKinds>[]) => { const r = await kb.submit(actor, { reason: "a record of the carrier", ops }); events++; if (r.status !== "published") throw new Error("the records of the carrier need someone whose changes count at once"); };
  const begin = async () => { if (!begun) await keep([record(receiptKey(seed, 0), book)]); begun = true; };
  const receipt = (use: Use, run: string, { ids, pending }: Sent) => { book.ids.push(...ids.map((id) => use + id)); const last = out.receipts.at(-1); if (last?.run === run) { last.ids.push(...ids); last.pending += pending; } else if (ids.length) out.receipts.push({ run, ids, pending }); };

  // First what fewer may read from now on, also where someone changed the text since. What was carried of a row that is held now is put away with it.
  const away = new Map(held.flatMap((h) => { const s = h.key === undefined ? undefined : all.get(h.key); return s?.pieces.length && !putAway(h, s) ? [[s.key, h.standing] as const] : []; }));
  const shutting = [...away.keys(), ...[...wants.values()].filter((w) => { const s = all.get(w.key); return w.audience === "restricted" && !!s?.pieces.length && stricter(w.audience, s.audience); }).map((w) => w.key)];
  if (last) await mayBeShort(kb, actor, is, last, wants, shutting);
  for (let i = 0; i < shutting.length; i += BATCH) {
    stop?.(step);
    step++;
    const done = await shut(kb, actor, is, shutting.slice(i, i + BATCH), { run: name, begin: async () => { await begin(); return sealed(seed, "c-" + step); }, standing: away });
    out.closed += done.closed.length;
    events += done.ids.length;
    receipt("c", name, done);
    for (const h of held) if (h.key !== undefined && done.left.includes(h.key)) findings.push({ row: identityText(h.row.identity), what: REPLACED + "audience" });
  }

  const levels = new Map<string, number>();
  const level = (me: string): number => { let l = levels.get(me); if (l === undefined) { levels.set(me, 0); levels.set(me, l = 1 + Math.max(-1, ...(wants.get(me)?.after ?? []).map(level))); } return l; };
  const place = (w: Want) => [w.kind === "memory_edge" ? 1 : 0, level(w.me), all.has(w.key) || w.over.length ? 1 : 0] as const;
  const byKey = new Map([...wants.values()].map((w) => [w.key, w]));
  const order = [...wants.values()].map((w) => ({ w, at: place(w) })).sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1] || a.at[2] - b.at[2] || (a.w.me < b.w.me ? -1 : 1)).map((x) => x.w);
  let part: Want[] = [];
  const entry = (w: Want) => ({ key: w.key, space, kind: w.kind, title: w.title, audience: w.audience, valid: { from: w.from, ...(w.to < MAX_TIME ? { to: w.to } : {}) }, data: w.data }) as MigrationRecord<HostKinds>["entry"];
  const evidence = (w: Want) => [{ type: "system" as const, ref: w.me }];
  const stands = (w: Want, rev: number, successor?: string) => { all.set(w.key, { key: w.key, kind: w.kind, title: w.title, audience: w.audience, bare: true, data: w.data, base: rev, last: rev, pieces: [{ rev, layer: 0, from: w.from, to: w.to }], foreign: false, undone: false, ...(successor ? { successor } : {}) }); };
  const flush = async () => {
    if (!part.length) return;
    stop?.(step);
    step++;
    // The history shows this to every reader: a key they can see, and one date for all. A hash of the row would let someone confirm a guess.
    await begin();
    const batch = batchOf(seed, imports++, part.length), records = part.map((w): MigrationRecord<HostKinds> => ({ id: w.key, date: "1970-01-01", sources: evidence(w), entry: entry(w) }));
    const { digest } = await importRecords(kb, actor, batch, records), r = await importRecords(kb, actor, batch, records, { apply: digest }), results = r.results ?? [];
    events += results.length;
    receipt("w", r.run, { ids: results.map((x) => x.id), pending: results.filter((x) => x.status !== "published").length });
    for (const w of part) stands(w, 1);
    out.made += part.length;
    part = [];
  };
  const send = async (w: Want, ops: Op<HostKinds>[], base: number): Promise<boolean> => {
    await flush();
    stop?.(step);
    step++;
    const what = "w-" + sha256(JSON.stringify([w.key, base, ops])), before = is.sent.get(what);
    if (before !== undefined && before !== "published") { findings.push({ row: w.me, what: before === "pending" ? "waits for a person to agree" : "was put to a person before, and is " + before }); return false; }
    await begin();
    const sub: Submission<HostKinds> = { reason: "carry what the source says now", run: name, evidence: evidence(w), ops, idempotency_key: sealed(seed, what) }, r = await kb.submit(actor, sub), done = r.status === "published";
    events++;
    if (!done) findings.push({ row: w.me, what: "waits for a person to agree" });
    receipt("w", name, { ids: [r.id], pending: done ? 0 : 1 });
    return done;
  };
  /** Someone else was first, so the row stays as they left it. What follows it is made beside it and does not replace it. */
  const leave = (w: Want, what: string) => {
    const conflict = { row: w.me, what: "was changed, ended or replaced here while it was carried, so it stays as it is: " + what }, next = byKey.get(w.heir ?? "");
    out.conflicts.push(conflict); findings.push(conflict);
    if (next) next.over = next.over.filter((key) => key !== w.key);
  };
  /** Whether an entry still stands as this carry read or wrote it last. */
  const still = async (s: Stand) => { for (const p of s.pieces) { const e = await kb.get(actor, s.key, { spaces: [space], at: p.from, raw: true }); if (!e || e.key !== s.key || e.rev !== p.rev || e.valid.from !== p.from || (e.valid.to ?? MAX_TIME) !== p.to) return false; } return true; };
  for (const w of order) {
    const s = all.get(w.key);
    if (!s) {
      if (w.over.length) {
        await flush();
        // The library lets what has ended be replaced, and replacing names no period. So each is looked at once more, also one that needed no change or was changed a moment ago. Only an end set between this look and the change goes unseen.
        for (const key of w.over) { const old = byKey.get(key), o = all.get(key); if (old && o && !await still(o)) leave(old, "supersession"); }
      }
      if (!w.over.length) { part.push(w); if (part.length === BATCH) await flush(); continue; }
      const replaces = w.over.map((key) => ({ space, key, base: all.get(key)?.base ?? 1 }));
      if (await send(w, [{ op: "supersede", replaces, ...entry(w) }], 0)) {
        stands(w, 1);
        out.made++;
        // The library ends what is replaced when its successor begins.
        for (const key of w.over) {
          const o = all.get(key), was = byKey.get(key);
          if (o) { o.successor = w.key; o.pieces = o.pieces.map((p) => ({ ...p, to: p.to < w.from ? p.to : w.from })); }
          if (was && w.from < was.to) was.to = w.from;
        }
      }
      continue;
    }
    // A successor that is made later in this same carry is not missing yet.
    const what = differs(w, s).filter((d) => d !== "supersession" || all.has(w.heir ?? "") || s.successor !== undefined);
    if (!what.length) { out.same++; continue; }
    if (s.foreign) { const conflict = { row: w.me, what: (s.undone ? "was undone here, so it stays as it is unless the host asks for it by name: " : "was changed here since, so it stays as it is: ") + what.join(", ") }; out.conflicts.push(conflict); findings.push(conflict); continue; }
    const moved = what.includes("validity");
    if (frozen(s, now) || s.successor !== w.heir && s.successor !== undefined || s.successor && moved) { findings.push({ row: w.me, what: REPLACED + what.join(", ") }); continue; }
    const set = { title: w.title, audience: w.audience, tags: [], pinned: false, data: { ...Object.fromEntries(Object.keys(s.data).map((f) => [f, null])), ...w.data } };
    // Both parts of a change are judged by how the row stood before it, so the period is the one from before the first part ends it.
    const start = s.pieces.map((p) => p.from).sort()[0], on = { space, key: w.key, base: s.base }, read = periodOf(s, now);
    const ops: Op<HostKinds>[] = moved ? [...(start ? [{ op: "retire" as const, ...on, from: start }] : []), { op: "update", ...on, ...read, valid: { from: w.from, ...(w.to < MAX_TIME ? { to: w.to } : {}) }, set }] : [{ op: "update", ...on, ...read, correct: true, set }];
    let done: boolean;
    try { done = await send(w, ops, s.last); } catch (e) {
      if (!wasLate(e)) throw e;
      leave(w, what.join(", "));
      continue;
    }
    if (done) {
      stands(w, s.last + 1, s.successor);
      if (wanted.has(s)) out.again.push(w.me); else out.updated++;
    }
  }
  await flush();

  // Last what only the carrier reads: whose the changes are, and what the source held.
  const ops: Op<HostKinds>[] = [], rows: [key: string, digest: string][] = [];
  for (const b of [...is.open, ...begun ? [{ key: receiptKey(seed, 0), rev: 1, live: true, book }] : []])
    for (let n = 0; n === 0 || n * lines < b.book.ids.length; n++) { const says: Book = { seed: b.book.seed, done: true, ids: b.book.ids.slice(n * lines, (n + 1) * lines) }; ops.push(n ? record(receiptKey(b.book.seed, n), says) : record(b.key, says, b)); }
  const heldAt = new Map([...[...wants.values()].map((w) => [w.key, w.row.digest] as const), ...held.flatMap((h) => h.key === undefined ? [] : [[h.key, h.row.digest] as const]), ...left.flatMap((g) => { const was = all.get(g.key)?.late ?? is.ledger[g.key]; return was === undefined ? [] : [[g.key, bare(was)] as const]; })]);
  const stays = new Map(held.flatMap((h) => h.key === undefined ? [] : [[h.key, h] as const]));
  for (const [key, digest] of heldAt) {
    const s = all.get(key), w = byKey.get(key), h = stays.get(key);
    if (s) rows.push([key, (s.pieces.length && digestIn(s) === digest ? "" : "-") + (isPlain(s, snap.plan, secret) && (w ? !differs(w, s).length : !h || putAway(h, s)) ? "" : "*") + (s.successor ? "^" : "") + digest + leftAt(s.last, s.pieces[0]?.to)]);
  }
  // Of the parts that were looked at, the rows nobody asked for stay as they are.
  const total = last ? last.rows + rows.filter(([key]) => !(key in is.ledger)).length : rows.length, letters = lettersFor(total, share);
  if (last) for (const [key, was] of Object.entries(is.ledger)) if (!all.has(key)) rows.push([key, was]);
  const split = new Map<string, Ledger>();
  for (const [key, digest] of rows) { const at = partName(secret, key, letters); let p = split.get(at); if (!p) split.set(at, p = {}); p[key] = digest; }
  for (const key of is.parts.keys()) if (!split.has(key)) split.set(key, {});
  for (const [key, p] of split) if (is.parts.get(key)?.text !== canonical(p)) ops.push(record(key, p, is.parts.get(key)));
  if (ops.length) await keep(ops);
  if (snap.mark !== undefined && !is.refused.length) await end(snap.mark);
  return out;

  /** Writes down where this carry ended. Not while a row waits for a person or has another successor here than in the source, or if anyone else did anything meanwhile, for the library does not tell the carrier of everything: then the next carry is a full one. */
  async function end(mark: string) {
    if ([...wants.values()].some((w) => !all.has(w.key))) return;
    // What leads through a successor that only the library still knows, no look at the source would find.
    if (snap.rows.some((r) => { const s = all.get(keyIn(r.identity, r.plan, secret)); return s?.successor !== undefined && s.successor !== heirKey(r); })) return;
    const here = new Set([...byKey.keys(), ...stays.keys()]), times = [...snap.rows.flatMap((r) => (r.plan.as === "edge" ? [r.plan.at] : r.plan.as === "entry" ? [r.plan.from, r.plan.to] : []).map((c) => dateOf(r.plan, r.row, c))), ...[...all.values()].flatMap((s) => s.pieces.flatMap((p) => [p.from, p.to]))];
    const until = times.reduce<string>((a, t) => t !== undefined && t > now && t < a ? t : a, last?.until ?? MAX_TIME), key = markName(secret), had = is.mark;
    const seq = (await kb.checkpoint())?.seq ?? 0, stray = last?.stray || [...all.values()].some((s) => !here.has(s.key) && s.pieces.length > 0 && linksOf(s.data).length > 0 && openTo(s) !== "restricted" && !inForce(s, now));
    if (seq !== is.seen + events) return;
    const says: Mark = { mark, seq, rows: total, share, until, stray };
    // Nothing new to say: then a repeat writes nothing, however much was done in other spaces. The next one sees by the old number that something was.
    if (!events && had?.says && canonical({ ...says, seq: had.says.seq, stray: had.says.stray }) === canonical(had.says) && !(await since(kb, actor, space, had.says.seq, key, had.rev)).clash) return;
    await keep([record(key, says, had)]);
  }
}

export type Proof = { /** Something is proven, nothing is missing, changed or left over, no record is refused, no carry is unfinished, and no table that nobody planned for holds a row. What is held is still not proven. */ ok: boolean; /** How many rows stand exactly as the source implies. */ proven: number; /** A carry was stopped before its end, or its ledger was undone. */ unfinished: boolean; /** Tables with rows that nobody planned for. */ unplanned: { table: string; rows: number }[]; tables: Record<string, { source: number; /** Rows that stand exactly as the source implies. */ proven: number; /** Rows that stay with the host. Nothing is proven of them. */ held: number; digest: string; equal: boolean }>;
  /** How many readings were compared: every proven row as each kind of reader is told of it. */ readings: number;
  missing: string[]; changed: Finding[]; /** What the source no longer has, and whatever else the carrier made in any space this actor may read. */ extra: string[]; /** Records in this space that are not the carrier's, or not whole. */ refused: Finding[]; /** Rows that stay with the host, each with its reason. */ held: Finding[] };
/** What readers are told of one entry, beside what the source implies: its text, dates, standing, audience and links, and nothing at all for those it is not for. Gives what is wrong, for each kind of reader. */
async function readings(kb: Host, actor: Actor, space: string, now: string, w: Want): Promise<string[]> {
  const current = w.from <= now && now < w.to, out: string[] = [];
  for (const audience of LEVELS) {
    const e = await kb.get({ ...actor, audience }, w.key, { spaces: [space], ...(current ? {} : { at: w.from }) }), may = !stricter(w.audience, audience);
    if (!may || !e) { if (may || e) out.push(may ? "not told to " + audience : "told to " + audience); continue; }
    const links = ["from", "to", "replaced_by", "about"], data = e.data as Json;
    const same = e.key === w.key && e.title === w.title && e.audience === w.audience && e.valid.from === w.from && (e.valid.to ?? MAX_TIME) === w.to
      && Object.entries(w.data).every(([f, v]) => f === "origin" ? data[f] === (audience === "restricted" ? v : undefined) : links.includes(f) && !current || canonical(data[f]) === canonical(v))
      && (!current || links.every((f) => f in w.data || !(f in data)));
    if (!same) out.push("reads differently to " + audience);
  }
  return out;
}
/** Compares what is in force, and what readers are told of it, with a fresh read of the source: every cell, and all that follows from them. */
export async function prove(kb: Host, actor: Actor, snap: Snapshot): Promise<Proof> {
  const is = await standing(kb, actor, snap.scope), { wants, held } = prepare(snap, is), left = gone(snap.scope, wants, held, is), out: Proof = { ok: false, proven: 0, unfinished: is.unfinished, unplanned: snap.unplanned.filter((u) => u.rows), tables: {}, readings: 0, missing: [], changed: [], extra: left.map((g) => g.row), refused: is.refused, held: held.map((h) => ({ row: identityText(h.row.identity), what: h.why })) };
  const known = new Set([...[...wants.values(), ...left].map((x) => x.key), ...held.flatMap((h) => h.key ?? [])]), mine = new Map([[is.space, true]]);
  for (const { space, key } of is.made) {
    // Of a space that is not theirs they are told nothing, not even that something is there.
    if (!mine.has(space)) mine.set(space, await kb.list(actor, { spaces: [space], limit: 1 }).then(() => true, (e: unknown) => { if (e instanceof AkbError && e.code === "DENIED") return false; throw e; }));
    if (space === is.space ? !known.has(key) : mine.get(space)) out.extra.push(space === is.space ? key : space + "/" + key);
  }
  const back = new Map<string, string[]>(Object.keys(snap.tables).map((t) => [t, []])), given = new Map<Level, Map<string, Served>>();
  for (const audience of LEVELS) given.set(audience, new Map((await served(kb, actor, { ...actor, audience }, snap.scope)).map((t) => [t.key, t])));
  /** What `graph` tells each kind of reader of a tie. */
  const serving = (w: Want): string[] => w.kind !== "memory_edge" || w.from > is.now ? [] : LEVELS.flatMap((audience) => {
    const t = given.get(audience)!.get(w.key), may = !stricter(w.told, audience), end = (held: unknown, outside: unknown): Name => Array.isArray(held) ? { key: String(held[0]) } : { outside: String(outside) };
    if (!t || !may) return t ? ["served to " + audience] : may ? ["not served to " + audience] : [];
    return canonical([t.edge, t.live, t.from, t.to]) === canonical([String(w.data.edge), w.data.live === true, end(w.data.from, w.data.from_outside), end(w.data.to, w.data.to_outside)]) ? [] : ["served differently to " + audience];
  });
  for (const w of wants.values()) {
    const s = is.all.get(w.key);
    if (!s?.pieces.length) { out.missing.push(w.me); continue; }
    let what = differs(w, s);
    if (!what.length) { what = [...await readings(kb, actor, is.space, is.now, w), ...serving(w)]; out.readings += LEVELS.length; }
    if (what.length) out.changed.push({ row: w.me, what: what.join(", ") }); else back.get(w.row.identity.table)!.push(sha256(String(s.data.origin)));
  }
  for (const h of held) { const s = h.key === undefined ? undefined : is.all.get(h.key); if (s?.pieces.length && !putAway(h, s)) out.changed.push({ row: identityText(h.row.identity), what: "stays with the host, and what was carried of it before is not put away yet" }); }
  for (const [t, { rows, digest }] of Object.entries(snap.tables)) {
    const all = back.get(t)!, now = sha256(all.sort().join("\n"));
    out.proven += all.length;
    out.tables[t] = { source: rows, proven: all.length, held: held.filter((h) => h.row.identity.table === t).length, digest: now, equal: now === digest && all.length === rows };
  }
  for (const { table, rows } of out.unplanned) out.tables[table] = { source: rows, proven: 0, held: 0, digest: "", equal: false };
  out.ok = out.proven > 0 && !is.unfinished && !(out.missing.length + out.changed.length + out.extra.length + out.refused.length + out.unplanned.length);
  return out;
}

/** One end of a tie, as a reader is told of it: an entry here, or the name of something the host keeps. */
export type Name = { key: string } | { outside: string };
export type Tie = { edge: string; live: boolean; other: Name; /** Only for whoever may read everything: the entry itself is a record of the carrier. */ citation?: string };
export type Graph = { from: Map<string, Tie[]>; to: Map<string, Tie[]> };
const point = (n: Name) => "key" in n ? "=" + n.key : "~" + n.outside;
type Served = { key: string; edge: string; live: boolean; from: Name; to: Name; citation: string };
/**
 * The ties one reader may be told of. The host reads them, and the reader is asked about both ends as they stand now, so a tie is gone
 * the moment someone restricts an end, by whatever way. Whoever may read everything can still open the entries themselves.
 */
async function served(kb: Host, host: Actor, reader: Actor, scope: string): Promise<Served[]> {
  const spaces = [spaceOf(scope)], known = new Map<string, boolean>(), out: Served[] = [];
  if (!kb.schema.canRead(host.audience, "restricted")) throw new AkbError("DENIED", "only whoever may read everything can serve ties");
  // Refused here if the space is not theirs.
  await kb.list(reader, { spaces, limit: 1 });
  const may = async (n: Name) => { if ("outside" in n) return true; let yes = known.get(n.key); if (yes === undefined) known.set(n.key, yes = await kb.get(reader, n.key, { spaces }) !== null); return yes; };
  const end = (held?: string[], outside?: string): Name | undefined => held?.[0] !== undefined ? { key: held[0] } : outside === undefined ? undefined : { outside };
  for (const f of await kb.list(host, { spaces, kind: "memory_edge", limit: 1_000_000 })) {
    const e = await kb.get(host, f.key, { spaces, kind: "memory_edge" }), from = end(e?.data.from, e?.data.from_outside), to = end(e?.data.to, e?.data.to_outside);
    if (!e || !from || !to || !kb.schema.canRead(reader.audience, e.data.level ?? "restricted") || !await may(from) || !await may(to)) continue;
    out.push({ key: e.key, edge: String(e.data.edge), live: e.data.live === true, from, to, citation: e.citation });
  }
  return out;
}
/** Every tie one reader may know of, read once by the host and good until the next change. No tag or index names an end, since that would outlast its closing. */
export async function graph(kb: Host, host: Actor, reader: Actor, scope: string): Promise<Graph> {
  const out: Graph = { from: new Map(), to: new Map() }, full = kb.schema.canRead(reader.audience, "restricted");
  const add = (m: Map<string, Tie[]>, at: Name, t: Tie) => { const k = point(at), list = m.get(k); if (list) list.push(t); else m.set(k, [t]); };
  for (const { edge, live, from, to, citation } of await served(kb, host, reader, scope)) {
    const tie = { edge, live, ...(full ? { citation } : {}) };
    add(out.from, from, { ...tie, other: to });
    add(out.to, to, { ...tie, other: from });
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

/** The value a cell stands for, as the database driver takes it. Bytes that are none go in as empty text and are cast, since a driver may take an empty buffer for no value. */
const value = (c: Cell) => { const s = c?.slice(1) ?? ""; return c === null ? null : c[0] === "i" ? BigInt(s) : c[0] === "r" ? Number(s) : c[0] === "t" || !s ? s : Buffer.from(s, "base64"); };
/**
 * The way back, as old as the last carry: writes the rows that stand in one scope into empty tables, from what the AKB holds and nothing else.
 * All of them or none: whatever goes wrong, the tables stay as they were. Each row must be, to the byte, what the source held at the last carry. If one
 * was damaged or taken away here since, nothing is written, and the error names it: undo that, or carry again. A row that did not follow the source even
 * then is in `left` and not written. One that was corrected here is written as the source had it. Either is named in `edited` if someone edited it, for that stays behind.
 * Rows the source no longer had are written, since this may be all that is left of them.
 */
export async function writeBack(kb: Host, actor: Actor, scope: string, db: DatabaseSync): Promise<{ written: number; left: Finding[]; edited: Finding[] }> {
  const { all, ledger, unfinished, damaged, secret } = await standing(kb, actor, scope), left: Finding[] = [], edited: Finding[] = [], wrong: string[] = [], rows: Origin[] = [];
  if (damaged) throw new AkbError("CONFLICT", "a record of the carrier was changed by someone else or does not hold together, so no row can be compared; nothing was written");
  if (unfinished) throw new AkbError("CONFLICT", "a carry was stopped before its end, or its ledger was undone, so nobody can tell which rows are out of date; carry again first");
  for (const [key, was] of Object.entries(ledger)) {
    const s = all.get(key), o = s && originOf(s), row = s ? rowOf(s, secret) : key;
    if (s?.foreign && !s.undone) edited.push({ row, what: "was edited here, and the edit is not written" });
    if (was.startsWith("-")) left.push({ row, what: "was undone here, or said something else in the source at the last carry, so its older bytes here are not written" });
    else if (!s?.pieces.length || !o || o.scope !== scope || digestIn(s) !== bare(was) || row !== identityText(o)) wrong.push(row);
    else rows.push(o);
  }
  if (wrong.length) throw new AkbError("CONFLICT", "not what the last carry left here, so nothing was written: " + wrong.sort().join(", "));
  for (const s of all.values()) if (s.pieces.length && !(s.key in ledger) && originOf(s)?.scope === scope) left.push({ row: s.key, what: "says that it is a row of the source, and was never carried" });
  db.exec("BEGIN");
  try {
    for (const { table, cells } of rows) {
      const columns = Object.keys(cells);
      db.prepare("INSERT INTO " + name(table) + " (" + columns.map(name).join(",") + ") VALUES (" + columns.map((c) => cells[c]?.[0] === "x" ? "CAST(? AS TEXT)" : cells[c] === "b" ? "CAST(? AS BLOB)" : "?").join(",") + ")").run(...columns.map((c) => value(cells[c] ?? null)));
    }
    db.exec("COMMIT");
  } catch (e) {
    // A commit that is refused leaves the transaction open. Some failures have ended it already.
    if (db.isTransaction) db.exec("ROLLBACK");
    throw e;
  }
  return { written: rows.length, left, edited };
}

/**
 * Takes back everything the carrier wrote in one scope, newest first, by the ids in its private receipts. Each change must be the carrier's own and
 * of this space. Whatever else a receipt names stays, and is named in `refused`. Work of others stays, whatever run it
 * names, and what cannot be undone beneath it is in `skipped`. Called again, it goes on where it stopped.
 * A change that only looks like one of a stopped carry and also touches another project is left alone and not reported, since even a notice without a name would show it.
 */
export async function takeBack(kb: Host, person: Actor, carrier: Actor, scope: string) {
  const undone: string[] = [], skipped: { id: string; why: string }[] = [], { own, refused } = await standing(kb, person, scope, carrier.id);
  for (const id of own) try { await kb.undo(person, id, "take back the import"); undone.push(id); } catch (e) { if (!(e instanceof AkbError)) throw e; skipped.push({ id, why: e.message }); }
  return { undone, skipped, refused };
}
