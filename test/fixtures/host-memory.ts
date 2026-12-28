// A host's memory and documents, carried from its own SQLite store into an AKB row by row and proved equal afterwards.
// The host owns this schema and plan. The library knows nothing of them, and the source is only ever read.
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { AkbError, defineSchema, importRecords, type Actor, type Akb, type MigrationRecord, type Op, type Submission } from "../../src/index.ts";
import { MOST } from "../../src/limits.ts";
import type { Json } from "../../src/schema.ts";
import { MAX_TIME, canonical, digest as digestOf, sha256, toTime } from "../../src/util.ts";

export const GLOBAL_SPACE = "shared:host", BATCH = 250;
/** What an entry holds beside its text and its source row: a standing, and the keys it names. */
const ROOM = 1_000;
/** Where the secret of a space, the receipts of its carries, and the list of rows whose bytes here are out of date stand. */
export const SECRET = "host.secret", RECEIPT = "host.receipt.", OUTDATED = "host.outdated";
/** How many ids or keys one record holds. */
const LINES = 10_000;

/** Proposed and unverified rows are never told as accepted ones. */
export const STANDINGS = ["proposed", "accepted", "superseded", "invalidated", "unverified"] as const;
const text = { type: "string" }, link = { "x-akb-relation": "link" }, origin = { type: "string", "x-akb-audience": "restricted", description: "The source row, cell by cell, with its identity" };
const row = (description: string) => ({
  description, spaces: ["project", "shared"], required: ["text", "standing", "origin"],
  fields: { text, standing: { enum: [...STANDINGS] }, origin, replaced_by: { ...link, description: "What replaced this, where the library itself could not tie the two" }, about: { ...link, description: "The entry this repeats something of" } },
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
      spaces: ["project", "shared"], required: ["edge", "live", "level", "origin"],
      // The library judges a tie by its own audience, so one that readers could open would still be listed after someone restricted an end of it.
      // Hence every tie is restricted, and only `graph` tells readers of it, once it has asked whether they may know both ends. `level` is the rest of what decides.
      fields: { edge: text, live: { type: "boolean" }, level: { enum: ["internal", "personal", "restricted"] }, from: link, to: link, from_outside: text, to_outside: text, origin },
    },
    memory_record: { description: "What the carrier keeps for itself: which changes are its own, and which rows are out of date here", spaces: ["project", "shared"], required: ["text"], fields: { text } },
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
  { memory_secret: { text: string }; memory_record: { text: string }; memory_edge: { edge: string; live: boolean; level: Level; from?: string[]; to?: string[]; from_outside?: string; to_outside?: string; origin: string } };
/** Columns the host knows to be UTC where their text does not say so. Without that, a row with such a date stays with the host. */
type Utc = { utc?: string[] };
export type TablePlan =
  | Utc & { as: "entry"; kind: Kind; key: string[]; says: string[]; from: string; to?: string; successor?: string; /** The column a successor is named by, when it is not the key. */ successorBy?: string; standing?: (r: Row) => string | undefined;
      level: Level; /** Rows that need more than their table does. */ closed?: (r: Row) => boolean; /** Another row this one repeats something of. It is never more open than that one. */ about?: (r: Row) => End | undefined }
  | Utc & { as: "edge"; key: string[]; from: (r: Row) => End; to: (r: Row) => End; edge: (r: Row) => string; at?: string; level: Level; /** False for a tie the host has ended but keeps. */ live?: (r: Row) => boolean }
  | { as: "held"; key: string[]; why: string };
export type Plan = Record<string, TablePlan>;
export type Carried = { identity: Identity; digest: string; origin: string; row: Row; plan: TablePlan };
export type Finding = { row: string; what: string };
/** A row that stays with the host, and why. */
export type Held = { row: Carried; why: string; /** What it would be called here. None for a table that is not carried at all. */ key?: string; /** What it reads as from now on if it was carried before. */ standing: "superseded" | "unverified" };
export type Snapshot = { scope: string; rows: Carried[]; tables: Record<string, { rows: number; digest: string; as: "entry" | "edge" | "held"; why?: string }>; /** Tables of the host that its plan does not know. */ unplanned: { table: string; rows: number }[]; digest: string };

const name = (s: string) => '"' + s.replaceAll('"', '""') + '"';
/** Only ASCII, and no brace or bracket inside a string, so stored text never reads as an embedded fact or a mark, and no normalization can change it. */
const quoted = (s: string) => JSON.stringify(s).replace(/[{[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
const encoded = (id: Identity, cells: Row) => "{\"scope\":" + quoted(id.scope) + ",\"table\":" + quoted(id.table) + ",\"id\":[" + id.id.map(quoted).join(",") + "],\"cells\":{" +
  Object.keys(cells).sort().map((c) => quoted(c) + ":" + (cells[c] === null ? "null" : quoted(cells[c]!))).join(",") + "}}";
/** Letters only: a key never carries a version, and digits of a hash can look like one. */
const lettered = (s: string) => sha256(s).slice(0, 40).replace(/[0-9]/g, (d) => String.fromCharCode(103 + Number(d)));
export const identityText = ({ scope, table, id }: Identity) => [scope, table, ...id].map((p) => encodeURIComponent(p.toWellFormed())).join("/");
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

/** Everything the store holds in tables of these names, from one read transaction. A table the plan does not know is reported, never skipped. */
export function readStore(path: string, scope: string, plan: Plan, mine: RegExp): Snapshot {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("BEGIN");
    const found = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => String(r.name)).filter((t) => mine.test(t));
    const out: Snapshot = { scope, rows: [], tables: {}, unplanned: found.filter((t) => !Object.hasOwn(plan, t)).map((table) => ({ table, rows: Number(db.prepare("SELECT count(*) AS n FROM " + name(table)).get()!.n) })), digest: "" };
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
    out.digest = digestOf({ scope, tables: out.tables, unplanned: out.unplanned });
    db.exec("COMMIT");
    return out;
  } finally { db.close(); }
}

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
const readable = (s: string) => s.replaceAll("\0", " ").replaceAll("{{", "{ {").replace(/\[(?=unavailable)/g, "(");

type Host = Akb<HostKinds>;
type Piece = { rev: number; layer: number; from: string; to: string };
/** Where one entry stands in the AKB, in force or not. */
export type Stand = { key: string; kind: string; title: string; audience: string; /** No tags, and not pinned. */ bare: boolean; data: Json;
  /** The revision an edit has to name, and the last one there is. */ base: number; last: number;
  /** Every period it is published for. None when all of it was undone. */ pieces: Piece[];
  /** What the library says replaced it. */ successor?: string;
  /** Someone else changed it after this carrier did. */ foreign: boolean };
/** A change of the carrier: "w" for one that wrote, "c" for one that closed. A closing says only who may read, not what is said, so it never counts as having written a row again. */
type Use = "w" | "c";
type Book = { seed: string; done: boolean; /** The use and id of every change set. */ ids: string[] };
export type Standing = { space: string; secret: string; now: string; person: boolean; all: Map<string, Stand>;
  /** The receipts this actor began and never finished, with what was found of them. */ open: { key: string; base: number; book: Book }[]; /** Whether anyone has such a receipt. */ unfinished: boolean;
  /** The carrier's own changes that count now, newest first. */ own: string[]; /** What became of each change this actor sent under a key. */ sent: Map<string, string>;
  /** Keys whose bytes here are not what the source held at the last carry. */ outdated: { list: string[]; /** The last revision of each record of them. */ revs: Map<string, number> } };
const inForce = (s: Stand, now: string) => s.pieces.some((p) => p.from <= now && now < p.to);
/** The library does not edit an entry whose successor has taken over. */
const frozen = (s: Stand, now: string) => !!s.successor && !s.pieces.some((p) => p.to > now);

/** Who may be told of an entry. For a tie its own field says so, beside its ends. */
const openTo = (s: Stand) => s.kind === "memory_edge" ? String(s.data.level) : s.audience;
/** A key for sending that only the holder of the secret can make, so a change can be told as the carrier's own when a crash kept its id from the receipt. */
const signed = (secret: string, use: Use, what: string) => use + what + sha256(secret + "\n" + use + what);
/** The names of the imports of one carry, in order. */
const batchOf = (seed: string, n: number) => sha256(seed + " import " + n), importRun = (author: string, batch: string) => "migration-" + digestOf([author, batch]);
const recordKey = (start: string, name: string, n: number) => start + (n || start === RECEIPT ? (start === RECEIPT ? "" : ".") + lettered(name + " " + n) : "");

/** What one scope of the AKB holds. Only for whoever may read everything. */
export async function standing(kb: Host, actor: Actor, scope: string): Promise<Standing> {
  const space = spaceOf(scope), now = new Date().toISOString();
  if (!kb.schema.canRead(actor.audience, "restricted")) throw new AkbError("DENIED", "only whoever may read everything carries, proves or closes");
  const secret = (await kb.history(actor, SECRET, { space })).at(-1)?.data.text, { tables } = await kb.dump(), all = new Map<string, Stand>();
  const by = <T,>(list: T[] | undefined, key: (x: T) => unknown) => { const m = new Map<unknown, T[]>(); for (const x of list ?? []) { const k = key(x), l = m.get(k); if (l) l.push(x); else m.set(k, [x]); } return m; };
  const revs = by(tables.akb_revision, (r) => r.entry_id), pubs = by(tables.akb_publication, (p) => p.entry_id), heirs = by(tables.akb_successor, (s) => s.entry_id), sets = by(tables.akb_changeset, (c) => c.published_seq), names = new Map<unknown, string>(tables.akb_entry?.map((e) => [e.id, String(e.key)]));
  // A run is a label anyone may use. What is the carrier's own is told by the ids in its private receipts, and only for changes by the author of that receipt.
  const key = typeof secret === "string" ? secret : "", uses = new Map<string, Use>(), open: Standing["open"] = [], outdated: Standing["outdated"] = { list: [], revs: new Map() }, ids = new Map((tables.akb_changeset ?? []).map((c) => [String(c.id), c]));
  let unfinished = false;
  for (const e of tables.akb_entry ?? []) {
    const versions = e.space === space && e.kind === "memory_record" ? (revs.get(e.id) ?? []).sort((a, b) => Number(a.rev) - Number(b.rev)) : [], last = versions.at(-1);
    if (!last || last.audience !== "restricted") continue;
    const says = (JSON.parse(String(last.data)) as { text: string }).text, at = String(e.key), author = String(last.author_id);
    if (at.startsWith(OUTDATED)) { outdated.list.push(...JSON.parse(says) as string[]); outdated.revs.set(at, Number(last.rev)); continue; }
    if (!at.startsWith(RECEIPT) || versions.some((v) => v.author_id !== last.author_id)) continue;
    const book = JSON.parse(says) as Book;
    if (!book.done) {
      // The carrier was stopped before it could write the ids down. Its imports have names made from the seed, and everything else a signed key.
      const mine = (tables.akb_changeset ?? []).filter((c) => c.author_id === last.author_id), runs = new Set(mine.map((c) => c.run)), imports = new Set<unknown>();
      for (let n = 0, run = importRun(author, batchOf(book.seed, 0)); runs.has(run); run = importRun(author, batchOf(book.seed, ++n))) imports.add(run);
      for (const c of mine) {
        const sent = String(c.idempotency_key ?? ""), use = sent[0] === "c" ? "c" : "w";
        if (imports.has(c.run) && sent.startsWith(c.run + "-")) book.ids.push("w" + c.id); else if (sent.length === 129 && sent === signed(key, use, sent.slice(1, 65))) book.ids.push(use + c.id);
      }
      unfinished = true;
      if (author === actor.id) open.push({ key: at, base: Number(last.rev), book });
    }
    for (const x of book.ids) if (ids.get(x.slice(1))?.author_id === last.author_id) uses.set(x.slice(1), x[0] === "c" ? "c" : "w");
  }
  for (const e of tables.akb_entry ?? []) {
    if (e.space !== space || e.key === SECRET || e.kind === "memory_record") continue;
    const mine = (pubs.get(e.id) ?? []), versions = (revs.get(e.id) ?? []).sort((a, b) => Number(a.rev) - Number(b.rev)), last = versions.at(-1);
    if (!last) continue;
    // Whoever touched it last, leaving out what was undone since.
    let ours = 0, theirs = 0;
    for (const seq of new Set([...mine, ...heirs.get(e.id) ?? []].flatMap((p) => [p.published_seq, p.retired_seq]))) for (const c of seq === null ? [] : sets.get(seq) ?? []) {
      const use = uses.get(String(c.id));
      if (c.undone_seq !== null || use === "c") continue;
      if (use === "w") ours = Math.max(ours, Number(seq)); else theirs = Math.max(theirs, Number(seq));
    }
    const rev = new Map<unknown, typeof last>(versions.map((r) => [r.id, r]));
    const pieces = mine.filter((p) => p.retired_seq === null).map((p): Piece & { id: unknown } => ({ id: p.revision_id, rev: Number(rev.get(p.revision_id)?.rev), layer: Number(p.layer), from: String(p.valid_from), to: String(p.valid_to) })).sort((a, b) => b.layer - a.layer || (a.from < b.from ? -1 : 1));
    const said = rev.get((pieces.find((p) => p.from <= now && now < p.to) ?? pieces.find((p) => p.from > now) ?? pieces.at(-1))?.id ?? last.id) ?? last, open = pieces.filter((p) => p.to > now).map((p) => p.rev);
    const heir = names.get((heirs.get(e.id) ?? []).find((s) => s.retired_seq === null)?.successor_id ?? "");
    all.set(String(e.key), { key: String(e.key), kind: String(e.kind), title: String(said.title), audience: String(said.audience), bare: said.tags === "[]" && Number(said.pinned) === 0, data: JSON.parse(String(said.data)) as Json,
      base: open.length ? Math.max(...open) : Number(last.rev), last: Number(last.rev), pieces: pieces.map(({ id: _, ...p }) => p), ...(heir ? { successor: heir } : {}), foreign: theirs > ours });
  }
  outdated.list.sort();
  const own = [...uses.keys()].map((id) => ids.get(id)!).filter((c) => c.status === "published" && c.undone_seq === null).sort((a, b) => Number(b.published_seq) - Number(a.published_seq)).map((c) => String(c.id));
  return { space, secret: key, now, person: actor.kind === "human", all, open, unfinished, own, outdated, sent: new Map((tables.akb_changeset ?? []).flatMap((c) => c.author_id === actor.id && c.idempotency_key ? [[String(c.idempotency_key), String(c.status)] as const] : [])) };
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
export function prepare(snap: Snapshot, { secret, all, now, person }: Pick<Standing, "secret" | "all" | "now" | "person">): Prepared {
  const findings: Finding[] = [], stays = new Map<Carried, string>(), wants = new Map<string, Want>(), names = new Map(snap.rows.map((r) => [r, identityText(r.identity)]));
  const nameOf = (r: Carried) => names.get(r)!, note = (r: Carried, what: string) => { findings.push({ row: nameOf(r), what }); };
  const at = new Map(snap.rows.map((r) => [nameOf(r), r])), keys = new Map(snap.rows.map((r) => [r, r.plan.as === "edge" ? tieKey(r.identity, secret) : r.plan.as === "entry" ? keyOf(r.identity, r.plan.kind) : ""]));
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
  const heirEnd = (r: Carried): End | undefined => { const p = r.plan, to = p.as === "entry" && p.successor ? r.row[p.successor] : undefined; return p.as !== "entry" || !plain(to) ? undefined : { table: r.identity.table, id: to!, ...(p.successorBy ? { by: p.successorBy } : {}) }; };
  const told = (e: End) => readable("outside" in e ? e.outside : identityText({ scope: snap.scope, table: e.table, id: [...e.by ? [e.by] : [], e.id] }));
  const said = (r: Carried) => r.plan.as === "entry" ? r.plan.says.map((c) => plain(r.row[c])).filter(Boolean).map(readable).join("\n\n") : "";
  const fits = (r: Carried) => nameOf(r).length <= MOST.evidenceRef && ROOM + JSON.stringify(r.plan.as === "edge" ? [readable(r.plan.edge(r.row)), told(r.plan.from(r.row)), told(r.plan.to(r.row)), r.origin] : [said(r), r.origin]).length <= MOST.data;
  for (const r of snap.rows) {
    const p = r.plan, vague = p.as === "held" ? undefined : (p.as === "edge" ? [p.at] : [p.from, p.to]).find((c) => c !== undefined && !p.utc?.includes(c) && zoneless(r.row[c]));
    if (p.as === "held") stays.set(r, p.why);
    else if (!fits(r)) stays.set(r, "is too large for one entry");
    else if (vague !== undefined) stays.set(r, "has a date without a zone in " + vague + ", and the plan does not call that column UTC");
  }
  // Two rows that share what something names them by: nothing tells which is meant, so neither they nor what names them is carried.
  for (const r of snap.rows) {
    const p = r.plan;
    if (p.as === "held" || stays.has(r)) continue;
    for (const e of p.as === "edge" ? [p.from(r.row), p.to(r.row)] : [heirEnd(r), p.about?.(r.row)]) {
      const same = e ? answers(e) : [];
      if (same.length < 2 || !e || !("by" in e)) continue;
      stays.set(r, "names a row by " + e.by + ", and more than one answers to it");
      for (const x of same) if (!stays.has(x)) stays.set(x, "shares its " + e.by + " with another row, and something names it by that");
    }
  }
  const date = (r: Carried, column: string | undefined) => column === undefined || r.plan.as === "held" ? undefined : instant(r.row[column], r.plan.utc?.includes(column));
  const began = (r: Carried) => (r.plan.as === "entry" ? date(r, r.plan.from) : undefined), begins = (r: Carried) => began(r) ?? "1970-01-01T00:00:00.000Z";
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

  /** Who may read a row, as the source says. A tie is as private as its more private end. An end that should be here and is not may have been private. */
  const level = (r: Carried, deep = 0): Level => {
    if (r.plan.as !== "entry" || r.plan.closed?.(r.row) || deep > LEVELS.length) return "restricted";
    const about = r.plan.about?.(r.row), end = about && where(about);
    return about ? strictest(r.plan.level, "outside" in about ? about.level : end && !stays.has(end) ? known(keyFor(end), deep + 1) : "restricted") : r.plan.level;
  };
  /** Opening something to more readers needs a person, so until one agrees it stays as closed as it is. */
  const waits = (r: Carried, s: Stand | undefined, deep = 0) => !person && !!s && stricter(s.audience, level(r, deep));
  /** The key of what the library says, or will say, replaced a row. */
  const heirs = new Map<Carried, string>();
  const heirOf = (key: string) => all.get(key)?.successor ?? (rows.has(key) ? heirs.get(rows.get(key)!) : undefined);
  /** Who may know of an entry as it will stand, or of what it leads to. */
  const known = (key: string, deep = 0): Level => {
    const r = rows.get(key), s = all.get(key), heir = heirOf(key);
    return strictest(r ? level(r, deep) : "internal", ...(s && (!r || s.foreign || waits(r, s, deep)) ? [s.audience] : []), ...(heir ? [known(heir, deep)] : []));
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
      wants.set(me, { row: r, me, key, kind: "memory_edge", title: "Tie", audience: "restricted", told: strictest(p.level, ...ends.map((e) => e.level)), from: began ?? "1970-01-01T00:00:00.000Z", to: MAX_TIME, over: [], after: [a, b].flatMap((x) => x ? line(x) : []),
        data: { edge: readable(p.edge(r.row)), live: p.live?.(r.row) ?? true, level: strictest(p.level, ...[from, to].flatMap((e) => "outside" in e ? [e.level] : [])), ...(a ? { from: [keyFor(a)] } : { from_outside: told(from) }), ...(b ? { to: [keyFor(b)] } : { to_outside: told(to) }), origin: r.origin } });
      continue;
    }
    const from = begins(r), ended = over(r), heir = next.get(r), tied = heirOf(key), audience = level(r), about = p.about?.(r.row), source = about && where(about);
    if (!began(r)) note(r, "has no readable start date");
    const unclear = p.to !== undefined && r.row[p.to] != null && !ended;
    if (unclear) note(r, "has an end date that is no date, so nobody can tell whether it still holds, and it counts as unverified");
    const says = p.standing?.(r.row), known_ = STANDINGS.find((x) => x === says);
    if (says !== undefined && !known_) note(r, "has a standing nobody knows, so it counts as unverified");
    const until = ended ? ended > from ? ended : new Date(Date.parse(from) + 1).toISOString() : MAX_TIME, named = heir && !tied && linkable(keyFor(heir)) && !stricter(known(keyFor(heir)), audience) ? heir : undefined;
    const copied = source && source !== r && source.plan.as === "entry" && !stays.has(source) && linkable(keyFor(source)) ? source : undefined;
    wants.set(me, { row: r, me, key, kind: p.kind, title: p.kind.replace("memory_", "Host "), audience, told: audience, from, to: heir && tied === keyFor(heir) && begins(heir) < until ? begins(heir) : until,
      ...(heir && heirs.has(r) ? { heir: keyFor(heir) } : tied && heir && tied === keyFor(heir) ? { heir: tied } : {}), over: [], after: [named, copied].flatMap((x) => x ? line(x) : []),
      data: { text: said(r) || "(empty)", standing: replaced.has(r) ? "superseded" : ended ? "invalidated" : unclear ? "unverified" : known_ ?? "unverified", origin: r.origin, ...(named ? { replaced_by: [keyFor(named)] } : {}), ...(copied ? { about: [keyFor(copied)] } : {}) } });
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
/** The source row an entry was made from. Undefined for what the host's people wrote here themselves. */
function originOf(s: Stand): Origin | undefined {
  const { origin } = s.data;
  if (typeof origin !== "string" || !origin.startsWith("{")) return undefined;
  try { const o = JSON.parse(origin) as Partial<Origin>; return typeof o.scope === "string" && typeof o.table === "string" && Array.isArray(o.id) && o.cells ? o as Origin : undefined; } catch { return undefined; }
}
/** What stands here for a row the source no longer has. */
const gone = (scope: string, wants: Map<string, Want>, held: Held[], all: Map<string, Stand>) => {
  const here = new Set([...wants.keys(), ...held.map((h) => identityText(h.row.identity))]);
  return [...all.values()].flatMap((s) => { const o = s.pieces.length ? originOf(s) : undefined, me = o?.scope === scope ? identityText(o) : undefined; return me !== undefined && !here.has(me) ? [me] : []; });
};

export type Receipt = { run: string; ids: string[]; pending: number };
type Sent = { ids: string[]; pending: number };
const REPLACED = "was replaced here, and the library edits nothing that was replaced. Undo what replaced it and carry again: ";
/** Whether what was carried of a row that is held now is out of everyone's way. */
const putAway = (h: Held, s: Stand) => openTo(s) === "restricted" && (s.foreign || s.kind === "memory_edge" || s.data.standing === h.standing);
/** Closes entries to all but whoever sees everything, each together with every tie that names it and every copy of what it says, in one change. Gives those the library does not let anyone edit. */
async function shut(kb: Host, actor: Actor, { space, all, now }: Standing, keys: string[], opts: { run?: string; /** Called before anything is written. Gives the key to send it under. */ begin?: () => Promise<string>; /** What some of them read as from now on. */ standing?: Map<string, Held["standing"]> } = {}): Promise<Sent & { left: string[]; closed: string[] }> {
  const naming = new Map<string, Stand[]>(), todo = new Set(keys), ops: Op<HostKinds>[] = [], left: string[] = [], done: Stand[] = [];
  for (const s of all.values()) for (const f of ["from", "to", "about"]) for (const k of Array.isArray(s.data[f]) ? s.data[f] : []) naming.set(String(k), [...naming.get(String(k)) ?? [], s]);
  for (const key of todo) {
    const s = all.get(key);
    for (const n of naming.get(key) ?? []) todo.add(n.key);
    const standing = s?.foreign || s?.kind === "memory_edge" ? undefined : opts.standing?.get(key);
    if (!s?.pieces.length || openTo(s) === "restricted" && (standing === undefined || s.data.standing === standing)) continue;
    if (frozen(s, now)) { left.push(key); continue; }
    // For the whole time it covers, so that one that has ended is not brought back.
    ops.push({ op: "update", space, key, base: s.base, correct: true, set: { audience: "restricted", ...(s.kind === "memory_edge" ? { data: { level: "restricted" as const } } : standing ? { data: { standing } } : {}) } });
    done.push(s);
    if (standing) s.data = { ...s.data, standing };
  }
  if (!ops.length) return { ids: [], pending: 0, left, closed: [] };
  const idempotency_key = await opts.begin?.(), r = await kb.submit(actor, { reason: "close to all but whoever sees everything", ops, ...(opts.run ? { run: opts.run } : {}), ...(idempotency_key ? { idempotency_key } : {}) });
  if (r.status === "published") for (const s of done) { if (s.kind === "memory_edge") s.data = { ...s.data, level: "restricted" }; s.audience = "restricted"; s.base = ++s.last; }
  return { ids: [r.id], pending: r.status === "published" ? 0 : 1, left, closed: done.map((s) => s.key) };
}
/** Closes one entry with everything that names it. The carrier leaves it closed, whatever the source says. */
export async function close(kb: Host, actor: Actor, scope: string, key: string): Promise<{ closed: string[]; left: string[]; pending: number }> {
  const { closed, left, pending } = await shut(kb, actor, await standing(kb, actor, scope), [key]);
  return { closed, left, pending };
}

export type Done = { receipts: Receipt[]; findings: Finding[]; held: Held[]; /** Rows that were changed here since, and were left as they are. */ conflicts: Finding[]; /** Rows the source no longer has, which stay. */ gone: string[]; /** Rows that were undone here and are back. */ again: string[]; made: number; updated: number; closed: number; same: number };
const OPTIONAL: Partial<Record<string, string[]>> = { memory_edge: ["from", "to", "from_outside", "to_outside"] };
/**
 * Makes the AKB say what the source says, row by row, and touches nothing that says it already. So the same call goes on where a
 * stopped one left off, and carries again what was undone. The secret stays when an import is taken back, or its ties would get new names.
 */
export async function carry(kb: Host, actor: Actor, snap: Snapshot, stop?: (step: number) => void): Promise<Done> {
  if (snap.unplanned.length) throw new Error("no plan for " + snap.unplanned.map((u) => u.table).join(", ") + "; nothing was carried");
  let is = await standing(kb, actor, snap.scope);
  const { space } = is;
  if (!is.secret) {
    await kb.submit(actor, { reason: "a secret for the names of ties", ops: [{ op: "create", space, key: SECRET, kind: "memory_secret", title: "Secret of the carrier", audience: "restricted", data: { text: randomBytes(32).toString("hex") } }] });
    is = await standing(kb, actor, snap.scope);
    if (!is.secret) throw new Error("the secret needs someone whose changes count at once; nothing was carried");
  }
  const { all, now, secret } = is, { wants, findings, held } = prepare(snap, is);
  const out: Done = { receipts: [], findings, held, conflicts: [], gone: gone(snap.scope, wants, held, all), again: [], made: 0, updated: 0, closed: 0, same: 0 };
  for (const row of out.gone) findings.push({ row, what: "is gone from the source, and stays here" });
  // A receipt is begun before the first change and gets the ids after the last, so one that was never finished tells that a carry was stopped.
  let step = 0, imports = 0, begun = false;
  const seed = randomBytes(32).toString("hex"), name = "carry-" + sha256(seed), book: Book = { seed, done: false, ids: [] };
  const record = (key: string, says: unknown, base?: number): Op<HostKinds> => base === undefined ? { op: "create", space, key, kind: "memory_record", title: "Record of the carrier", audience: "restricted", data: { text: JSON.stringify(says) } } : { op: "update", space, key, base, set: { data: { text: JSON.stringify(says) } } };
  const keep = async (ops: Op<HostKinds>[]) => { const r = await kb.submit(actor, { reason: "a record of the carrier", ops }); if (r.status !== "published") throw new Error("the records of the carrier need someone whose changes count at once"); };
  const begin = async () => { if (!begun) await keep([record(recordKey(RECEIPT, seed, 0), book)]); begun = true; };
  const receipt = (use: Use, run: string, { ids, pending }: Sent) => { book.ids.push(...ids.map((id) => use + id)); const last = out.receipts.at(-1); if (last?.run === run) { last.ids.push(...ids); last.pending += pending; } else if (ids.length) out.receipts.push({ run, ids, pending }); };

  // First what fewer may read from now on, also where someone changed the text since. What was carried of a row that is held now is put away with it.
  const away = new Map(held.flatMap((h) => { const s = h.key === undefined ? undefined : all.get(h.key); return s?.pieces.length && !putAway(h, s) ? [[s.key, h.standing] as const] : []; }));
  const shutting = [...away.keys(), ...[...wants.values()].filter((w) => { const s = all.get(w.key); return w.audience === "restricted" && !!s?.pieces.length && stricter(w.audience, s.audience); }).map((w) => w.key)];
  for (let i = 0; i < shutting.length; i += BATCH) {
    stop?.(step);
    step++;
    const done = await shut(kb, actor, is, shutting.slice(i, i + BATCH), { run: name, begin: async () => { await begin(); return signed(secret, "c", sha256(seed + " " + step)); }, standing: away });
    out.closed += done.closed.length;
    receipt("c", name, done);
    for (const h of held) if (h.key !== undefined && done.left.includes(h.key)) findings.push({ row: identityText(h.row.identity), what: REPLACED + "audience" });
  }

  const levels = new Map<string, number>();
  const level = (me: string): number => { let l = levels.get(me); if (l === undefined) { levels.set(me, 0); levels.set(me, l = 1 + Math.max(-1, ...(wants.get(me)?.after ?? []).map(level))); } return l; };
  const place = (w: Want) => [w.kind === "memory_edge" ? 1 : 0, level(w.me), all.has(w.key) || w.over.length ? 1 : 0] as const;
  const order = [...wants.values()].map((w) => ({ w, at: place(w) })).sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1] || a.at[2] - b.at[2] || (a.w.me < b.w.me ? -1 : 1)).map((x) => x.w);
  let part: Want[] = [];
  const entry = (w: Want) => ({ key: w.key, space, kind: w.kind, title: w.title, audience: w.audience, valid: { from: w.from, ...(w.to < MAX_TIME ? { to: w.to } : {}) }, data: w.data }) as MigrationRecord<HostKinds>["entry"];
  const evidence = (w: Want) => [{ type: "system" as const, ref: w.me }];
  const stands = (w: Want, rev: number, successor?: string) => { all.set(w.key, { key: w.key, kind: w.kind, title: w.title, audience: w.audience, bare: true, data: w.data, base: rev, last: rev, pieces: [{ rev, layer: 0, from: w.from, to: w.to }], foreign: false, ...(successor ? { successor } : {}) }); };
  const flush = async () => {
    if (!part.length) return;
    stop?.(step);
    step++;
    // The history shows this to every reader: a key they can see, and one date for all. A hash of the row would let someone confirm a guess.
    await begin();
    const batch = batchOf(seed, imports++), records = part.map((w): MigrationRecord<HostKinds> => ({ id: w.key, date: "1970-01-01", sources: evidence(w), entry: entry(w) }));
    const { digest } = await importRecords(kb, actor, batch, records), r = await importRecords(kb, actor, batch, records, { apply: digest }), results = r.results ?? [];
    receipt("w", r.run, { ids: results.map((x) => x.id), pending: results.filter((x) => x.status !== "published").length });
    for (const w of part) stands(w, 1);
    out.made += part.length;
    part = [];
  };
  const send = async (w: Want, ops: Op<HostKinds>[], base: number): Promise<boolean> => {
    await flush();
    stop?.(step);
    step++;
    const idempotency_key = signed(secret, "w", sha256([w.key, base, canonical(JSON.parse(JSON.stringify(ops)))].join(" "))), before = is.sent.get(idempotency_key);
    if (before !== undefined && before !== "published") { findings.push({ row: w.me, what: before === "pending" ? "waits for a person to agree" : "was put to a person before, and is " + before }); return false; }
    await begin();
    const sub: Submission<HostKinds> = { reason: "carry what the source says now", run: name, evidence: evidence(w), ops, idempotency_key }, r = await kb.submit(actor, sub), done = r.status === "published";
    if (!done) findings.push({ row: w.me, what: "waits for a person to agree" });
    receipt("w", name, { ids: [r.id], pending: done ? 0 : 1 });
    return done;
  };
  for (const w of order) {
    const s = all.get(w.key);
    if (!s) {
      if (!w.over.length) { part.push(w); if (part.length === BATCH) await flush(); continue; }
      await flush();
      const replaces = w.over.map((key) => ({ space, key, base: all.get(key)?.base ?? 1 }));
      if (await send(w, [{ op: "supersede", replaces, ...entry(w) }], 0)) { stands(w, 1); out.made++; }
      continue;
    }
    // A successor that is made later in this same carry is not missing yet.
    const what = differs(w, s).filter((d) => d !== "supersession" || all.has(w.heir ?? "") || s.successor !== undefined);
    if (!what.length) { out.same++; continue; }
    if (s.foreign) { const conflict = { row: w.me, what: "was changed here since, so it stays as it is: " + what.join(", ") }; out.conflicts.push(conflict); findings.push(conflict); continue; }
    const moved = what.includes("validity");
    if (frozen(s, now) || s.successor !== w.heir && s.successor !== undefined || s.successor && moved) { findings.push({ row: w.me, what: REPLACED + what.join(", ") }); continue; }
    const set = { title: w.title, audience: w.audience, tags: [], pinned: false, data: { ...Object.fromEntries((OPTIONAL[w.kind] ?? ["replaced_by", "about"]).map((f) => [f, null])), ...w.data } };
    const start = s.pieces.map((p) => p.from).sort()[0], back = !s.pieces.length;
    if (await send(w, moved ? [...(start ? [{ op: "retire" as const, space, key: w.key, base: s.base, from: start }] : []), { op: "update", space, key: w.key, base: s.base, valid: { from: w.from, ...(w.to < MAX_TIME ? { to: w.to } : {}) }, set }] : [{ op: "update", space, key: w.key, base: s.base, correct: true, set }], s.last)) {
      stands(w, s.last + 1);
      if (back) out.again.push(w.me); else out.updated++;
    }
  }
  await flush();

  // Last what only the carrier reads: whose the changes are, and which bytes here are older than the source.
  const ops: Op<HostKinds>[] = [], old: string[] = [];
  for (const b of [...is.open, ...begun ? [{ key: recordKey(RECEIPT, seed, 0), base: 1, book }] : []])
    for (let n = 0; n === 0 || n * LINES < b.book.ids.length; n++) { const says: Book = { seed: b.book.seed, done: true, ids: b.book.ids.slice(n * LINES, (n + 1) * LINES) }; ops.push(n ? record(recordKey(RECEIPT, b.book.seed, n), says) : record(b.key, says, b.base)); }
  for (const [key, origin] of [...[...wants.values()].map((w) => [w.key, w.row.origin] as const), ...held.flatMap((h) => h.key === undefined ? [] : [[h.key, h.row.origin] as const])]) { const s = all.get(key); if (s?.pieces.length && s.data.origin !== origin) old.push(key); }
  if (old.sort().join() !== is.outdated.list.join())
    for (let n = 0; n * LINES < old.length || is.outdated.revs.has(recordKey(OUTDATED, "", n)); n++) { const key = recordKey(OUTDATED, "", n); ops.push(record(key, old.slice(n * LINES, (n + 1) * LINES), is.outdated.revs.get(key))); }
  if (ops.length) await keep(ops);
  return out;
}

export type Proof = { /** Nothing is missing, changed or left over, and no table that nobody planned for holds a row. What is held is still not proven. */ ok: boolean; /** Tables with rows that nobody planned for. */ unplanned: { table: string; rows: number }[]; tables: Record<string, { source: number; /** Rows that stand exactly as the source implies. */ proven: number; /** Rows that stay with the host. Nothing is proven of them. */ held: number; digest: string; equal: boolean }>;
  /** How many readings were compared: every proven row as each kind of reader is told of it. */ readings: number;
  missing: string[]; changed: Finding[]; extra: string[]; /** Rows that stay with the host, each with its reason. */ held: Finding[] };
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
  const is = await standing(kb, actor, snap.scope), { wants, held } = prepare(snap, is), out: Proof = { ok: false, unplanned: snap.unplanned.filter((u) => u.rows), tables: {}, readings: 0, missing: [], changed: [], extra: gone(snap.scope, wants, held, is.all), held: held.map((h) => ({ row: identityText(h.row.identity), what: h.why })) };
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
    out.tables[t] = { source: rows, proven: all.length, held: held.filter((h) => h.row.identity.table === t).length, digest: now, equal: now === digest && all.length === rows };
  }
  for (const { table, rows } of out.unplanned) out.tables[table] = { source: rows, proven: 0, held: 0, digest: "", equal: false };
  out.ok = !(out.missing.length + out.changed.length + out.extra.length + out.unplanned.length);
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
/**
 * The way back, as old as the last carry: writes the rows that stand in one scope into empty tables, from what the AKB holds and nothing else.
 * All of them or none: whatever goes wrong, the tables stay as they were. A row whose bytes the source had changed by the last carry, and which
 * could not follow, is not written but named. Rows the source no longer had are written, since they may be all that is left of it.
 */
export async function writeBack(kb: Host, actor: Actor, scope: string, db: DatabaseSync): Promise<{ written: number; left: Finding[] }> {
  const { all, outdated, unfinished } = await standing(kb, actor, scope), old = new Set(outdated.list), left: Finding[] = [];
  if (unfinished) throw new Error("a carry was stopped before its end, so nobody can tell which rows are out of date; carry again first");
  let written = 0;
  db.exec("BEGIN");
  try {
    for (const s of all.values()) {
      const o = s.pieces.length ? originOf(s) : undefined;
      if (o?.scope !== scope) continue;
      if (old.has(s.key)) { left.push({ row: identityText(o), what: "said something else in the source at the last carry, so its older bytes here are not written" }); continue; }
      const { table, cells } = o, columns = Object.keys(cells);
      db.prepare("INSERT INTO " + name(table) + " (" + columns.map(name).join(",") + ") VALUES (" + columns.map((c) => cells[c]?.[0] === "x" ? "CAST(? AS TEXT)" : "?").join(",") + ")").run(...columns.map((c) => value(cells[c]!)));
      written++;
    }
    db.exec("COMMIT");
  } catch (e) {
    // A commit that is refused leaves the transaction open. Some failures have ended it already.
    if (db.isTransaction) db.exec("ROLLBACK");
    throw e;
  }
  return { written, left };
}

/** Takes back everything the carrier wrote in one scope, by the ids in its private receipts, newest first. Work of others stays, whatever run it names, and what cannot be undone beneath it is named. Called again, it goes on where it stopped. */
export async function takeBack(kb: Host, person: Actor, scope: string) {
  const undone: string[] = [], skipped: { id: string; why: string }[] = [];
  for (const id of (await standing(kb, person, scope)).own) try { await kb.undo(person, id, "take back the import"); undone.push(id); } catch (e) { if (!(e instanceof AkbError)) throw e; skipped.push({ id, why: e.message }); }
  return { undone, skipped };
}
