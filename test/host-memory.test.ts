import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Akb, sqlite, type Actor, type Op } from "../src/index.ts";
import { DRIVERS, tmp } from "./drivers.ts";
import { MOST } from "../src/limits.ts";
import { digest, sha256 } from "../src/util.ts";
import { BATCH, GLOBAL_SPACE, HOST_SCHEMA, LEVELS, SECRETS, carry, carryNamed, close, counting, graph, identityText, instant, keyOf, plain, prove, reach, readStore, spaceOf, takeBack, tieKey, ties, writeBack, type End, type Done, type Finding, type HostKinds, type Identity, type Name, type Named, type Plan, type Row } from "./fixtures/host-memory.ts";

const loader: Actor = { id: "host", kind: "system", audience: "restricted", spaces: ["main", "project:*", "shared:*"] };
const SECRET = SECRETS[0]!;
const person: Actor = { id: "operator", kind: "human", audience: "restricted", roles: ["owner"], spaces: ["main", "project:*", "shared:*"] };
const reader = (...scopes: string[]): Actor => ({ id: "worker", kind: "agent", audience: "personal", spaces: scopes.map(spaceOf) });

/** What a graph id such as "observation:O-1" names. Anything else lies outside. */
const TABLES: Record<string, string> = { observation: "brain_observations", decision: "brain_decisions", learning: "brain_learnings", pattern: "brain_patterns" };
/** Tasks and code are the host's to show. Anything else that is not here may be something private that is gone. */
const node = (c: string | null | undefined): End => { const text = plain(c), [type, ...id] = text.split(":"); return TABLES[type!] ? { table: TABLES[type!]!, id: "t" + id.join(":") } : { outside: text, level: type === "task" || type === "symbol" ? "personal" : "restricted" }; };
/** The same the other way round: what a graph id of this row reads like, by its type and its cell. */
const called = ({ table, id: [id = null] }: Identity) => { const type = Object.keys(TABLES).find((x) => TABLES[x] === table); return type && id?.[0] === "t" ? [{ type: "t" + type, id, node: "t" + type + ":" + id.slice(1) }] : []; };
const closed = (r: Row) => plain(r.peer_id) !== "global" || !["project", "global"].includes(plain(r.peer_scope));
const task = (c: string | null | undefined): End => ({ outside: "task:" + plain(c), level: "internal" });
/** This host writes UTC into all of these, and its plan says so. */
const UTC = ["created_at", "invalid_at", "extracted_at", "attached_at"];
const PLAN: Plan = {
  brain_decisions: { as: "entry", kind: "memory_decision", key: ["id"], says: ["decision", "rationale"], from: "created_at", to: "invalid_at", utc: UTC, successor: "superseded_by", standing: (r) => plain(r.confirmation_state), level: "internal", closed },
  brain_patterns: { as: "entry", kind: "memory_pattern", key: ["id"], says: ["pattern", "context", "anti_pattern", "mitigation"], from: "extracted_at", to: "invalid_at", utc: UTC, level: "personal", closed },
  brain_learnings: { as: "entry", kind: "memory_learning", key: ["id"], says: ["insight", "application"], from: "created_at", to: "invalid_at", utc: UTC, level: "personal", closed },
  brain_observations: { as: "entry", kind: "memory_observation", key: ["id"], says: ["title", "subtitle", "narrative"], from: "created_at", to: "invalid_at", utc: UTC, successor: "superseded_by", level: "personal", closed },
  brain_sticky_notes: { as: "entry", kind: "memory_note", key: ["id"], says: ["content"], from: "created_at", utc: UTC, level: "personal" },
  brain_attention: { as: "entry", kind: "memory_note", key: ["id"], says: ["content"], from: "created_at", to: "expires_at", level: "personal" },
  docs_attachments: { as: "entry", kind: "memory_document", key: ["id"], says: ["slug", "summary", "keywords"], from: "created_at", utc: UTC, successor: "superseded_by", bytes: { body: "body", digest: "sha256" }, level: "internal" },
  brain_page_nodes: { as: "entry", kind: "memory_node", key: ["id"], says: ["label"], from: "created_at", utc: UTC, level: "personal", about: (r) => node(r.id), names: (q) => called(q).map((x) => ({ id: x.node })) },
  brain_page_edges: { as: "edge", key: ["from_id", "to_id", "edge_type"], from: (r) => node(r.from_id), to: (r) => node(r.to_id), edge: (r) => plain(r.edge_type), at: "created_at", utc: UTC, level: "personal", live: (r) => Number(plain(r.weight)) > 0, names: (q) => called(q).flatMap((x) => [{ from_id: x.node }, { to_id: x.node }]) },
  brain_memory_links: { as: "edge", key: ["memory_type", "memory_id", "task_id", "link_type"], from: (r) => node("t" + plain(r.memory_type) + ":" + plain(r.memory_id)), to: (r) => task(r.task_id), edge: (r) => plain(r.link_type), at: "created_at", utc: UTC, level: "personal", names: (q) => called(q).map((x) => ({ memory_type: x.type, memory_id: x.id })) },
  docs_attachment_refs: { as: "edge", key: ["attachment_id", "owner_type", "owner_id"], from: (r) => ({ table: "docs_attachments", id: r.attachment_id! }), to: (r) => task(r.owner_id), edge: () => "attached", at: "attached_at", utc: UTC, level: "internal", names: ({ table, id: [id = null] }) => table === "docs_attachments" ? [{ attachment_id: id }] : [] },
  brain_retrieval_log: { as: "held", key: ["id"], why: "what was looked up is telemetry, which ranks but does not say anything" },
};
const MINE = /^(brain|docs)_/;
/** Bodies of documents: a text with both kinds of line end, and bytes with a NUL that are no UTF-8. The digests were worked out by another program and written down. */
const TEXT = { bytes: Buffer.from("First text\r\nin two lines\n"), sha256: "61f1e2dc768f98271c9c03416485032134c796bcc2470297e5410fd29789aafc" };
const BINARY = { bytes: Buffer.from([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0x00, 0x65, 0x6e, 0x64]), sha256: "f8c4ccd98b22437825d6d3122f26295756abb3996b7d0f955715574cbe3912a2" };
const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function source(path: string, scope: string, extra = 0) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE brain_decisions (id TEXT PRIMARY KEY, decision TEXT NOT NULL, rationale TEXT NOT NULL, confirmation_state TEXT NOT NULL DEFAULT 'proposed', alternatives_json TEXT, created_at TEXT, invalid_at TEXT, superseded_by TEXT, supersedes TEXT, peer_id TEXT DEFAULT 'global', peer_scope TEXT DEFAULT 'project', validator_run_at INTEGER, content_hash TEXT, uid TEXT, birth_fp TEXT);
    CREATE TABLE brain_patterns (id TEXT PRIMARY KEY, pattern TEXT NOT NULL, context TEXT NOT NULL, frequency INTEGER, success_rate REAL, anti_pattern TEXT, mitigation TEXT, examples_json TEXT, extracted_at TEXT, invalid_at TEXT, peer_id TEXT DEFAULT 'global', peer_scope TEXT DEFAULT 'project');
    CREATE TABLE brain_learnings (id TEXT PRIMARY KEY, insight TEXT NOT NULL, application TEXT, confidence REAL, created_at TEXT, invalid_at TEXT, peer_id TEXT DEFAULT 'global', peer_scope TEXT DEFAULT 'project');
    CREATE TABLE brain_observations (id TEXT PRIMARY KEY, title TEXT NOT NULL, subtitle TEXT, narrative TEXT, facts_json TEXT, source_ids TEXT, times_derived INTEGER, quality_score REAL, created_at TEXT, invalid_at TEXT, superseded_by TEXT, peer_id TEXT DEFAULT 'global', peer_scope TEXT DEFAULT 'project', raw BLOB);
    CREATE TABLE brain_sticky_notes (id TEXT PRIMARY KEY, content TEXT NOT NULL, created_at TEXT);
    CREATE TABLE brain_attention (id TEXT PRIMARY KEY, content TEXT NOT NULL, tags BLOB, created_at INTEGER, expires_at INTEGER);
    CREATE TABLE docs_attachments (id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, slug TEXT, summary TEXT, keywords TEXT, doc_version INTEGER, created_at TEXT, supersedes TEXT, superseded_by TEXT, body BLOB);
    CREATE TABLE docs_attachment_refs (attachment_id TEXT, owner_type TEXT, owner_id TEXT, attached_at TEXT, attached_by TEXT, PRIMARY KEY (attachment_id, owner_type, owner_id));
    CREATE TABLE brain_page_nodes (id TEXT PRIMARY KEY, label TEXT, created_at TEXT);
    CREATE TABLE brain_page_edges (from_id TEXT, to_id TEXT, edge_type TEXT, weight REAL, created_at TEXT, reinforcement_count INTEGER, PRIMARY KEY (from_id, to_id, edge_type));
    CREATE TABLE brain_memory_links (memory_type TEXT, memory_id TEXT, task_id TEXT, link_type TEXT, created_at TEXT, PRIMARY KEY (memory_type, memory_id, task_id, link_type));
    CREATE TABLE brain_retrieval_log (id INTEGER PRIMARY KEY AUTOINCREMENT, query TEXT, entry_ids TEXT);
    CREATE INDEX edges_to ON brain_page_edges (to_id); CREATE INDEX decisions_next ON brain_decisions (superseded_by); CREATE INDEX observations_next ON brain_observations (superseded_by); CREATE INDEX documents_next ON docs_attachments (superseded_by);`);
  const add = (table: string, r: Record<string, string | number | bigint | null | Uint8Array>) => db.prepare("INSERT INTO " + table + " (" + Object.keys(r).join(",") + ") VALUES (" + Object.keys(r).map(() => "?").join(",") + ")").run(...Object.values(r));
  // The same id in every store, saying something else in each.
  add("brain_observations", { id: "O-1", title: "Port of " + scope, narrative: "The relay of " + scope + " listens on its own port", created_at: "2026-01-02 03:04:05", times_derived: 9007199254740993n, quality_score: 0.1, facts_json: '["a", {"b": null}]' });
  add("brain_observations", { id: "O-2", title: "Release v2026.12.19 (final)", narrative: "Embeds {{orchard.apple}} and [unavailable] and [unavailable x@1 #1] literally", created_at: "2026-01-03 00:00:00", quality_score: -0 });
  add("brain_observations", { id: "O-3", title: "Zażółć 🗂️ e\u0301 \u00e9", narrative: "  spaces kept \r\n", created_at: "not a date", raw: new Uint8Array([0, 255, 128]), quality_score: 1e308 });
  add("brain_observations", { id: "O-4", title: "nul\0inside", narrative: null, created_at: "2026-01-04 00:00:00", quality_score: Infinity });
  db.exec("INSERT INTO brain_observations (id, title, created_at) VALUES ('O-5', CAST(x'F09F98' AS TEXT), '2026-01-05 00:00:00')");
  add("brain_observations", { id: "O-6", title: "Private to one peer", narrative: "secret walnut", created_at: "2026-01-05 00:00:00", peer_id: "peer-seven" });
  add("brain_observations", { id: "O-7", title: "Was true once", created_at: "2026-01-05 00:00:00", invalid_at: "2026-02-05 00:00:00" });
  add("brain_observations", { id: "o-1", title: "Differs from O-1 by case only", created_at: "2026-01-05 00:00:00" });
  // A chain, two that end in one, a circle, one that leads nowhere, and one replaced by something older.
  const decide = (id: string, day: string, by: string | null, state = "accepted") => add("brain_decisions", { id, decision: "Choice " + id + " for storage", rationale: "Because " + id, confirmation_state: state, created_at: "2026-03-" + day + " 00:00:00", superseded_by: by, content_hash: "h" + id });
  decide("D001", "01", "D002"); decide("D002", "02", "D003"); decide("D003", "03", null); decide("D004", "02", "D003");
  decide("D005", "05", "D006"); decide("D006", "06", "D005"); decide("D007", "07", "D999"); decide("D008", "08", "D001"); decide("D009", "09", null, "proposed"); decide("D010", "10", null, "Certified!");
  add("brain_patterns", { id: "P-1", pattern: "Retry with backoff", context: "Flaky network", frequency: 3, success_rate: 2 / 3, examples_json: "[]", extracted_at: "2026-01-01T00:00:00.123Z" });
  add("brain_learnings", { id: "L-1", insight: "Lessons may lack a condition", confidence: 0.30000000000000004, created_at: "2026-01-01 00:00:00" });
  add("brain_sticky_notes", { id: "SN-001", content: "Water the plants", created_at: "2026-01-01 00:00:00" });
  add("brain_attention", { id: "A-1", content: "Look here", tags: new Uint8Array([11]), created_at: 1767225600000, expires_at: 1767312000000 });
  add("docs_attachments", { id: "doc-a", sha256: TEXT.sha256, body: TEXT.bytes, slug: "guide", summary: "First text", doc_version: 1, created_at: "2026-01-01 00:00:00", superseded_by: "doc-b" });
  add("docs_attachments", { id: "doc-b", sha256: BINARY.sha256, body: BINARY.bytes, slug: "guide", summary: "Second text", doc_version: 2, created_at: "2026-01-02 00:00:00", supersedes: "doc-a" });
  add("docs_attachment_refs", { attachment_id: "doc-b", owner_type: "task", owner_id: "T1", attached_at: "2026-01-02 00:00:00" });
  const tie = (a: string, b: string, type = "supports") => add("brain_page_edges", { from_id: a, to_id: b, edge_type: type, weight: 0.7, created_at: "2026-01-06 00:00:00", reinforcement_count: 2 });
  add("brain_observations", { id: "O-8", title: "Closed by its scope", narrative: "secret walnut too", created_at: "2026-01-05 00:00:00", peer_scope: "personal" });
  add("brain_page_nodes", { id: "observation:O-6", label: "Private to one peer", created_at: "2026-01-05 00:00:00" });
  add("brain_page_nodes", { id: "task:T1", label: "A task", created_at: "2026-01-05 00:00:00" });
  tie("observation:O-1", "task:T1", "applies_to"); tie("observation:O-1", "observation:O-7", "was_near"); tie("observation:O-7", "decision:D003", "was_near"); tie("decision:D001", "observation:O-1", "derived_from"); tie("observation:O-1", "learning:gone");
  add("brain_page_edges", { from_id: "observation:O-1", to_id: "pattern:P-1", edge_type: "co_retrieved", weight: 0, created_at: "2026-01-06 00:00:00" });
  tie("observation:O-1", "decision:D003"); tie("decision:D003", "learning:L-1"); tie("learning:L-1", "observation:O-1");
  tie("observation:O-1", "decision:D003", "contradicts"); tie("observation:O-1", "observation:O-6"); tie("observation:O-1", "symbol:gone"); tie("pattern:P-1", "pattern:P-1");
  add("brain_memory_links", { memory_type: "decision", memory_id: "D003", task_id: "T1", link_type: "produced_by", created_at: "2026-01-06 00:00:00" });
  add("brain_retrieval_log", { query: "port", entry_ids: "O-1" });
  db.exec("BEGIN");
  for (let i = 0; i < extra; i++) add("brain_observations", { id: "X-" + i, title: "Reading " + i, narrative: "Sensor " + i + " saw " + i * 7, created_at: "2026-04-01 00:00:00" });
  db.exec("COMMIT");
  return db;
}
const store = (scope: string, extra?: number) => { const path = join(tmp(), "source.db"); source(path, scope, extra).close(); return { path, read: () => readStore(path, scope, PLAN, MINE) }; };
const id = (scope: string, table: string, ...key: string[]) => ({ scope, table, id: key.map((k) => "t" + k) });
/** Everything is proven but what stays with the host, and that is never called equal. How many rows that is was counted by hand: 23 entries, 9 ties of the graph and 2 others in every store made here. */
const whole = (p: Awaited<ReturnType<typeof prove>>, proven = 34) => { assert.deepEqual([p.missing, p.changed, p.extra, p.refused, p.unfinished, p.ok], [[], [], [], [], false, true]); for (const [t, x] of Object.entries(p.tables)) { assert.equal(x.equal, x.held === 0, t); assert.equal(x.proven + x.held, x.source, t); } assert.deepEqual([p.proven, Object.values(p.tables).reduce((n, x) => n + x.proven, 0), p.readings], [proven, proven, 3 * proven]); };
/** What stays behind of every store made here: two in a circle, one that leads nowhere, one replaced by something older; ties to what is private, over or gone, twice; and the log. */
const HELD: Record<string, number> = { brain_decisions: 4, brain_page_edges: 4, brain_retrieval_log: 1 }, STAYS = 9;
/** An empty knowledge base that is closed with its test. */
const open = async (t: TestContext, make = DRIVERS.sqlite!) => { const kb = await Akb.open<HostKinds>(await make(), { schema: HOST_SCHEMA }); t.after(() => kb.close()); return kb; };
const change = (path: string, sql: string) => { const db = new DatabaseSync(path); db.exec(sql); db.close(); };
const found = (d: { findings: Finding[] }, row: ReturnType<typeof id>) => d.findings.filter((f) => f.row === identityText(row)).map((f) => f.what).join("; ");
const A = { space: spaceOf("project-a"), decision: (d: string) => keyOf(id("project-a", "brain_decisions", d), "memory_decision"), observation: (o: string) => keyOf(id("project-a", "brain_observations", o), "memory_observation"), learning: (l: string) => keyOf(id("project-a", "brain_learnings", l), "memory_learning"), pattern: (p: string) => keyOf(id("project-a", "brain_patterns", p), "memory_pattern") };
/** The empty tables of a store, to write it back into, and how many rows they hold. */
function blank(path: string) {
  const was = new DatabaseSync(path, { readOnly: true }), db = new DatabaseSync(":memory:"), tables = was.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  was.close();
  for (const { sql } of tables) db.exec(String(sql));
  return { db, rows: () => tables.reduce((n, x) => n + Number(db.prepare("SELECT count(*) AS n FROM " + x.name).get()!.n), 0) };
}
/** A host that writes down which row was made, changed or deleted, as this one does by triggers, can name its changes and the state it is in. */
function watched(scope: string, extra?: number) {
  const { path } = store(scope, extra), mark = (db: DatabaseSync) => String(db.prepare("SELECT coalesce(max(n), 0) AS n FROM host_log").get()!.n);
  change(path, "CREATE TABLE host_log (n INTEGER PRIMARY KEY, name TEXT, id TEXT);" + Object.entries(PLAN).flatMap(([t, { key }]) => [["INSERT", "NEW"], ["DELETE", "OLD"], ["UPDATE", "OLD"], ["UPDATE", "NEW"]].map(([on, r]) =>
    "CREATE TRIGGER log_" + t + on + r + " AFTER " + on + " ON " + t + " BEGIN INSERT INTO host_log (name, id) VALUES ('" + t + "', json_array(" + key.map((k) => r + "." + k).join(",") + ")); END;")).join("\n"));
  const ask = <T,>(f: (db: DatabaseSync) => T) => { const db = new DatabaseSync(path); try { return f(db); } finally { db.close(); } }, from = { path, scope, plan: PLAN, mine: MINE, mark };
  /** Every row that was touched after some state. */
  const named = (since: string): Named => ask((db) => ({ since, at: mark(db), rows: db.prepare("SELECT name, id FROM host_log WHERE n>?").all(Number(since)).map((r) => ({ scope, table: String(r.name), id: (JSON.parse(String(r.id)) as (string | number | null)[]).map((x) => x === null ? "n" : (typeof x === "number" ? "i" : "t") + x) })) }));
  return { path, from, named, at: () => ask(mark), read: () => readStore(path, scope, PLAN, MINE, mark) };
}
/** All that stands in one space, revision by revision, and the ledger. Not whose changes they were or when they were made, since that differs between two copies. */
async function kept(kb: Akb<HostKinds>, space = A.space) {
  const { tables } = await kb.dump(), names = new Map(tables.akb_entry!.map((e) => [e.id, e.key])), revs = new Map(tables.akb_revision!.map((r) => [r.id, r]));
  return Object.fromEntries(tables.akb_entry!.filter((e) => e.space === space && !/^host\.(receipt|mark)\./.test(String(e.key))).map((e) => {
    const live = tables.akb_publication!.filter((p) => p.entry_id === e.id && p.retired_seq === null).map((p) => { const r = revs.get(p.revision_id)!, says = [r.rev, r.title, r.audience, r.data]; return JSON.stringify(e.kind === "memory_record" ? says : [p.layer, p.valid_from, p.valid_to, ...says]); });
    return [e.key, { live: live.sort(), heir: names.get(tables.akb_successor!.find((s) => s.entry_id === e.id && s.retired_seq === null)?.successor_id ?? "") }];
  }));
}
/** Everything one reader is told by any call that lists, counts or explains. */
async function told(kb: Akb<HostKinds>, who: Actor, space = A.space) {
  const list = await kb.list(who, { spaces: [space], limit: 10_000 }), out: unknown[] = [list, await kb.published(who, { limit: 200 }), await kb.changes(who, { since: 0, limit: 10_000 }), await kb.search(who, "Tie", { spaces: [space], limit: 1000 })];
  for (const f of list) out.push(await kb.get(who, f.key, { spaces: [space] }), await kb.history(who, f.key, { space }), await kb.trace(who, f.key, { spaces: [space] }));
  return JSON.stringify(out);
}

if (process.argv[2] === "--carry") {
  const kb = await Akb.open<HostKinds>(sqlite(process.argv[3]!), { schema: HOST_SCHEMA });
  await carry(kb, loader, readStore(process.argv[4]!, "project-a", PLAN, MINE), { stop: (batch) => { if (batch === 2) { process.send!("halfway"); process.kill(process.pid, "SIGKILL"); } } });
} else {
  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " carries every row of three stores exactly, with colliding ids, and says what stays behind", async (t) => {
    const kb = await open(t, make), scopes = ["global", "project-a", "project-b"], stores = scopes.map((s) => store(s));
    for (const s of stores) {
      const snap = s.read(), done = await carry(kb, loader, snap);
      assert.ok(done.receipts.length > 0 && done.receipts.every((r) => !r.pending));
      const count: Record<string, number> = {};
      for (const h of done.held) { count[h.row.identity.table] = (count[h.row.identity.table] ?? 0) + 1; assert.ok(h.why); assert.match(found(done, h.row.identity), /stays with the host/); }
      assert.deepEqual(count, HELD);
      assert.equal(done.made, snap.rows.length - STAYS);
      const proof = await prove(kb, loader, s.read());
      whole(proof);
      assert.deepEqual(proof.tables.brain_retrieval_log, { ...proof.tables.brain_retrieval_log!, source: 1, proven: 0, held: 1, equal: false });
      assert.deepEqual(proof.held, done.held.map((h) => ({ row: identityText(h.row.identity), what: h.why })));
      assert.equal(proof.tables.brain_observations!.proven, 9);
    }
    assert.deepEqual(await kb.verifyIntegrity(), []);
    // The same id says what its own store says, and only to who may look there.
    for (const s of scopes) {
      const key = keyOf(id(s, "brain_observations", "O-1"), "memory_observation"), e = await kb.get(reader(s), key, { kind: "memory_observation" });
      assert.match(String(e!.data.text), new RegExp("relay of " + s));
      assert.equal(e!.data.origin, undefined);
      for (const other of scopes) if (other !== s) assert.equal(await kb.get(reader(other), key), null);
    }
    const hits = await kb.search(reader("project-a", "global"), "relay port listens");
    assert.deepEqual([...new Set(hits.map((f) => f.space))].sort(), [spaceOf("project-a"), spaceOf("global")].sort());
  });

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " keeps chains, proposals, ended rows and private rows as they stood", async (t) => {
    const kb = await open(t, make), s = store("project-a"), me = reader("project-a");
    await carry(kb, loader, s.read());
    const { decision, observation } = A, table = (t: string, kind: string, key: string) => keyOf(id("project-a", t, key), kind);
    for (const old of ["D001", "D002", "D004"]) assert.equal((await kb.get(me, decision(old)))?.key, decision("D003"), old);
    // Written down by hand and not worked out by the plan, or a mistake there would pass its own proof: who may read a row, what it counts as, and what it names.
    for (const [key, audience, standing, at, about] of [
      [decision("D003"), "internal", "accepted"], [decision("D009"), "internal", "proposed"], [decision("D010"), "internal", "unverified"], [decision("D001"), "internal", "superseded", "2026-03-01T12:00:00Z"],
      [A.learning("L-1"), "personal", "unverified"], [observation("O-7"), "personal", "invalidated", "2026-01-20"], [table("brain_page_nodes", "memory_node", "task:T1"), "personal", "unverified"],
      [observation("O-6"), "restricted", "unverified"], [observation("O-8"), "restricted", "unverified"], [table("brain_page_nodes", "memory_node", "observation:O-6"), "restricted", "unverified", undefined, [observation("O-6")]],
    ] as const) for (const who of LEVELS) {
      const e = await kb.get({ ...loader, audience: who }, key, { spaces: [A.space], ...(at ? { at } : {}) });
      if (LEVELS.indexOf(who) < LEVELS.indexOf(audience)) assert.equal(e, null, key + " to " + who);
      else assert.deepEqual([e!.key, e!.audience, e!.data.standing, e!.data.about, e!.data.replaced_by], [key, audience, standing, about, undefined], key + " to " + who);
    }
    assert.deepEqual([...(await graph(kb, loader, { ...me, audience: "internal" }, "project-a")).from].map(([from, list]) => [from, list.map((x) => [x.edge, x.other])]), [["=" + table("docs_attachments", "memory_document", "doc-b"), [["attached", { outside: "task:T1" }]]]]);
    assert.equal(await kb.get(me, observation("O-7")), null);
    // Where it cannot be told what replaced a row, nobody finds it here.
    for (const d of ["D005", "D006", "D007", "D008"]) for (const who of [me, loader]) assert.equal(await kb.get(who, decision(d), { spaces: [A.space] }), null, d);
    assert.deepEqual(await kb.history(me, observation("O-6"), { space: A.space }), []);
    assert.deepEqual((await kb.search(me, "secret walnut")).filter((x) => x.key === observation("O-6")), []);
    // Nothing carried may end by itself.
    for (const kind of ["memory_decision", "memory_pattern", "memory_learning", "memory_observation", "memory_document"]) assert.equal(kb.schema.kind(kind).expiresDays, null);
  });

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " follows ties both ways through circles, and tells nobody of an end they may not know", async (t) => {
    const kb = await open(t, make), s = store("project-a"), me = reader("project-a");
    // The host's graph repeats the title of an observation as a label.
    change(s.path, "INSERT INTO brain_page_nodes VALUES ('observation:O-1', 'Port of project-a', '2026-01-05 00:00:00')");
    await carry(kb, loader, s.read());
    await carry(kb, loader, store("project-b").read());
    const row = (table: string, kind: string, key: string) => ({ id: id("project-a", table, key), key: keyOf(id("project-a", table, key), kind) });
    const o = row("brain_observations", "memory_observation", "O-1"), d = row("brain_decisions", "memory_decision", "D003"), l = row("brain_learnings", "memory_learning", "L-1"), p = row("brain_patterns", "memory_pattern", "P-1"), secret = row("brain_observations", "memory_observation", "O-6");
    const says = (n: Name) => "key" in n ? n.key : n.outside, show = (list: ReturnType<typeof ties>) => list.map((x) => [x.edge, says(x.other)]).sort();
    // Whoever sees everything gets every live tie of the source whose ends are both here, and the ended one on request.
    const db = new DatabaseSync(s.path, { readOnly: true });
    const live = db.prepare("SELECT edge_type AS e FROM brain_page_edges WHERE from_id='observation:O-1' AND weight>0 AND to_id NOT IN ('observation:O-6', 'observation:O-7', 'learning:gone') ORDER BY 1").all().map((r) => r.e);
    db.close();
    assert.deepEqual((ties(await graph(kb, loader, loader, "project-a"), o, "from")).map((x) => x.edge), live);
    assert.deepEqual((ties(await graph(kb, loader, loader, "project-a"), o, "from", { ended: true })).filter((x) => !x.live).map((x) => x.other), [{ key: p.key }]);
    // A tie with an end that is over, private or gone is not carried with the other end alone, so not even they find it.
    const over = identityText(id("project-a", "brain_observations", "O-7"));
    assert.deepEqual((await kb.history(loader, keyOf(id("project-a", "brain_observations", "O-7"), "memory_observation"), { space: spaceOf("project-a") })).length > 0, true);
    assert.deepEqual(ties(await graph(kb, loader, loader, "project-a"), o, "from").filter((x) => x.edge === "was_near"), []);
    assert.deepEqual(ties(await graph(kb, loader, loader, "project-a"), { outside: over }, "from"), []);
    // An agent of the owner is told of the same ones.
    const mine = [["applies_to", "task:T1"], ["contradicts", d.key], ["supports", d.key], ["supports", "symbol:gone"]].sort();
    assert.deepEqual(show(ties(await graph(kb, loader, me, "project-a"), o, "from")), mine);
    assert.deepEqual(show(ties(await graph(kb, loader, me, "project-a"), d, "to")), [["contradicts", o.key], ["supports", o.key]].sort());
    assert.deepEqual(show(ties(await graph(kb, loader, me, "project-a"), { outside: "task:T1" }, "to")).map((x) => x[0]).sort(), ["applies_to", "attached", "produced_by"]);
    assert.deepEqual(ties(await graph(kb, loader, me, "project-a"), secret, "to"), []);
    // A tie of a replaced decision still names that decision and not its successor.
    const old = row("brain_decisions", "memory_decision", "D001");
    assert.deepEqual(show(ties(await graph(kb, loader, me, "project-a"), old, "from")), [["derived_from", o.key]]);
    assert.deepEqual(show(ties(await graph(kb, loader, loader, "project-a"), o, "to")), [["derived_from", old.key], ["supports", l.key]].sort());
    const guest: Actor = { ...me, id: "guest", audience: "internal" };
    assert.deepEqual((await kb.search(guest, "relay port")).map((f) => f.key), []);
    const far = reach(await graph(kb, loader, me, "project-a"), o, "from");
    assert.deepEqual(far.map((x) => [says(x.name), x.depth]).sort(), [[d.key, 1], ["task:T1", 1], ["symbol:gone", 1], [l.key, 2]].sort());
    assert.ok((reach(await graph(kb, loader, me, "project-a"), l, "to")).some((x) => says(x.name) === o.key));
    await assert.rejects(graph(kb, loader, reader("project-b"), "project-a"), { code: "DENIED" });
    // Closed later, it is gone from the past, from search and from every tie that named it.
    const space = spaceOf("project-a"), edges = (await kb.list(loader, { spaces: [space], kind: "memory_edge", limit: 1000 })).map((f) => f.key);
    assert.ok(edges.length > 5);
    // Nobody but the carrier reads a tie as an entry. The library would go on listing it after someone restricted one end by themselves.
    const raw = async () => { for (const who of [me, guest]) {
      assert.deepEqual(await kb.list(who, { spaces: [space], kind: "memory_edge", limit: 1000 }), []);
      for (const k of edges) { assert.equal(await kb.get(who, k, { spaces: [space] }), null); assert.deepEqual(await kb.history(who, k, { space }), []); }
      const hits = [...await kb.search(who, "Tie", { spaces: [space], limit: 1000 }), ...await kb.search(who, "Port of project-a", { spaces: [space], limit: 1000 })].map((h) => h.key);
      for (const k of [...edges, label]) assert.ok(!hits.includes(k), k);
      assert.equal(await kb.get(who, label, { spaces: [space] }), null);
      for (const kind of ["memory_record", "memory_secret"]) { assert.deepEqual(await kb.list(who, { spaces: [space], kind }), []); assert.ok((await kb.list(loader, { spaces: [space], kind })).length > 0); }
    } };
    const label = keyOf(id("project-a", "brain_page_nodes", "observation:O-1"), "memory_node");
    assert.ok((await kb.search(loader, "Port of project-a", { spaces: [space], limit: 1000 })).some((h) => h.key === label));
    assert.ok((await told(kb, me)).includes("Port of project-a"));
    await raw();
    assert.equal(ties(await graph(kb, loader, me, "project-a"), d, "to").length, 2);
    await kb.submit(person, { reason: "close it", ops: [{ op: "update", space, key: o.key, base: 1, set: { audience: "restricted" } }] });
    assert.equal(await kb.get(me, o.key), null);
    assert.deepEqual(await kb.history(me, o.key, { space }), []);
    assert.deepEqual(ties(await graph(kb, loader, me, "project-a"), d, "to"), []);
    assert.ok(!(reach(await graph(kb, loader, me, "project-a"), l, "to")).some((x) => says(x.name) === o.key));
    assert.ok(![...(await graph(kb, loader, me, "project-a")).from.values()].flat().some((x) => says(x.other) === o.key));
    await raw();
    // Its words are nowhere else: not in the label, nor in anything that lists, counts or explains.
    for (const who of [me, guest]) assert.ok(!(await told(kb, who)).includes("Port of project-a"));
    // The other ties are still told, and whoever reads everything still has all of them.
    assert.deepEqual(show(ties(await graph(kb, loader, me, "project-a"), d, "from")).map((x) => x[1]).sort(), [l.key, "task:T1"].sort());
    assert.equal(ties(await graph(kb, loader, loader, "project-a"), d, "to").length, 2);
    await assert.rejects(graph(kb, me, me, "project-a"), { code: "DENIED" });
  });

  // The proof above reads the source with the carrier's own reader. Here the database itself compares, so a fault in that reader shows.
  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " can write the source tables again from the knowledge base alone, equal to the last bit", async (t) => {
    const kb = await open(t, make), s = store("project-a"), path = join(tmp(), "back.db");
    await carry(kb, loader, s.read());
    await carry(kb, loader, store("project-b").read());
    const db = new DatabaseSync(path);
    db.prepare("ATTACH ? AS was").run(s.path);
    const tables = db.prepare("SELECT name, sql FROM was.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => ({ name: String(r.name), sql: String(r.sql) }));
    for (const { sql } of tables) db.exec(sql);
    let rows = 0;
    const count = (sql: string) => Number(db.prepare(sql).get()!.n);
    const { written, left } = await writeBack(kb, loader, "project-a", db);
    assert.deepEqual(left, []);
    for (const { name } of tables) {
      if (PLAN[name]!.as === "held") continue;
      const columns = db.prepare("SELECT name FROM pragma_table_info(?)").all(name).map((r) => String(r.name));
      // A real is compared as a number, since its text form is rounded.
      const all = columns.map((c) => "typeof(" + c + "), CASE typeof(" + c + ") WHEN 'real' THEN " + c + " ELSE hex(" + c + ") END").join(", ");
      const n = count("SELECT count(*) AS n FROM was." + name) - (HELD[name] ?? 0);
      assert.ok(n > 0, name + " has nothing to compare");
      rows += n;
      assert.equal(count("SELECT count(*) AS n FROM main." + name), n, name);
      // What stayed with the host is missing here, and nothing else is.
      for (const [a, b, differ] of [["was", "main", HELD[name] ?? 0], ["main", "was", 0]] as const) assert.equal(count("SELECT count(*) AS n FROM (SELECT " + all + " FROM " + a + "." + name + " EXCEPT SELECT " + all + " FROM " + b + "." + name + ")"), differ, name);
    }
    assert.equal(written, rows);
    db.close();
  });

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " carries the bytes of documents and gives them back, and holds one whose body is missing, another or too large", async (t) => {
    const kb = await open(t, make), s = store("project-a"), private_ = Buffer.from("walnut\0bytes"), doc = (d: string) => id("project-a", "docs_attachments", d), attachments = PLAN.docs_attachments!;
    assert.ok(attachments.as === "entry");
    const read = () => readStore(s.path, "project-a", { ...PLAN, docs_attachments: { ...attachments, closed: (r) => plain(r.id) === "doc-private" } }, MINE);
    const put = (d: string, sum: string, body: string) => change(s.path, "INSERT INTO docs_attachments (id, sha256, slug, created_at, body) VALUES ('" + d + "', '" + sum + "', '" + d + "', '2026-01-03 00:00:00', " + body + ")");
    put("doc-empty", EMPTY, "x''"); put("doc-private", hash("sha256", private_), "x'" + private_.toString("hex") + "'");
    put("doc-gone", BINARY.sha256, "NULL"); put("doc-other", TEXT.sha256, "x'00'"); put("doc-large", hash("sha256", Buffer.alloc(400_000)), "zeroblob(400000)");
    const done = await carry(kb, loader, read()), proof = await prove(kb, loader, read());
    whole(proof, 36);
    for (const [d, why] of [["doc-gone", "has no body"], ["doc-other", "has a body that does not match its digest"], ["doc-large", "is too large for one entry"]] as const) {
      assert.equal(proof.held.find((h) => h.row === identityText(doc(d)))?.what, why);
      assert.equal(found(done, doc(d)), why + ", so it stays with the host");
      assert.equal(await kb.get(loader, keyOf(doc(d), "memory_document"), { spaces: [A.space] }), null);
    }
    assert.deepEqual([proof.tables.docs_attachments!.proven, proof.tables.docs_attachments!.held], [4, 3]);
    // Whoever may read a document may read its bytes, and nobody else is told of them by any call.
    const get = async (who: Actor, d: string, at?: string) => (await kb.get(who, keyOf(doc(d), "memory_document"), { spaces: [A.space], kind: "memory_document", ...(at ? { at } : {}) }))?.data.bytes, me: Actor = { ...reader("project-a"), audience: "internal" };
    assert.deepEqual([await get(me, "doc-a", "2026-01-01T12:00:00Z"), await get(me, "doc-b"), await get(me, "doc-empty"), await get(me, "doc-private"), await get(loader, "doc-private")], [TEXT.bytes.toString("base64"), BINARY.bytes.toString("base64"), "", undefined, private_.toString("base64")]);
    const heard = await told(kb, me);
    assert.ok(heard.includes(BINARY.bytes.toString("base64")) && !heard.includes(private_.toString("base64")));
    const bodies = (db: DatabaseSync) => db.prepare("SELECT id, typeof(body) AS type, body FROM docs_attachments ORDER BY id").all().map((r) => [r.id, r.type, [...r.body as Uint8Array]]);
    const all = [["doc-a", "blob", [...TEXT.bytes]], ["doc-b", "blob", [...BINARY.bytes]], ["doc-empty", "blob", []], ["doc-private", "blob", [...private_]]], back = blank(s.path);
    assert.deepEqual(await writeBack(kb, loader, "project-a", back.db), { written: 36, left: [], edited: [] });
    assert.deepEqual(bodies(back.db), all);
    // A body the source lost since is not proven by the bytes that are still here, and not written from them.
    change(s.path, "UPDATE docs_attachments SET body=NULL WHERE id='doc-empty'");
    const lost = await prove(kb, loader, read());
    assert.deepEqual([lost.ok, lost.proven, lost.held.find((h) => h.row === identityText(doc("doc-empty")))?.what], [false, 35, "has no body"]);
    await carry(kb, loader, read());
    whole(await prove(kb, loader, read()), 35);
    assert.equal(await get(me, "doc-empty"), undefined);
    const again = blank(s.path), { written, left } = await writeBack(kb, loader, "project-a", again.db);
    assert.deepEqual([written, left.map((x) => x.row), bodies(again.db)], [35, [identityText(doc("doc-empty"))], all.filter(([d]) => d !== "doc-empty")]);
  });

  test("a table nobody planned for stops everything, and damage to a carried row is found", async (t) => {
    const s = store("project-a"), db = new DatabaseSync(s.path);
    const kb = await open(t);
    db.exec("CREATE TABLE brain_dreams (id TEXT)");
    await assert.rejects(carry(kb, loader, s.read()), /brain_dreams/);
    assert.equal((await kb.dump()).tables.akb_entry!.length, 0);
    db.exec("DROP TABLE brain_dreams");
    await carry(kb, loader, s.read());
    // One that comes later fails the proof as soon as it holds a row.
    db.exec("CREATE TABLE brain_dreams (id TEXT)");
    whole({ ...await prove(kb, loader, s.read()) });
    db.exec("INSERT INTO brain_dreams VALUES ('one'), ('two')");
    const stray = await prove(kb, loader, s.read());
    assert.deepEqual([stray.ok, stray.unplanned, stray.tables.brain_dreams!.source, stray.tables.brain_dreams!.equal, stray.changed], [false, [{ table: "brain_dreams", rows: 2 }], 2, false, []]);
    db.exec("DROP TABLE brain_dreams");
    // Each of these alone must fail the proof: a cell, a new row, a lost row, a counter, and a log the host kept.
    for (const [sql, back] of [
      ["UPDATE brain_observations SET narrative=narrative||' ' WHERE id='O-1'", "UPDATE brain_observations SET narrative=rtrim(narrative) WHERE id='O-1'"],
      ["INSERT INTO brain_learnings (id, insight) VALUES ('L-2','new')", "DELETE FROM brain_learnings WHERE id='L-2'"],
      ["UPDATE brain_observations SET times_derived=times_derived-1 WHERE id='O-1'", "UPDATE brain_observations SET times_derived=times_derived+1 WHERE id='O-1'"],
    ] as const) {
      db.exec(sql);
      const p = await prove(kb, loader, s.read());
      assert.ok(!p.ok && p.missing.length + p.changed.length + p.extra.length > 0, sql);
      assert.ok(Object.values(p.tables).some((x) => !x.held && !x.equal), sql);
      db.exec(back);
      whole(await prove(kb, loader, s.read()));
    }
    db.exec("DELETE FROM brain_sticky_notes");
    assert.equal((await prove(kb, loader, s.read())).extra.length, 1);
    db.close();
  });

  test("a carrier killed halfway goes on where it stopped, and a repeat changes nothing", async (t) => {
    const s = (() => { const path = join(tmp(), "source.db"); source(path, "project-a", 3 * BATCH).close(); return path; })(), file = join(tmp(), "kb.db");
    const child = fork(import.meta.filename, ["--carry", file, s], { execArgv: ["--no-warnings"], timeout: 120_000 });
    const gone = once(child, "exit");
    assert.equal(await Promise.race([once(child, "message").then(([m]) => m), gone.then(() => "early exit")]), "halfway");
    await gone;
    const kb = await Akb.open<HostKinds>(sqlite(file), { schema: HOST_SCHEMA }), read = () => readStore(s, "project-a", PLAN, MINE);
    t.after(() => kb.close());
    assert.ok((await prove(kb, loader, read())).missing.length > 0);
    // A row that was in before the kill says something else by now. It is still known as the carrier's own.
    const o1 = { spaces: [A.space], kind: "memory_observation" as const };
    assert.ok(await kb.get(loader, A.observation("O-1"), o1));
    change(s, "UPDATE brain_observations SET narrative='Moved while nobody carried' WHERE id='O-1'");
    // Nobody can tell yet which rows are out of date, so nothing is written back.
    await assert.rejects(writeBack(kb, loader, "project-a", blank(s).db), /carry again first/);
    const rows = read().rows.length - STAYS, again = await carry(kb, loader, read());
    assert.deepEqual([again.same, again.made, again.updated, again.conflicts], [2 * BATCH - 1, rows - 2 * BATCH, 1, []]);
    assert.match((await kb.get(loader, A.observation("O-1"), o1))!.data.text, /Moved while nobody carried/);
    whole(await prove(kb, loader, read()), 34 + 750);
    const head = await kb.head(), last = await carry(kb, loader, read());
    assert.deepEqual([last.receipts, last.same], [[], rows]);
    assert.equal(await kb.head(), head);
    assert.deepEqual(await kb.verifyIntegrity(), []);
  });

  test("an older copy is told from the one it came from, and two devices that went apart are not mixed", async (t) => {
    const s = store("project-a"), dir = tmp(), one = join(dir, "one.db"), two = join(dir, "two.db"), space = spaceOf("project-a"), key = keyOf(id("project-a", "brain_learnings", "L-1"), "memory_learning");
    let kb = await Akb.open<HostKinds>(sqlite(one), { schema: HOST_SCHEMA });
    await carry(kb, loader, s.read());
    const base = (await kb.checkpoint())!;
    await kb.close();
    copyFileSync(one, two);
    kb = await Akb.open<HostKinds>(sqlite(one), { schema: HOST_SCHEMA });
    const other = await Akb.open<HostKinds>(sqlite(two), { schema: HOST_SCHEMA });
    t.after(async () => { await kb.close(); await other.close(); });
    const say = (store: typeof kb, text: string) => store.submit(person, { reason: text, ops: [{ op: "update", space, key, base: 1, set: { data: { text } } }] });
    await say(kb, "Said on the first");
    assert.equal(await other.compare((await kb.checkpoint())!), "older");
    await say(other, "Said on the second");
    assert.equal(await other.compare((await kb.checkpoint())!), "forked");
    const { reconcile } = await import("../src/index.ts"), { plan } = await reconcile(kb, other, person, base);
    assert.equal(plan.ready.length, 0);
    assert.equal(plan.conflicts.length, 1);
    assert.deepEqual([plan.conflicts[0]!.reason, plan.conflicts[0]!.incoming?.reason, plan.conflicts[0]!.local[0]?.reason], ["diverged", "Said on the second", "Said on the first"]);
  });

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " carries what changed in the source, leaves what changed here, and writes nothing twice", async (t) => {
    const kb = await open(t, make), s = store("project-a"), me = reader("project-a"), note = keyOf(id("project-a", "brain_sticky_notes", "SN-001"), "memory_note");
    const first = await carry(kb, loader, s.read());
    await kb.submit(person, { reason: "new here", ops: [{ op: "create", space: A.space, kind: "memory_note", key: "note.after", title: "After", audience: "personal", data: { text: "Written after", standing: "accepted", origin: "none" } }] });
    await kb.submit(person, { reason: "said better here", ops: [{ op: "update", space: A.space, key: note, base: 1, set: { data: { text: "Water them daily" } } }] });
    change(s.path, `INSERT INTO brain_learnings (id, insight, created_at) VALUES ('L-2', 'Brand new', '2026-05-01 00:00:00');
      UPDATE brain_observations SET narrative='The relay moved to a new port', times_derived=7 WHERE id='O-1';
      INSERT INTO brain_decisions (id, decision, rationale, confirmation_state, created_at) VALUES ('D011', 'Choice D011', 'Later', 'accepted', '2026-03-11 00:00:00');
      UPDATE brain_decisions SET superseded_by='D011' WHERE id='D009';
      UPDATE brain_decisions SET superseded_by='D009' WHERE id='D003';
      UPDATE brain_patterns SET invalid_at='2026-02-01 00:00:00' WHERE id='P-1';
      UPDATE brain_learnings SET peer_id='peer-seven' WHERE id='L-1';
      UPDATE brain_sticky_notes SET content='Water them weekly';
      DELETE FROM brain_attention;`);
    const done = await carry(kb, loader, s.read());
    assert.deepEqual([done.made, done.conflicts.map((c) => c.row), done.gone], [2, [identityText(id("project-a", "brain_sticky_notes", "SN-001"))], [identityText(id("project-a", "brain_attention", "A-1"))]]);
    assert.ok((await kb.get(me, A.learning("L-2"))));
    assert.match((await kb.get(me, A.observation("O-1"), { kind: "memory_observation" }))!.data.text, /moved to a new port/);
    // One successor is new, and the library ties it. The other was here already, so the older row says it.
    assert.equal((await kb.get(me, A.decision("D009")))!.key, A.decision("D011"));
    const old = (await kb.get(me, A.decision("D003"), { kind: "memory_decision" }))!;
    assert.deepEqual([old.key, old.data.standing, old.data.replaced_by], [A.decision("D003"), "superseded", [A.decision("D009")]]);
    assert.equal(await kb.get(me, A.pattern("P-1")), null);
    assert.equal((await kb.get(me, A.pattern("P-1"), { at: "2026-01-15", kind: "memory_pattern" }))!.data.standing, "invalidated");
    // What the source closed is closed for the past too, with every tie that names it.
    assert.equal(await kb.get(me, A.learning("L-1")), null);
    assert.equal(await kb.get(me, A.learning("L-1"), { at: "2026-01-15" }), null);
    assert.deepEqual(await kb.history(me, A.learning("L-1"), { space: A.space }), []);
    const now = await graph(kb, loader, me, "project-a");
    for (const way of ["from", "to"] as const) assert.deepEqual(ties(now, { key: A.learning("L-1") }, way, { ended: true }), []);
    assert.ok(now.from.size > 0);
    assert.equal((await kb.get(me, note, { kind: "memory_note" }))!.data.text, "Water them daily");
    assert.ok(await kb.get(loader, keyOf(id("project-a", "brain_attention", "A-1"), "memory_note"), { spaces: [A.space], at: "2026-01-01T12:00:00Z" }));
    const proof = await prove(kb, loader, s.read());
    assert.deepEqual([proof.missing, proof.changed.map((c) => c.row), proof.extra], [[], done.conflicts.map((c) => c.row), done.gone]);
    const head = await kb.head(), third = await carry(kb, loader, s.read());
    assert.deepEqual([third.receipts, third.made, third.updated, third.closed, third.conflicts.length], [[], 0, 0, 0, 1]);
    assert.equal(await kb.head(), head);
    assert.deepEqual(await kb.verifyIntegrity(), []);
    // The second carry stands on the first, so both come back only newest first. What people wrote since stays, and what lies beneath it is named.
    const before = s.read().digest, { undone, skipped } = await takeBack(kb, person, loader, "project-a");
    assert.deepEqual([skipped.length, undone.length, s.read().digest], [1, [...first.receipts, ...done.receipts].flatMap((r) => r.ids).length - 1, before]);
    assert.match(skipped[0]!.why, /changed again afterwards/);
    assert.deepEqual((await kb.list(loader, { spaces: [A.space], limit: 1000 })).filter((f) => f.kind !== "memory_record").map((f) => f.key).sort(), [SECRET, note, "note.after"].sort());
    assert.equal((await kb.get(me, note, { kind: "memory_note" }))!.data.text, "Water them daily");
    assert.deepEqual(await kb.verifyIntegrity(), []);
  });

  test("what a person undid here stays away, and comes back only when the host asks for it by name", async (t) => {
    const kb = await open(t), s = store("project-a"), me = reader("project-a"), all = s.read().rows, rows = all.length - STAYS, entries = all.filter((r) => r.plan.as === "entry").length - HELD.brain_decisions!;
    await carry(kb, loader, s.read());
    await takeBack(kb, person, loader, "project-a");
    // Ties need their ends, so without those they are held.
    const empty = await prove(kb, loader, s.read()), left = await carry(kb, loader, s.read());
    assert.deepEqual([empty.ok, empty.proven, empty.missing.length], [false, 0, entries]);
    assert.deepEqual([left.receipts, left.made, left.updated, left.conflicts.length, left.conflicts.every((c) => /undone here/.test(c.what))], [[], 0, 0, entries, true]);
    const none = await writeBack(kb, loader, "project-a", blank(s.path).db), again = await carry(kb, loader, s.read(), { again: all.map((r) => identityText(r.identity)) });
    assert.deepEqual([none.written, none.left.length, again.again.length, again.made, again.same], [0, rows, rows, 0, 0]);
    whole(await prove(kb, loader, s.read()));
    const old = (await kb.get(me, A.decision("D001"), { kind: "memory_decision" }))!;
    assert.deepEqual([old.data.standing, old.data.replaced_by], ["superseded", [A.decision("D002")]]);
    // One row that is gone altogether, and one that went back to what it said before.
    change(s.path, "UPDATE brain_patterns SET pattern='Retry less'");
    await carry(kb, loader, s.read());
    for (const [key, name] of [[A.learning("L-1"), id("project-a", "brain_learnings", "L-1")], [A.pattern("P-1"), id("project-a", "brain_patterns", "P-1")]] as const) {
      const text = async () => (await kb.get(loader, key, { spaces: [A.space] }))?.data.text, was = await text(), row = identityText(name);
      await kb.undo(person, (await kb.history(loader, key, { space: A.space }))[0]!.changeset, "not this one");
      const undone = await text();
      assert.notEqual(undone, was);
      assert.deepEqual([(await carry(kb, loader, s.read())).conflicts.map((c) => c.row), await text(), (await prove(kb, loader, s.read())).ok], [[row], undone, false]);
      assert.deepEqual([(await carry(kb, loader, s.read(), { again: [row] })).again, await text()], [[row], was]);
      whole(await prove(kb, loader, s.read()));
    }
    assert.deepEqual(await kb.verifyIntegrity(), []);
  });

  test("a row that the library says was replaced is not edited. The carrier says so, and goes on once a person undid the replacement", async (t) => {
    const kb = await open(t), s = store("project-a"), me = reader("project-a"), at = { at: "2026-03-02T12:00:00Z" }, d4 = id("project-a", "brain_decisions", "D004"), rests = async () => ties(await graph(kb, loader, me, "project-a"), { key: A.observation("O-1") }, "to").filter((x) => x.edge === "derived_from").length;
    change(s.path, "INSERT INTO brain_page_edges (from_id, to_id, edge_type, weight) VALUES ('decision:D004', 'observation:O-1', 'derived_from', 1)");
    await carry(kb, loader, s.read());
    assert.equal(await rests(), 2);
    assert.ok(await kb.get(me, A.decision("D004"), at));
    change(s.path, "UPDATE brain_decisions SET peer_id='peer-seven' WHERE id='D004'");
    const done = await carry(kb, loader, s.read());
    assert.match(found(done, d4), /edits nothing that was replaced/);
    assert.deepEqual((await prove(kb, loader, s.read())).changed.map((c) => c.row), [identityText(d4)]);
    // The tie that names it is closed all the same.
    assert.equal(await rests(), 1);
    assert.deepEqual((await carry(kb, loader, s.read())).receipts, []);
    await kb.undo(person, (await kb.history(loader, A.decision("D003"), { space: A.space }))[0]!.changeset, "so that it can be closed");
    await carry(kb, loader, s.read(), { again: [identityText(id("project-a", "brain_decisions", "D003"))] });
    // Without D004, which is more private than its successor by now, and nothing else, for its tie came on top.
    whole(await prove(kb, loader, s.read()), 33);
    assert.equal(await kb.get(me, A.decision("D004"), at), null);
    assert.deepEqual(await kb.history(me, A.decision("D004"), { space: A.space }), []);
    assert.equal((await kb.history(loader, A.decision("D004"), { space: A.space }))[0]!.data.standing, "superseded");
  });

  test("the proof fails for each thing that was altered here, and names it", async (t) => {
    const kb = await open(t), s = store("project-a"), g = async () => graph(kb, loader, loader, "project-a");
    await carry(kb, loader, s.read());
    const tie = ties(await g(), { key: A.observation("O-1") }, "from").find((x) => x.edge === "contradicts")!.citation.split("/")[1]!.split("@")[0]!, note = keyOf(id("project-a", "brain_sticky_notes", "SN-001"), "memory_note"), space = A.space;
    const set = (key: string, set: Extract<Op<HostKinds>, { op: "update" }>["set"]): Op<HostKinds> => ({ op: "update", space, key, base: 1, correct: true, set }), was = await prove(kb, loader, s.read());
    whole(was);
    const altered: [what: string, op: Op<HostKinds>][] = [
      ["text", set(note, { data: { text: "Something else" } })], ["standing", set(note, { data: { standing: "accepted" } })], ["audience", set(note, { audience: "internal" })], ["title", set(note, { tags: ["seen"] })], ["origin", set(note, { data: { origin: "none" } })],
      ["validity", { op: "retire", space, key: note, base: 1 }], ["validity", { op: "update", space, key: note, base: 1, valid: { from: "2026-02-01" }, set: {} }],
      ["to", set(tie, { data: { to: [A.learning("L-1")] } })], ["live", set(tie, { data: { live: false } })],
      ["validity, supersession", { op: "supersede", space, key: "note.other", kind: "memory_note", title: "Other", audience: "personal", replaces: [{ space, key: note, base: 1 }], data: { text: "Instead", standing: "accepted", origin: "none" } }],
    ];
    for (const [what, op] of altered) {
      const r = await kb.submit(person, { reason: "altered", ops: [op] }), p = await prove(kb, loader, s.read()), table = what === "to" || what === "live" ? "brain_page_edges" : "brain_sticky_notes";
      assert.deepEqual([p.missing, p.changed.map((c) => c.what)], [[], [what]]);
      assert.equal(p.tables[table]!.proven, was.tables[table]!.proven - 1, what);
      assert.equal(p.tables[table]!.equal, false, what);
      // Whoever altered it is not overruled.
      const again = await carry(kb, loader, s.read());
      assert.deepEqual([again.receipts, again.conflicts.length], [[], 1], what);
      await kb.undo(person, r.id, "as it was");
      whole(await prove(kb, loader, s.read()));
    }
    // What readers are told is checked beside what is stored: here one kind of reader is told less, and another more.
    const get = kb.get.bind(kb);
    for (const [lie, says] of [[(who: Actor) => who.audience === "personal", /not told to personal/], [(who: Actor) => who.audience === "internal", /told to internal/]] as const) {
      kb.get = (async (who: Actor, key: string, opts: object) => key !== note || !lie(who) ? get(who, key, opts) : who.audience === "personal" ? null : get(loader, key, opts)) as typeof kb.get;
      const p = await prove(kb, loader, s.read());
      assert.equal(p.changed.length, 1);
      assert.match(p.changed[0]!.what, says);
    }
    // An end that a reader is not told of takes its ties along, and the proof looks at those as well.
    kb.get = (async (who: Actor, key: string, opts: object) => key === A.learning("L-1") && who.audience === "personal" ? null : get(who, key, opts)) as typeof kb.get;
    const unserved = (await prove(kb, loader, s.read())).changed.filter((c) => /not served to personal/.test(c.what)).map((c) => c.row);
    assert.deepEqual(unserved.sort(), [["decision:D003", "learning:L-1"], ["learning:L-1", "observation:O-1"]].map((k) => identityText(id("project-a", "brain_page_edges", ...k, "supports"))).sort());
    kb.get = get;
    whole(await prove(kb, loader, s.read()));
  });

  test("a row too large for one entry stays with the host, says so, and stops nothing else", async (t) => {
    const long = (n: number, c = "a") => "printf('%.*c'," + n + ",'" + c + "')", edge = (to: string) => "INSERT INTO brain_page_edges (from_id, to_id, edge_type, weight) VALUES ('observation:O-1', " + to + ", 'mentions', 1)";
    for (const [sql, table, key] of [
      ["UPDATE brain_observations SET narrative=" + long(600_000) + " WHERE id='O-1'", "brain_observations", ["O-1"]],
      ["UPDATE brain_decisions SET rationale=" + long(900_000) + " WHERE id='D001'", "brain_decisions", ["D001"]],
      ["UPDATE brain_decisions SET rationale=" + long(900_000) + " WHERE id='D003'", "brain_decisions", ["D003"]],
      [edge("'symbol:'||" + long(MOST.evidenceRef + 100)), "brain_page_edges", ["observation:O-1", "symbol:" + "a".repeat(MOST.evidenceRef + 100), "mentions"]],
      [edge("'symbol:'||" + long(400_000)), "brain_page_edges", ["observation:O-1", "symbol:" + "a".repeat(400_000), "mentions"]],
    ] as const) {
      const kb = await open(t), s = store("project-a");
      change(s.path, sql);
      const row = id("project-a", table, ...key), done = await carry(kb, loader, s.read()), p = await prove(kb, loader, s.read()), me = reader("project-a");
      assert.match(found(done, row), /too large/);
      assert.deepEqual([p.missing, p.changed, p.extra], [[], [], []]);
      assert.ok(p.held.some((h) => h.row === identityText(row) && /too large/.test(h.what)));
      const { source, held, proven, equal } = p.tables[table]!;
      assert.deepEqual([proven, equal], [source - held, false]);
      assert.ok(held > (HELD[table] ?? 0) && proven > 0);
      assert.equal(p.tables.brain_learnings!.equal, true);
      if (key[0] === "D001") assert.equal((await kb.get(me, A.decision("D002")))!.key, A.decision("D003"));
      if (key[0] === "D003") for (const d of ["D001", "D002", "D004"]) { assert.equal(await kb.get(me, A.decision(d)), null); assert.match(found(done, id("project-a", "brain_decisions", d)), /successor that stays with the host/); }
    }
    // One that was carried while it was small is put away, for it no longer says what the source does.
    const kb = await open(t), s = store("project-a"), l1 = identityText(id("project-a", "brain_learnings", "L-1"));
    await carry(kb, loader, s.read());
    change(s.path, "UPDATE brain_learnings SET insight=" + long(600_000) + " WHERE id='L-1'");
    assert.ok((await prove(kb, loader, s.read())).changed.some((c) => c.row === l1));
    await carry(kb, loader, s.read());
    const p = await prove(kb, loader, s.read());
    whole(p, 31);
    assert.ok(p.held.some((h) => h.row === l1));
    assert.equal(await kb.get(reader("project-a"), A.learning("L-1")), null);
    assert.equal((await kb.get(loader, A.learning("L-1"), { spaces: [A.space], kind: "memory_learning" }))!.data.standing, "unverified");
    // Its old bytes are still here, and must not pass for what the source said last.
    const to = blank(s.path), back = await writeBack(kb, loader, "project-a", to.db);
    assert.deepEqual(back.left.map((x) => x.row), [l1]);
    assert.match(back.left[0]!.what, /said something else in the source/);
    assert.deepEqual([to.db.prepare("SELECT count(*) AS n FROM brain_learnings").get()!.n, to.rows(), back.written], [0, s.read().rows.length - STAYS - 1, s.read().rows.length - STAYS - 1]);
    // Small again, it is carried and comes back.
    change(s.path, "UPDATE brain_learnings SET insight='Short' WHERE id='L-1'");
    // To tell readers again of what was closed to them takes a person, and until then the old bytes are still the ones here.
    const small = await carry(kb, loader, s.read()), wait = blank(s.path), [asked] = small.receipts.filter((r) => r.pending).flatMap((r) => r.ids);
    assert.match(found(small, id("project-a", "brain_learnings", "L-1")), /waits for a person to agree/);
    assert.deepEqual((await writeBack(kb, loader, "project-a", wait.db)).left.map((x) => x.row), [l1]);
    assert.deepEqual((await carry(kb, loader, s.read())).receipts, []);
    await kb.review(person, asked!, "approve");
    await carry(kb, loader, s.read());
    whole(await prove(kb, loader, s.read()));
    const all = blank(s.path);
    assert.deepEqual((await writeBack(kb, loader, "project-a", all.db)).left, []);
    assert.equal(all.db.prepare("SELECT insight FROM brain_learnings").get()!.insight, "Short");
  });

  test("writing back is all or nothing, whether a row is refused or the commit", async (t) => {
    const kb = await open(t), s = store("project-a"), { db, rows } = blank(s.path), most = s.read().rows.length - STAYS;
    await carry(kb, loader, s.read());
    db.exec("CREATE UNIQUE INDEX narrow ON brain_observations (peer_scope)");
    await assert.rejects(writeBack(kb, loader, "project-a", db), /UNIQUE constraint/);
    assert.deepEqual([rows(), db.isTransaction], [0, false]);
    // This one is only refused at the end, when every row is in.
    db.exec("DROP INDEX narrow; DROP TABLE brain_sticky_notes; PRAGMA foreign_keys=ON; CREATE TABLE elsewhere (id TEXT PRIMARY KEY); CREATE TABLE brain_sticky_notes (id TEXT PRIMARY KEY, content TEXT NOT NULL REFERENCES elsewhere (id) DEFERRABLE INITIALLY DEFERRED, created_at TEXT)");
    await assert.rejects(writeBack(kb, loader, "project-a", db), /FOREIGN KEY constraint/);
    assert.deepEqual([rows(), db.isTransaction], [0, false]);
    db.exec("INSERT INTO elsewhere VALUES ('Water the plants')");
    assert.deepEqual(await writeBack(kb, loader, "project-a", db), { written: most, left: [], edited: [] });
    assert.equal(rows(), most);
  });

  test("a row that was altered, damaged or taken away here since the last carry stops the way back, and is named", async (t) => {
    const kb = await open(t), s = store("project-a"), { db, rows } = blank(s.path), space = A.space, sn = id("project-a", "brain_sticky_notes", "SN-001"), key = keyOf(sn, "memory_note"), most = s.read().rows.length - STAYS;
    await carry(kb, loader, s.read());
    const origin = (await kb.get(loader, key, { spaces: [space], kind: "memory_note" }))!.data.origin, put = (origin: string): Op<HostKinds> => ({ op: "update", space, key, base: 1, correct: true, set: { data: { origin } } });
    for (const [bad, named] of [[origin.replace("Water the plants", "Water the cactus"), identityText(sn)], [origin.replaceAll("SN-001", "SN-002"), key], [origin.replace('"tWater the plants"', "7"), key], [origin.slice(0, -1), key], ["none", key]] as const) {
      assert.notEqual(bad, origin);
      const r = await kb.submit(person, { reason: "altered", ops: [put(bad)] });
      await assert.rejects(writeBack(kb, loader, "project-a", db), (e: { code: string; message: string }) => e.code === "CONFLICT" && e.message.endsWith(": " + named));
      assert.deepEqual([rows(), db.isTransaction], [0, false]);
      assert.equal((await prove(kb, loader, s.read())).ok, false);
      await kb.undo(person, r.id, "as it was");
    }
    const made = (await kb.history(loader, key, { space })).at(-1);
    // One that only looks like a row of the source is not one.
    await kb.submit(person, { reason: "looks real", ops: [{ op: "create", space, kind: "memory_note", key: "note.forged", title: "Forged", audience: "restricted", data: { text: "x", standing: "accepted", origin: origin.replaceAll("SN-001", "SN-002") } }] });
    assert.deepEqual((await prove(kb, loader, s.read())).extra, ["note.forged"]);
    const done = await writeBack(kb, loader, "project-a", db);
    assert.deepEqual([done.written, rows(), done.left.map((x) => x.row)], [most, most, ["note.forged"]]);
    await kb.undo(person, made!.changeset, "away with it");
    await assert.rejects(writeBack(kb, loader, "project-a", blank(s.path).db), { code: "CONFLICT" });
  });

  test("the way back names what was edited here, and refuses a ledger that went back", async (t) => {
    const kb = await open(t), s = store("project-a"), sn = id("project-a", "brain_sticky_notes", "SN-001"), most = s.read().rows.length - STAYS, at = { spaces: [A.space] }, l1 = identityText(id("project-a", "brain_learnings", "L-1"));
    const { run } = (await carry(kb, loader, s.read())).receipts[0]!;
    // By a person, and by the carrier's own author at work by other means, under the very run of the carry. Only an id in a receipt makes a change the carrier's.
    for (const [who, key] of [[person, keyOf(sn, "memory_note")], [loader, A.learning("L-1")]] as const) await kb.submit(who, { reason: "said better here", run, ops: [{ op: "update", space: A.space, key, base: 1, set: { data: { text: "Said better" } } }] });
    const { db } = blank(s.path), back = async (to = blank(s.path).db) => { const { written, left, edited } = await writeBack(kb, loader, "project-a", to); return [written, left.map((x) => x.row), edited.map((x) => x.row).sort()]; };
    assert.deepEqual([await back(db), db.prepare("SELECT content FROM brain_sticky_notes").get()!.content], [[most, [], [l1, identityText(sn)]], "Water the plants"]);
    // All that this carry finds is a conflict, so only the ledger changes. Undone, the one before it is in force again and would pass the old row.
    change(s.path, "UPDATE brain_sticky_notes SET content='Water them weekly'");
    assert.deepEqual([(await carry(kb, loader, s.read())).receipts, await back()], [[], [most - 1, [identityText(sn)], [l1, identityText(sn)]]]);
    const ledger = (await kb.list(loader, { ...at, prefix: "host.ledger" }))[0]!.key;
    await kb.undo(person, (await kb.history(loader, ledger, { space: A.space }))[0]!.changeset, "away with it");
    assert.equal((await kb.get(loader, ledger, at))!.rev, 1);
    await assert.rejects(back(), { code: "CONFLICT", message: /carry again first/ });
    assert.equal((await prove(kb, loader, s.read())).unfinished, true);
    await carry(kb, loader, s.read());
    assert.deepEqual(await back(), [most - 1, [identityText(sn)], [l1, identityText(sn)]]);
  });

  test("a row that a stopped carry wrote and the source then lost is written back, and is nobody's stray", async (t) => {
    const kb = await open(t), s = store("project-a"), { db } = blank(s.path), row = (table: string, key: string) => identityText(id("project-a", table, key));
    await carry(kb, loader, s.read());
    // One is new and one says something else. Both got through, and the third did not.
    change(s.path, "INSERT INTO brain_learnings (id, insight, created_at) VALUES ('L-2', 'Brand new', '2026-05-01 00:00:00'); UPDATE brain_patterns SET pattern='Moved'; UPDATE brain_sticky_notes SET content='Moved'");
    await assert.rejects(carry(kb, loader, s.read(), { stop: (step) => { if (step === 2) throw new Error("stopped"); } }), /stopped/);
    change(s.path, "DELETE FROM brain_learnings WHERE id='L-2'; DELETE FROM brain_patterns");
    const lost = [row("brain_learnings", "L-2"), row("brain_patterns", "P-1")];
    assert.deepEqual((await carry(kb, loader, s.read())).gone.sort(), lost);
    assert.deepEqual(await writeBack(kb, loader, "project-a", db), { written: 35, left: [], edited: [] });
    assert.deepEqual([db.prepare("SELECT insight FROM brain_learnings WHERE id='L-2'").get()!.insight, db.prepare("SELECT pattern FROM brain_patterns").get()!.pattern], ["Brand new", "Moved"]);
    assert.deepEqual((await prove(kb, loader, s.read())).extra.sort(), lost);
    const other = store("project-b");
    await carry(kb, loader, other.read());
    whole(await prove(kb, loader, other.read()));
  });

  test("a name of the secret that was used and undone is passed by and told, and with none left nothing is carried", async (t) => {
    const kb = await open(t), full = await open(t), s = store("project-a"), stranger: Actor = { ...person, id: "stranger" }, space = A.space;
    const put = async (kb: Akb<HostKinds>, key: string, kind: "memory_secret" | "memory_record" = "memory_secret") => (await kb.submit(stranger, { reason: "first", ops: [{ op: "create", space, kind, key, title: "Mine", audience: "restricted", data: { text: kind === "memory_secret" ? "0".repeat(64) : "{}" } }] })).id;
    const ids = [await put(kb, SECRETS[0]!), await put(kb, SECRETS[1]!)], head = await kb.head();
    // In force it might be the secret of the real carrier.
    await assert.rejects(carry(kb, loader, s.read()), { code: "CONFLICT", message: /Check the carrier id/ });
    assert.equal(await kb.head(), head);
    for (const x of ids) await kb.undo(person, x, "not theirs");
    const done = await carry(kb, loader, s.read());
    assert.deepEqual(done.findings.map((x) => x.row).filter((x) => x.startsWith("host.")), SECRETS.slice(0, 2));
    assert.deepEqual((await kb.list(loader, { spaces: [space], kind: "memory_secret" })).map((x) => x.key), [SECRETS[2]]);
    whole(await prove(kb, loader, s.read()));
    // Once the carrier has its own, a record of someone else is told and stops nothing.
    await put(kb, SECRETS[3]!);
    await put(kb, "host.ledger", "memory_record");
    const p = await prove(kb, loader, s.read());
    assert.deepEqual([p.ok, p.proven, p.refused.map((x) => x.row).sort()], [false, 34, ["host.ledger", SECRETS[3]]]);
    assert.deepEqual([(await carry(kb, loader, s.read())).receipts, (await writeBack(kb, loader, "project-a", blank(s.path).db)).written], [[], 34]);
    for (const key of SECRETS) await full.undo(person, await put(full, key), "not theirs");
    const last = await full.head();
    await assert.rejects(carry(full, loader, s.read()), { code: "CONFLICT", message: /nothing was carried. Add a name to SECRETS/ });
    assert.equal(await full.head(), last);
  });

  test("a carrier under another id than the one that carried is refused by every call, and nothing is written", async (t) => {
    const kb = await open(t), s = store("project-a"), { db, rows } = blank(s.path), renamed: Actor = { ...loader, id: "renamed" };
    await carry(kb, loader, s.read());
    const head = await kb.head();
    for (const ask of [() => carry(kb, renamed, s.read()), () => prove(kb, renamed, s.read()), () => takeBack(kb, person, renamed, "project-a"), () => writeBack(kb, renamed, "project-a", db)]) await assert.rejects(ask, { code: "CONFLICT", message: /Check the carrier id/ });
    assert.deepEqual([await kb.head(), rows(), db.isTransaction], [head, 0, false]);
    whole(await prove(kb, loader, s.read()));
  });

  test("a receipt and a ledger too long for one record come in parts, and are written again after an undo", async (t) => {
    const kb = await open(t), s = store("project-a"), small = { lines: 3, share: 4 }, parts = async (prefix: string) => (await kb.list(loader, { spaces: [A.space], prefix, limit: 1000 })).map((f) => f.key);
    const ids = (await carry(kb, loader, s.read(), small)).receipts.flatMap((r) => r.ids), full = { written: s.read().rows.length - STAYS, left: [], edited: [] }, ledger = await parts("host.ledger");
    assert.ok(ledger.length > 1);
    assert.equal((await parts("host.receipt")).length, Math.ceil(ids.length / 3));
    assert.deepEqual(await writeBack(kb, loader, "project-a", blank(s.path).db), full);
    await kb.undo(person, (await kb.history(loader, ledger[0]!, { space: A.space }))[0]!.changeset, "away with it");
    await assert.rejects(writeBack(kb, loader, "project-a", blank(s.path).db), { code: "CONFLICT" });
    // In parts once more, and then all in one.
    for (const limits of [small, {}]) {
      assert.deepEqual((await carry(kb, loader, s.read(), limits)).receipts, []);
      whole(await prove(kb, loader, s.read()));
      assert.deepEqual(await writeBack(kb, loader, "project-a", blank(s.path).db), full);
    }
    assert.deepEqual((await takeBack(kb, person, loader, "project-a")).undone.sort(), ids.sort());
  });

  test("the proof does not hold while a carry is unfinished, nor when all of it is held", async (t) => {
    const kb = await open(t), s = store("project-a"), submit = kb.submit.bind(kb), other = await open(t);
    // Stopped when every row is in and only the receipt is not finished.
    let records = 0;
    kb.submit = (async (who, sub) => { if (sub.reason === "a record of the carrier" && ++records > 1) throw new Error("stopped"); return submit(who, sub); }) as typeof kb.submit;
    await assert.rejects(carry(kb, loader, s.read()), /stopped/);
    const p = await prove(kb, loader, s.read());
    assert.deepEqual([p.ok, p.unfinished, p.proven, p.missing, p.changed, p.extra, p.refused], [false, true, s.read().rows.length - STAYS, [], [], [], []]);
    kb.submit = submit;
    await carry(kb, loader, s.read());
    whole(await prove(kb, loader, s.read()));
    const held = readStore(s.path, "project-a", Object.fromEntries(Object.entries(PLAN).map(([t, { key }]) => [t, { as: "held", key, why: "stays" }])), MINE);
    await carry(other, loader, held);
    const none = await prove(other, loader, held);
    assert.deepEqual([none.ok, none.proven, none.held.length, none.refused, none.missing], [false, 0, held.rows.length, [], []]);
  });

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " believes only receipts that the carrier wrote, and only about its own changes in that space", async (t) => {
    const kb = await open(t, make), a = store("project-a"), b = store("project-b"), space = A.space;
    const mine = (await carry(kb, loader, a.read())).receipts.flatMap((r) => r.ids), abroad = (await carry(kb, loader, b.read())).receipts[0]!.ids[0]!, receipt = (await kb.list(loader, { spaces: [space], prefix: "host.receipt" }))[0]!.key;
    const add = (who: Actor, space: string, key: string) => kb.submit(who, { reason: "by other means", ops: [{ op: "create", space, kind: "memory_note", key, title: key, audience: "personal", data: { text: key, standing: "accepted", origin: "none" } }] });
    const loose = await add(loader, space, "note.loose"), theirs = await add(person, space, "note.theirs");
    await add(loader, GLOBAL_SPACE, "note.stray");
    const records = (await kb.list(loader, { spaces: [space], kind: "memory_record" })).map((x) => x.key);
    const file = (who: Actor, key: string, id: string, audience = "restricted") => kb.submit(who, { reason: "a receipt", evidence: [{ type: "document", ref: "notes" }], ops: [{ op: "create", space, kind: "memory_record", key, title: "Record of the carrier", audience, ...(who.kind === "agent" ? { distinct_from: [...records, "host.receipt.author", "host.receipt.space", "host.receipt.target", "host.receipt.open"] } : {}), data: { text: JSON.stringify({ seed: "x", done: true, ids: ["w" + id] }) } }] });
    const bridge = await add(loader, space, "note.bridge"), dump = kb.dump.bind(kb);
    // The library lets nobody replace an entry of another space, so only a store that was tampered with holds such a change.
    kb.dump = async () => { const all = await dump(); for (const c of all.tables.akb_changeset!) if (c.id === bridge.id) c.ops = JSON.stringify(JSON.parse(String(c.ops)).map((o: object) => ({ ...o, op: "supersede", replaces: [{ space: spaceOf("project-b"), key: "note.far", base: 1 }] }))); return all; };
    // Each is well formed and wrong in one point: who wrote it, where the change it names was made, who made that, who may read it, that an agent of the same name wrote it, and what the change replaces.
    await file(person, "host.receipt.author", loose.id);
    await file(loader, "host.receipt.space", abroad);
    await file(loader, "host.receipt.target", theirs.id);
    await file(loader, "host.receipt.open", loose.id, "personal");
    const agent = await file({ ...loader, kind: "agent" }, "host.receipt.agent", loose.id);
    assert.equal((await kb.review(person, agent.id, "approve")).status, "published");
    await file(loader, "host.receipt.replaces", bridge.id);
    const wrong = ["agent", "author", "open", "replaces", "space", "target"].map((x) => "host.receipt." + x), p = await prove(kb, loader, a.read()), again = await carry(kb, loader, a.read());
    assert.deepEqual([p.ok, p.refused.map((x) => x.row).sort(), p.missing, p.changed], [false, wrong, [], []]);
    assert.deepEqual([again.receipts, wrong.every((k) => again.findings.some((x) => x.row === k))], [[], true]);
    // What the carrier's own author made by other means is explained by no row. Of a space that was taken from them nobody is told.
    assert.deepEqual([p.extra.sort(), (await prove(kb, { ...loader, spaces: ["main", "project:*"] }, a.read())).extra.sort()], [["note.bridge", "note.loose", GLOBAL_SPACE + "/note.stray"], ["note.bridge", "note.loose"]]);
    // A real one that someone changed stops everything that needs it, until that is undone.
    const base = (await kb.get(loader, receipt, { spaces: [space] }))!.rev, r = await kb.submit(person, { reason: "altered", ops: [{ op: "update", space, key: receipt, base, set: { data: { text: "{}" } } }] });
    for (const ask of [() => carry(kb, loader, a.read()), () => writeBack(kb, loader, "project-a", blank(a.path).db), /* Nor has someone else anything here to take back. */ () => takeBack(kb, person, person, "project-a")]) await assert.rejects(ask, { code: "CONFLICT" });
    await kb.undo(person, r.id, "as it was");
    const back = await takeBack(kb, person, loader, "project-a");
    assert.deepEqual([back.undone.sort(), back.skipped, back.refused.map((x) => x.row).sort()], [mine.sort(), [], wrong]);
    // The very same receipt, by the carrier, counts.
    await file(loader, "host.receipt.own", loose.id);
    assert.deepEqual((await takeBack(kb, person, loader, "project-a")).undone, [loose.id]);
    for (const key of ["note.theirs", "note.bridge"]) assert.ok(await kb.get(loader, key, { spaces: [space] }));
    kb.dump = dump;
    const other = await prove(kb, loader, b.read());
    assert.deepEqual([other.missing, other.changed, other.proven], [[], [], b.read().rows.length - STAYS]);
    assert.deepEqual(await kb.verifyIntegrity(), []);
  });

  test("a carry that was stopped before its receipt is still told from the work of others, and can be taken back", async (t) => {
    const kb = await open(t), s = store("project-a"), stop = (n: number) => (step: number) => { if (step === n) throw new Error("stopped"); }, text = async (key: string) => (await kb.get(loader, key, { spaces: [A.space] }))!.data.text;
    await carry(kb, loader, s.read());
    change(s.path, "UPDATE brain_learnings SET insight='Once'; UPDATE brain_patterns SET pattern='Once'; UPDATE brain_sticky_notes SET content='Once'");
    await assert.rejects(carry(kb, loader, s.read(), { stop: stop(2) }), /stopped/);
    const keys = [A.learning("L-1"), A.pattern("P-1"), keyOf(id("project-a", "brain_sticky_notes", "SN-001"), "memory_note")], said = await Promise.all(keys.map(text)), sent = keys.filter((_, i) => String(said[i]).startsWith("Once"));
    assert.equal(sent.length, 2);
    // Someone changes one of the two that got through, under the run it came with. The other moves on in the source.
    const run = (await kb.dump()).tables.akb_changeset!.filter((c) => c.author_id === loader.id && c.reason === "carry what the source says now").at(-1)!.run, base = (await kb.get(loader, sent[0]!, { spaces: [A.space] }))!.rev;
    await kb.submit(person, { reason: "said here", run: String(run), ops: [{ op: "update", space: A.space, key: sent[0]!, base, set: { data: { text: "Said here" } } }] });
    change(s.path, "UPDATE brain_learnings SET insight='Twice'; UPDATE brain_patterns SET pattern='Twice'; UPDATE brain_sticky_notes SET content='Twice'");
    await assert.rejects(carry(kb, loader, s.read(), { stop: stop(0) }), /stopped/);
    const done = await carry(kb, loader, s.read());
    assert.deepEqual([done.updated, done.conflicts.length], [2, 1]);
    assert.equal(await text(sent[0]!), "Said here");
    for (const key of keys) if (key !== sent[0]) assert.match(String(await text(key)), /^Twice/);
    const head = await kb.head();
    assert.deepEqual([(await carry(kb, loader, s.read())).receipts, await kb.head()], [[], head]);
    // Stopped once more, and taken back with no receipt but the unfinished one.
    change(s.path, "UPDATE brain_observations SET title='Once' WHERE id IN ('O-1', 'O-2')");
    await assert.rejects(carry(kb, loader, s.read(), { stop: stop(1) }), /stopped/);
    const { skipped } = await takeBack(kb, person, loader, "project-a");
    // What stands beneath the edit of someone else: the row as it first came, and its change.
    assert.equal(skipped.length, 2);
    assert.deepEqual((await kb.list(loader, { spaces: [A.space], limit: 1000 })).filter((f) => f.kind !== "memory_record").map((f) => f.key).sort(), [sent[0]!, SECRET].sort());
    // The carrier's own author at work under both runs of a carry that was stopped, with keys that only look like those of the carry. One would be the next row of the batch.
    const fresh = await open(t);
    await assert.rejects(carry(fresh, loader, store("project-a").read(), { stop: stop(2) }), /stopped/);
    const runs = [...new Set((await fresh.dump()).tables.akb_changeset!.flatMap((c) => c.run ? [String(c.run)] : []))].sort();
    assert.deepEqual(runs.map((r) => r.split("-")[0]), ["carry", "migration"]);
    const size = (await fresh.dump()).tables.akb_changeset!.filter((c) => c.run === runs[1]).length, alike: [run: string, key: string][] = [[runs[0]!, "w-manual"], [runs[0]!, "c-manual"], [runs[0]!, "w-" + "0".repeat(64) + "-" + "0".repeat(64)], [runs[1]!, runs[1] + "-manual"], [runs[1]!, runs[1] + "-" + size], [runs[1]!, "other"]], notes = alike.map((_, i) => "note.beside." + "abcdef"[i]), ids: string[] = [];
    for (const [i, [run, idempotency_key]] of alike.entries()) ids.push((await fresh.submit(loader, { reason: "by other means", run, idempotency_key, ops: [{ op: "create", space: A.space, kind: "memory_note", key: notes[i]!, title: notes[i]!, audience: "personal", data: { text: notes[i]!, standing: "accepted", origin: "none" } }] })).id);
    // Someone who reads the seed files a change under the run the first batch would have had with one row. The real batch is still found.
    const [begun] = await fresh.list(loader, { spaces: [A.space], kind: "memory_record" }), { seed } = JSON.parse((await fresh.get(loader, begun!.key, { spaces: [A.space], kind: "memory_record" }))!.data.text), planted = "migration-" + digest([loader.id, sha256(seed + " 0 1")]);
    assert.ok(size > 1 && runs[1] === "migration-" + digest([loader.id, sha256(seed + " 0 " + size)]));
    notes.push("note.planted");
    await fresh.submit(person, { reason: "planted", run: planted, idempotency_key: planted + "-0", ops: [{ op: "create", space: A.space, kind: "memory_note", key: "note.planted", title: "Planted", audience: "personal", data: { text: "Planted", standing: "accepted", origin: "none" } }] });
    const back = await takeBack(fresh, person, loader, "project-a");
    assert.deepEqual([back.skipped, back.refused.map((x) => x.what.split(": ").at(-1)).sort(), back.undone.filter((x) => ids.includes(x))], [[], ids.sort(), []]);
    assert.deepEqual((await fresh.list(loader, { spaces: [A.space], limit: 1000 })).filter((f) => f.kind !== "memory_record").map((f) => f.key).sort(), [SECRET, ...notes].sort());
  });

  test("a carry stopped at any point can be taken back whole, also between two batches", async (t) => {
    let n = 0;
    for (let stopped = true; stopped; n++) {
      const kb = await open(t), s = store("project-a");
      await carry(kb, loader, s.read());
      // One closing, two batches of new rows, and two changed rows.
      change(s.path, "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<=" + BATCH + ") INSERT INTO brain_learnings (id, insight, created_at) SELECT 'N-'||i, 'New '||i, '2026-05-01 00:00:00' FROM n; UPDATE brain_learnings SET insight='Moved' WHERE id='L-1'; UPDATE brain_observations SET peer_id='peer-seven' WHERE id='O-2'");
      stopped = await carry(kb, loader, s.read(), { stop: (step) => { if (step === n) throw new Error("stopped"); } }).then(() => false, (e: Error) => { assert.equal(e.message, "stopped"); return true; });
      const { skipped, refused } = await takeBack(kb, person, loader, "project-a");
      assert.deepEqual([skipped, refused, (await kb.list(loader, { spaces: [A.space], limit: 1000 })).filter((f) => f.kind !== "memory_record").map((f) => f.key)], [[], [], [SECRET]], "stopped at " + n);
    }
    // Five stops, and the one that went through.
    assert.equal(n, 6);
  });

  test("two rows that share what they are named by are held with what names them, in whatever order they stand", async (t) => {
    const sum = BINARY.sha256, attachments = PLAN.docs_attachments!, refs = PLAN.docs_attachment_refs!, doc = (d: string) => id("project-a", "docs_attachments", d);
    assert.ok(attachments.as === "entry" && refs.as === "edge");
    const plan: Plan = { ...PLAN, docs_attachments: { ...attachments, successorBy: "sha256" }, docs_attachment_refs: { ...refs, from: (r) => ({ table: "docs_attachments", id: r.attachment_id!, by: "sha256" }) } };
    for (const twin of ["doc-0", "doc-c"]) {
      const kb = await open(t), path = store("project-a").path, read = () => readStore(path, "project-a", plan, MINE);
      change(path, "UPDATE docs_attachments SET superseded_by='" + sum + "' WHERE id='doc-a'; UPDATE docs_attachment_refs SET attachment_id='" + sum + "'");
      whole(await prove(kb, loader, (await carry(kb, loader, read()), read())));
      assert.ok(await kb.get(loader, keyOf(doc("doc-b"), "memory_document"), { spaces: [A.space] }));
      const fresh = await open(t);
      change(path, "INSERT INTO docs_attachments (id, sha256, slug, created_at, body) SELECT '" + twin + "', sha256, 'twin', '2026-01-03 00:00:00', body FROM docs_attachments WHERE id='doc-b'");
      const done = await carry(fresh, loader, read());
      assert.deepEqual(done.held.filter((h) => h.row.identity.table.startsWith("docs_")).map((h) => identityText(h.row.identity)).sort(), [doc("doc-a"), doc("doc-b"), doc(twin), id("project-a", "docs_attachment_refs", sum, "task", "T1")].map(identityText).sort());
      for (const d of ["doc-b", twin]) assert.match(found(done, doc(d)), /shares its sha256/);
      assert.match(found(done, doc("doc-a")), /more than one answers/);
      for (const d of ["doc-a", "doc-b", twin]) assert.equal(await fresh.get(loader, keyOf(doc(d), "memory_document"), { spaces: [A.space] }), null);
      whole(await prove(fresh, loader, read()), 31);
    }
  });

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " closes an entry with every tie and copy, and no name tells what it was", async (t) => {
    const kb = await open(t, make), s = store("project-a"), me = reader("project-a"), key = A.observation("O-1");
    change(s.path, "INSERT INTO brain_page_nodes VALUES ('observation:O-1', 'Port of project-a', '2026-01-05 00:00:00')");
    await carry(kb, loader, s.read());
    // Only whoever reads everything has the secret.
    const secret = (await kb.get(loader, SECRET, { spaces: [A.space], kind: "memory_secret" }))!.data.text;
    assert.match(secret, /^[0-9a-f]{64}$/);
    for (const who of [me, { ...me, kind: "human" as const, roles: ["editor"] }]) { assert.equal(await kb.get(who, SECRET, { spaces: [A.space] }), null); assert.deepEqual(await kb.history(who, SECRET, { space: A.space }), []); assert.ok(!(await told(kb, who)).includes(secret)); }
    const stays = new Set((await prove(kb, loader, s.read())).held.map((h) => h.row)), rows = s.read().rows, edges = rows.filter((r) => r.plan.as === "edge" && !stays.has(identityText(r.identity))), named = edges.filter((r) => [r.row.from_id, r.row.to_id].includes("tobservation:O-1")), held = await kb.list(loader, { spaces: [A.space], kind: "memory_edge", limit: 1000 });
    assert.deepEqual(held.map((f) => f.key).sort(), edges.map((r) => tieKey(r.identity, secret)).sort());
    // No title or tag names an end, since neither can be closed for a reader who may see the tie.
    for (const f of held) { const e = (await kb.get(loader, f.key, { spaces: [A.space] }))!; assert.deepEqual([e.title, e.tags], ["Tie", []]); }
    // Whatever someone could work out from a guess is nowhere in what they are told, before the closing or after it.
    const guesses = [...edges.flatMap(({ identity: i }) => [tieKey(i, ""), keyOf(i, "memory_edge")]), ...rows.flatMap(({ identity: i, digest, origin }) => [sha256(identityText(i)), identityText(i), digest, JSON.stringify(origin).slice(1, -1)])];
    const before = await told(kb, me), mine = async () => (await graph(kb, loader, me, "project-a")).from, count = async () => [...(await mine()).values()].flat().length, had = await count();
    for (const g of [...guesses, ...held.map((f) => f.key)]) assert.ok(!before.includes(g), g);
    const was = await graph(kb, loader, me, "project-a"), lost = [...ties(was, { key }, "from", { ended: true }), ...ties(was, { key }, "to", { ended: true })];
    assert.ok(lost.length > 3 && lost.length < had && lost.every((x) => x.citation === undefined));
    const done = await close(kb, person, loader, "project-a", key);
    assert.deepEqual([done.left, done.pending], [[], 0]);
    for (const r of named) assert.ok(done.closed.includes(tieKey(r.identity, secret)));
    assert.equal(await count(), had - lost.length);
    const after = await told(kb, me);
    for (const g of [...guesses, ...held.map((f) => f.key), key, "Port of project-a"]) assert.ok(!after.includes(g), g);
    for (const k of [...named.map((r) => tieKey(r.identity, secret)), key]) { assert.equal(await kb.get(me, k, { spaces: [A.space] }), null); assert.deepEqual(await kb.history(me, k, { space: A.space }), []); }
    // A person closed it, so the source does not open it again.
    const again = await carry(kb, loader, s.read());
    assert.deepEqual([again.receipts, again.conflicts.map((c) => c.row)], [[], [identityText(id("project-a", "brain_observations", "O-1"))]]);
    // Another store makes other names of the same ties.
    const other = await open(t, make);
    await carry(other, loader, s.read());
    for (const f of await other.list(loader, { spaces: [A.space], kind: "memory_edge", limit: 1000 })) assert.ok(!held.some((x) => x.key === f.key));
  });

  test("a replaced row never reads as accepted, whoever may read what replaced it", async (t) => {
    const kb = await open(t), s = store("project-a"), me = reader("project-a");
    // One gives way to something more private, one is itself more private than what came after it.
    change(s.path, "UPDATE brain_decisions SET confirmation_state='accepted'; UPDATE brain_decisions SET superseded_by='D010' WHERE id='D009'; UPDATE brain_decisions SET peer_id='peer-seven' WHERE id IN ('D010','D001')");
    const done = await carry(kb, loader, s.read()), why = (d: string) => found(done, id("project-a", "brain_decisions", d));
    for (const [d, says] of [["D001", /is more private than its successor/], ["D005", /circle/], ["D006", /circle/], ["D007", /does not exist/], ["D008", /no newer/], ["D009", /replaced by something more private/]] as const) assert.match(why(d), says);
    whole(await prove(kb, loader, s.read()), 31);
    let carried = 0;
    for (const r of s.read().rows) if (r.identity.table === "brain_decisions" && r.row.superseded_by != null) {
      const versions = await kb.history(loader, keyOf(r.identity, "memory_decision"), { space: A.space });
      carried += versions.length;
      assert.ok(versions.every((v) => v.data.standing === "superseded"), identityText(r.identity));
    }
    assert.equal(carried, 2);
    assert.ok(!(await told(kb, me)).includes(A.decision("D010")));
    // Its successor ended since, or had ended already when both came. What it replaced does not come back.
    change(s.path, "UPDATE brain_decisions SET invalid_at='2026-04-01 00:00:00' WHERE id='D003'");
    const late = await open(t);
    for (const store of [kb, late]) {
      await carry(store, loader, s.read());
      for (const d of ["D002", "D003", "D004"]) assert.equal(await store.get(me, A.decision(d)), null, d);
      whole(await prove(store, loader, s.read()), 27);
    }
    // A successor that is gone from the source: what was tied here cannot be edited, and the proof says so.
    change(s.path, "DELETE FROM brain_decisions WHERE id='D003'");
    assert.deepEqual((await prove(kb, loader, s.read())).changed.map((c) => c.row).sort(), ["D002", "D004"].map((d) => identityText(id("project-a", "brain_decisions", d))));
  });

  test("a date without a zone is held unless the plan calls the column UTC, and then it is the same moment on every machine", async (t) => {
    const was = process.env.TZ, local = new Set<number>(), said = new Set<string>(), s = store("project-a"), learnings = PLAN.brain_learnings!;
    t.after(() => { if (was === undefined) delete process.env.TZ; else process.env.TZ = was; });
    assert.ok(learnings.as === "entry");
    const silent = readStore(s.path, "project-a", { ...PLAN, brain_learnings: { ...learnings, utc: ["invalid_at"] } }, MINE);
    for (const zone of ["America/New_York", "Pacific/Kiritimati"]) {
      process.env.TZ = zone;
      local.add(new Date("2026-01-01T00:00:00").getTime());
      for (const c of ["2026-01-01T00:00:00", "2026-01-01 00:00:00", "2026-01-01 00:00", "2026-01-01T00:00", "2026-01-01"]) { assert.equal(instant("t" + c, true), "2026-01-01T00:00:00.000Z", zone + " " + c); assert.equal(instant("t" + c), undefined, c); }
      for (const c of ["2026-01-01T00:00:00.000Z", "2026-01-01 02:00:00+02:00", "2025-12-31T19:00:00-0500"]) for (const utc of [true, false]) assert.equal(instant("t" + c, utc), "2026-01-01T00:00:00.000Z", c);
      for (const c of ["12", "Jan 1 2026", "not a date", "2026-02-30", "1/2/2026", "", "0026-01-01"]) assert.equal(instant("t" + c, true), undefined, c);
      assert.equal(instant("i1767225600000"), "2026-01-01T00:00:00.000Z");
      for (const [snap, held] of [[silent, true], [s.read(), false]] as const) {
        const kb = await open(t);
        const done = await carry(kb, loader, snap), l1 = await kb.get(loader, A.learning("L-1"), { spaces: [A.space] });
        whole(await prove(kb, loader, snap), held ? 31 : 34);
        assert.equal(done.held.some((h) => h.row.identity.table === "brain_learnings" && /without a zone in created_at/.test(h.why)), held);
        assert.equal(l1?.valid.from, held ? undefined : "2026-01-01T00:00:00.000Z");
        said.add(held + " " + JSON.stringify(done.findings));
      }
    }
    // Two zones that differ, one answer for each plan.
    assert.deepEqual([local.size, said.size], [2, 2]);
  });

  test("dates of rows and ties count, what is wrong with one is said, and an end is found by the column the plan names", async (t) => {
    const kb = await open(t), path = store("project-a").path, sum = BINARY.sha256, doc = (d: string) => keyOf(id("project-a", "docs_attachments", d), "memory_document");
    change(path, `UPDATE brain_patterns SET invalid_at='whenever'; UPDATE brain_decisions SET invalid_at='2026-02-30 00:00:00' WHERE id='D003'; UPDATE brain_page_edges SET created_at='someday' WHERE edge_type='co_retrieved';
      UPDATE docs_attachments SET superseded_by='${sum}' WHERE id='doc-a'; UPDATE docs_attachment_refs SET attachment_id='${sum}';`);
    const attachments = PLAN.docs_attachments!, refs = PLAN.docs_attachment_refs!;
    assert.ok(attachments.as === "entry" && refs.as === "edge");
    const snap = readStore(path, "project-a", { ...PLAN, docs_attachments: { ...attachments, successorBy: "sha256" }, docs_attachment_refs: { ...refs, from: (r) => ({ table: "docs_attachments", id: r.attachment_id!, by: "sha256" }) } }, MINE);
    const done = await carry(kb, loader, snap), edge = (...key: string[]) => id("project-a", "brain_page_edges", ...key);
    assert.match(found(done, id("project-a", "brain_observations", "O-3")), /no readable start date/);
    for (const x of [id("project-a", "brain_patterns", "P-1"), id("project-a", "brain_decisions", "D003")]) assert.match(found(done, x), /end date that is no date/);
    // It was accepted, and nobody can tell whether it still holds.
    assert.equal((await kb.get(loader, A.decision("D003"), { spaces: [A.space], kind: "memory_decision" }))!.data.standing, "unverified");
    assert.match(found(done, edge("observation:O-1", "learning:gone", "supports")), /end that does not exist/);
    assert.match(found(done, edge("observation:O-1", "observation:O-7", "was_near")), /end that is not in force/);
    assert.match(found(done, edge("observation:O-1", "observation:O-6", "supports")), /end that is hidden/);
    assert.match(found(done, edge("observation:O-1", "pattern:P-1", "co_retrieved")), /date that is no date/);
    assert.equal((await kb.get(loader, doc("doc-a"), { spaces: [A.space] }))!.key, doc("doc-b"));
    assert.deepEqual(ties(await graph(kb, loader, reader("project-a"), "project-a"), { outside: "task:T1" }, "to").filter((x) => x.edge === "attached").map((x) => x.other), [{ key: doc("doc-b") }]);
    const secret = (await kb.get(loader, SECRET, { spaces: [A.space], kind: "memory_secret" }))!.data.text, tie = tieKey(edge("observation:O-1", "decision:D003", "supports"), secret);
    assert.equal((await kb.get(loader, tie, { spaces: [A.space] }))!.valid.from, "2026-01-06T00:00:00.000Z");
    assert.equal(await kb.get(loader, tie, { spaces: [A.space], at: "2026-01-05" }), null);
  });

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " lets a scoped agent write where the policy says, and tells it nothing of what is hidden but that a name is taken", async (t) => {
    const kb = await open(t, make), me = reader("project-a"), evidence = [{ type: "document" as const, ref: "notes" }];
    await carry(kb, loader, store("project-a").read());
    await carry(kb, loader, store("project-b").read());
    const said = await kb.submit(me, { reason: "learned", evidence, ops: [{ op: "create", space: A.space, kind: "memory_note", key: "note.mine", title: "Mine", audience: "personal", data: { text: "Tides turn", standing: "proposed", origin: "none" } }] });
    // Its own notes wait for a person, and a person's word lets them stand.
    assert.equal(said.status, "pending");
    assert.equal(await kb.get(me, "note.mine", { spaces: [A.space] }), null);
    await kb.review(person, said.id, "approve");
    assert.ok(await kb.get(me, "note.mine", { spaces: [A.space] }));
    const seen = (await kb.get(me, A.learning("L-1")))!;
    assert.equal((await kb.submit(me, { reason: "still so", evidence, ops: [{ op: "verify", space: A.space, key: seen.key, base: seen.rev }] })).status, "published");
    // The same words come back for a hidden key and for one that never was, but for the key itself.
    const refused = async (key: string, op: (key: string) => Op<HostKinds>) => { const e = await kb.submit(me, { reason: "try", evidence, ops: [op(key)] }).then(() => undefined, (e: { code: string; message: string }) => e); assert.ok(e, key); return [e.code, e.message.replaceAll(key, "KEY")]; };
    const never = A.observation("O-999"), there = spaceOf("project-b"), theirs = keyOf(id("project-b", "brain_observations", "O-1"), "memory_observation");
    const closedTie = (await close(kb, person, loader, "project-a", A.observation("O-1"))).closed.find((k) => k.startsWith("edge."));
    assert.ok(closedTie);
    for (const key of [A.observation("O-6"), closedTie, SECRET]) for (const op of [
      (key: string) => ({ op: "update" as const, space: A.space, key, base: 1, set: { data: { text: "guess" } } }), (key: string) => ({ op: "retire" as const, space: A.space, key, base: 1 }), (key: string) => ({ op: "verify" as const, space: A.space, key, base: 1 }),
      (key: string) => ({ op: "supersede" as const, space: A.space, kind: "memory_note" as const, key: "note.over", title: "Over", audience: "personal", replaces: [{ space: A.space, key, base: 1 }], data: { text: "guess", standing: "proposed" as const, origin: "none" } }),
    ]) assert.deepEqual(await refused(key, op), await refused(never, op));
    for (const op of [(key: string) => ({ op: "update" as const, space: there, key, base: 1, set: { data: { text: "guess" } } }), (key: string) => ({ op: "create" as const, space: there, kind: "memory_note" as const, key, title: "Guess", audience: "personal", data: { text: "guess", standing: "proposed" as const, origin: "none" } })]) {
      const no = await refused(theirs, op);
      assert.equal(no[0], "DENIED");
      assert.deepEqual(no, await refused(never, op));
    }
    // A new entry is the known limit in AGENTS.md: names are unique, so a guess at one that is taken is refused where a free one waits for a person.
    // That shows that something of this name is there, in the same words for all of them, and nothing of what it is.
    const add = (key: string): Op<HostKinds> => ({ op: "create", space: A.space, kind: "memory_note", key, title: "Guess", audience: "personal", data: { text: "guess", standing: "proposed", origin: "none" } });
    for (const key of [A.observation("O-6"), closedTie, SECRET]) assert.deepEqual(await refused(key, add), ["DENIED", "this change clashes with something outside your access; ask someone who can see it"]);
    assert.equal((await kb.submit(me, { reason: "try", evidence, ops: [add(never)] })).status, "pending");
    assert.deepEqual(await kb.verifyIntegrity(), []);
  });

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " leaves a reader nothing of a space that was taken from them", async (t) => {
    const kb = await open(t, make), both = reader("project-a", "project-b"), one = { ...both, spaces: [spaceOf("project-b")] }, key = A.observation("O-1");
    await carry(kb, loader, store("project-a").read());
    await carry(kb, loader, store("project-b").read());
    const hits = async (who: Actor) => (await kb.search(who, "relay port listens", { limit: 50 })).map((f) => f.space);
    assert.ok(await kb.get(both, key));
    assert.ok((await hits(both)).includes(A.space));
    assert.ok((await kb.history(both, key, { space: A.space })).length > 0);
    assert.ok(reach(await graph(kb, loader, both, "project-a"), { key }, "from").length > 0);
    assert.equal(await kb.get(one, key), null);
    assert.deepEqual([...new Set(await hits(one))], [spaceOf("project-b")]);
    assert.ok((await kb.list(one, { limit: 10_000 })).every((f) => f.space === spaceOf("project-b")));
    for (const ask of [() => kb.get(one, key, { spaces: [A.space] }), () => kb.search(one, "relay", { spaces: [A.space] }), () => kb.history(one, key, { space: A.space }), () => kb.trace(one, key, { spaces: [A.space] }), () => graph(kb, loader, one, "project-a")]) await assert.rejects(async () => ask(), { code: "DENIED" });
    // The same holds for whoever carries, though they may still read everything elsewhere.
    const lost = { ...loader, spaces: ["main", spaceOf("project-b")] }, apart = { ...person, spaces: lost.spaces }, s = store("project-a"), { db, rows } = blank(s.path), head = await kb.head();
    for (const ask of [() => writeBack(kb, lost, "project-a", db), () => carry(kb, lost, s.read()), () => prove(kb, lost, s.read()), () => takeBack(kb, apart, loader, "project-a"), () => close(kb, apart, loader, "project-a", key), () => graph(kb, lost, both, "project-a")]) await assert.rejects(ask, { code: "DENIED" });
    assert.deepEqual([rows(), db.isTransaction, await kb.head()], [0, false, head]);
    assert.ok((await writeBack(kb, loader, "project-a", db)).written > 0);
    assert.ok(!JSON.stringify([await kb.changes(one, { since: 0, limit: 10_000 }), await kb.published(one, { limit: 200 })]).includes(A.space));
  });

  test("the plan finds from every end the rows that name it", () => {
    let ends = 0;
    for (const r of store("project-a").read().rows) {
      const p = r.plan;
      for (const e of p.as === "edge" ? [p.from(r.row), p.to(r.row)] : p.as === "entry" ? [p.about?.(r.row)] : []) if (e && "table" in e) {
        ends++;
        assert.ok(p.as !== "held" && p.names!({ scope: "project-a", table: e.table, id: [e.id] })!.some((w) => Object.entries(w).every(([c, x]) => r.row[c] === x)), identityText(r.identity));
      }
    }
    assert.ok(ends > 15);
  });

  /** One change after the other, and why it cannot be carried by name, if so. */
  const CHANGES: [what: string, sql: string, whole?: RegExp][] = [
    ["a new row and a changed one", "INSERT INTO brain_learnings (id, insight, created_at) VALUES ('L-2', 'Brand new', '2026-02-01 00:00:00'); UPDATE brain_sticky_notes SET content='Water them weekly'"],
    ["a successor that was missing", "INSERT INTO brain_decisions (id, decision, rationale, created_at) VALUES ('D999', 'Here at last', 'It was late', '2026-03-20 00:00:00')"],
    ["a new tie between unchanged ends", "INSERT INTO brain_page_edges VALUES ('observation:O-2', 'learning:L-1', 'supports', 0.5, '2026-01-07 00:00:00', 1)"],
    ["a deleted tie between unchanged ends", "DELETE FROM brain_page_edges WHERE from_id='observation:O-1' AND to_id='decision:D003' AND edge_type='supports'"],
    ["a changed tie", "UPDATE brain_page_edges SET weight=0 WHERE from_id='decision:D003'"],
    ["a tie with an empty part in its key", "INSERT INTO docs_attachment_refs VALUES ('doc-b', 'task', NULL, '2026-01-03 00:00:00', 'someone')"],
    ["what stands gets a successor that is new", "INSERT INTO brain_decisions (id, decision, rationale, created_at) VALUES ('D011', 'Better', 'Because', '2026-03-21 00:00:00'); UPDATE brain_decisions SET superseded_by='D011' WHERE id='D010'"],
    ["what stands gets a successor that stands", "UPDATE brain_decisions SET superseded_by='D999' WHERE id='D009'"],
    ["the end of a chain says something else", "UPDATE brain_decisions SET rationale='Because of more' WHERE id='D003'"],
    ["a deleted row that was replaced", "DELETE FROM brain_decisions WHERE id='D004'"],
    ["a row for fewer readers, with its ties", "UPDATE brain_learnings SET peer_scope='personal' WHERE id='L-1'"],
    ["a row that is over, with its tie", "UPDATE brain_observations SET invalid_at='2026-02-01 00:00:00' WHERE id='O-2'"],
    ["a deleted row, whose ties stay", "DELETE FROM brain_patterns"],
    ["a closed row that a deleted tie still names", "UPDATE brain_observations SET peer_scope='personal' WHERE id='O-1'", /no longer has/],
    ["a row for more readers", "UPDATE brain_learnings SET peer_scope='project' WHERE id='L-1'", /a person was asked/],
    ["a deleted successor", "DELETE FROM brain_decisions WHERE id='D999'", /no longer has/],
    ["another successor than the library has", "UPDATE brain_decisions SET superseded_by='D010' WHERE id='D001'", /another successor/],
  ];
  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " ends a carry of named rows just as a full one", async (t) => {
    const full = await open(t, make), s = watched("project-a"), tells = (d: Done) => new Set(d.findings.map((f) => f.row + ": " + f.what));
    let since = s.at(), before = tells(await carry(full, loader, s.read()));
    // A copy has the same secret, and so the same names.
    const kb = await Akb.restore<HostKinds>(await make(), await full.dump(), { schema: HOST_SCHEMA });
    t.after(() => kb.close());
    for (const [what, sql, whole] of CHANGES) {
      change(s.path, sql);
      const all = await carry(full, loader, s.read()), names = s.named(since), some = await carryNamed(kb, loader, s.from, names), told = tells(all), mine = tells(some);
      if (whole) assert.match(some.whole ?? "", whole, what); else assert.equal(some.whole, undefined, what);
      assert.deepEqual(await kept(kb), await kept(full), what);
      assert.deepEqual([some.made, some.updated, some.closed, some.conflicts], [all.made, all.updated, all.closed, all.conflicts], what);
      // It tells nothing that the full one does not, and everything that is new.
      assert.deepEqual([[...mine].filter((x) => !told.has(x)), [...told].filter((x) => !before.has(x) && !mine.has(x))], [[], []], what);
      for (const h of some.held) assert.equal(h.why, all.held.find((x) => identityText(x.row.identity) === identityText(h.row.identity))?.why, what);
      const head = await kb.head();
      assert.deepEqual([(await carryNamed(kb, loader, s.from, names)).receipts, await kb.head()], [[], head], what + ", again");
      before = told;
      since = s.at();
    }
    assert.deepEqual((await prove(kb, loader, s.read())).changed, (await prove(full, loader, s.read())).changed);
    assert.deepEqual(await kb.verifyIntegrity(), []);
  });

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " keeps the end that a person sets between the moment a carry reads a row and the moment it writes it", async (t) => {
    const key = A.pattern("P-1"), row = identityText(id("project-a", "brain_patterns", "P-1"));
    // A new text alone is one update. New dates are a retire and an update in one change.
    for (const named of [false, true]) for (const [sql, from] of [["UPDATE brain_patterns SET context='Slow network'", "2100-01-01T00:00:00.000Z"], ["UPDATE brain_patterns SET context='Slow network'", undefined], ["UPDATE brain_patterns SET invalid_at='2150-01-01 00:00:00'", "2100-01-01T00:00:00.000Z"], ["UPDATE brain_patterns SET invalid_at='2150-01-01 00:00:00'", undefined]] as const) {
      const kb = await open(t, make), s = watched("project-a"), submit = kb.submit.bind(kb), what = [named ? "named" : "full", sql, from ?? "now"].join(", ");
      await carry(kb, loader, s.read());
      const since = s.at(), stands = async () => (await kept(kb))[key];
      let left: Awaited<ReturnType<typeof stands>>;
      kb.submit = (async (who, sub) => {
        if (sub.reason === "carry what the source says now" && !left) {
          await submit(person, { reason: "ends then", ops: [{ op: "retire", space: A.space, key, base: 1, ...(from ? { from } : {}) }] });
          left = await stands();
        }
        return submit(who, sub);
      }) as typeof kb.submit;
      change(s.path, sql);
      const names = s.named(since), next = () => named ? carryNamed(kb, loader, s.from, names) : carry(kb, loader, s.read());
      // The first meets the end only when it writes, so its two ties still follow the source, where an end in whatever year closes them. The second reads the end,
      // and they follow the row as the person left it: open again while it is in force, closed once it is over.
      const ends = sql.includes("invalid_at"), ties = { "at once": [0, ends ? 2 : 0], again: [ends && from ? 2 : 0, !ends && !from ? 2 : 0], "a third time": [0, 0] };
      let head: Awaited<ReturnType<typeof kb.head>> | undefined;
      for (const [time, moved] of Object.entries(ties)) {
        head = await kb.head();
        const done = await next();
        assert.ok(left, what);
        assert.deepEqual([done.updated, done.closed, done.conflicts.map((c) => c.row)], [...moved, [row]], what + ", " + time);
        assert.deepEqual(await stands(), left, what + ", " + time);
      }
      // Then all is said, and a repeat writes nothing at all, not even a record of the carrier.
      assert.deepEqual(await kb.head(), head, what);
      assert.equal(await kb.get(loader, key, { spaces: [A.space], at: "2120-01-01T00:00:00.000Z" }), null, what);
      assert.deepEqual(await kb.verifyIntegrity(), []);
    }
  });

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " does not replace a row that a person ended while its new successor was carried", async (t) => {
    const key = A.decision("D010"), heir = A.decision("D011"), row = identityText(id("project-a", "brain_decisions", "D010"));
    // The person comes before the row is told that it was replaced, or after that and before its successor is made. By then the row ends the day its successor
    // begins, so only an earlier end changes it. A later one ends nothing, and the row is replaced as the source says.
    for (const named of [false, true]) for (const [after, from, ends] of [[false, "2100-01-01T00:00:00.000Z", true], [false, undefined, true], [true, "2026-03-15T00:00:00.000Z", true], [true, "2100-01-01T00:00:00.000Z", false], [true, undefined, false]] as const) {
      const kb = await open(t, make), s = watched("project-a"), submit = kb.submit.bind(kb), what = [named ? "named" : "full", after ? "after" : "before", from ?? "now"].join(", "), told = ends ? [row] : [], tied = ends ? undefined : heir;
      await carry(kb, loader, s.read());
      const since = s.at(), stands = async () => Object.fromEntries(Object.entries(await kept(kb)).filter(([k]) => !k.startsWith("host.")));
      let left: Awaited<ReturnType<typeof stands>> | undefined;
      const end = async () => { await submit(person, { reason: "ends then", ops: [{ op: "retire", space: A.space, key, base: after ? 2 : 1, ...(from ? { from } : {}) }] }); left = await stands(); };
      kb.submit = (async (who, sub) => {
        const now = !left && sub.reason === "carry what the source says now";
        if (now && !after) await end();
        const r = await submit(who, sub);
        if (now && after) await end();
        return r;
      }) as typeof kb.submit;
      change(s.path, "INSERT INTO brain_decisions (id, decision, rationale, created_at) VALUES ('D011', 'Better', 'Because', '2026-03-21 00:00:00'); UPDATE brain_decisions SET superseded_by='D011' WHERE id='D010'");
      const names = s.named(since), next = () => named ? carryNamed(kb, loader, s.from, names) : carry(kb, loader, s.read());
      const done = await next(), then = await stands();
      assert.ok(left, what);
      assert.deepEqual([done.made, done.updated, done.conflicts.map((c) => c.row)], [1, after ? 1 : 0, told], what);
      // The successor stands by itself, and everything else is as the person left it. The library ties the two only if the person ended nothing.
      const { [heir]: made, ...others } = then;
      assert.deepEqual([made?.live.length, made?.heir, others], [1, undefined, { ...left, [key]: { ...left[key], heir: tied } }], what);
      assert.equal((await kb.get(loader, key, { spaces: [A.space], at: "2120-01-01T00:00:00.000Z" }))?.key, tied, what);
      const again = await next();
      assert.deepEqual([again.made, again.updated, again.closed, again.conflicts.map((c) => c.row)], [0, 0, 0, told], what);
      assert.deepEqual(await stands(), then, what);
      const head = await kb.head();
      assert.deepEqual([(await next()).receipts, await kb.head()], [[], head], what);
      const proof = await prove(kb, loader, s.read());
      assert.deepEqual([proof.ok, proof.missing, proof.changed.map((c) => c.row)], [!ends, [], told], what);
      assert.deepEqual(await kb.verifyIntegrity(), []);
    }
  });

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " refuses a new tie to a row that a person ended while it was carried", async (t) => {
    const tie = id("project-a", "brain_page_edges", "observation:O-2", "pattern:P-1", "supports");
    for (const named of [false, true]) {
      const kb = await open(t, make), s = watched("project-a"), submit = kb.submit.bind(kb), what = named ? "named" : "full";
      await carry(kb, loader, s.read());
      const since = s.at();
      let ended = false;
      // The first record is written after everything was read and before the first tie is made.
      kb.submit = (async (who, sub) => {
        if (!ended) { ended = true; await submit(person, { reason: "ends now", ops: [{ op: "retire", space: A.space, key: A.pattern("P-1"), base: 1 }] }); }
        return submit(who, sub);
      }) as typeof kb.submit;
      change(s.path, "INSERT INTO brain_page_edges VALUES ('observation:O-2', 'pattern:P-1', 'supports', 0.5, '2026-01-07 00:00:00', 1)");
      const names = s.named(since), next = () => named ? carryNamed(kb, loader, s.from, names) : carry(kb, loader, s.read());
      await assert.rejects(next(), { code: "BROKEN_REFERENCE" }, what);
      // The next carry reads the end first, and keeps the tie with the host.
      const done = await next();
      assert.equal(done.made, 0, what);
      assert.match(found(done, tie), /end that is not in force/, what);
      assert.deepEqual(await kb.verifyIntegrity(), []);
    }
  });

  test("in a process that stays open, what a named carry reads on either side does not grow with the store", async (t) => {
    const cost = async (extra: number) => {
      const count = counting(sqlite(join(tmp(), "kb.db"))), kb = await Akb.open<HostKinds>(count.driver, { schema: HOST_SCHEMA }), s = watched("project-a", extra);
      t.after(() => kb.close());
      // Both sizes have as many parts of the ledger.
      const limits = { share: 100 };
      await carry(kb, loader, s.read(), limits);
      const since = s.at();
      change(s.path, "UPDATE brain_sticky_notes SET content='Water them weekly'; INSERT INTO brain_page_edges VALUES ('observation:O-2', 'pattern:P-1', 'supports', 0.5, '2026-01-07 00:00:00', 1)");
      // A new process loads the whole store at its second question. That is not counted here, and the benchmark says what it costs.
      await kb.warm();
      const names = s.named(since), out: number[] = [];
      for (let i = 0; i < 2; i++) {
        const start = count.rows(), done = await carryNamed(kb, loader, s.from, names, limits);
        assert.deepEqual([done.whole, done.read.unindexed, done.made, done.updated], [undefined, [], i ? 0 : 1, i ? 0 : 1]);
        out.push(done.read.rows, count.rows() - start);
      }
      return out;
    };
    const [small, large] = [await cost(200), await cost(1000)] as [number[], number[]];
    assert.deepEqual([large[0], large[2]], [small[0], small[2]]);
    for (const i of [1, 3]) assert.ok(large[i]! > 0 && large[i]! <= small[i]! * 1.1, "rows of the AKB: " + small + " and then " + large);
  });

  test("a successor that only the library still has is not forgotten by a carry of named rows", async (t) => {
    const kb = await open(t), s = watched("project-a");
    await carry(kb, loader, s.read());
    const secret = (await kb.get(loader, SECRET, { spaces: [A.space], kind: "memory_secret" }))!.data.text, tie = tieKey(id("project-a", "brain_page_edges", "decision:D001", "observation:O-1", "derived_from"), secret), level = async () => (await kb.get(loader, tie, { spaces: [A.space], kind: "memory_edge" }))!.data.level;
    let since = s.at();
    const next = async (sql: string) => { change(s.path, sql); const done = await carryNamed(kb, loader, s.from, s.named(since)); since = s.at(); return done; };
    // The library goes on from D001 to D002 and D003. The source still has both, so neither is gone.
    const moved = await next("UPDATE brain_decisions SET superseded_by='D010' WHERE id='D001'");
    assert.match(moved.whole!, /another successor/);
    assert.deepEqual([moved.gone, await level()], [[], "personal"]);
    // Nothing in the source leads from D003 to that tie any more.
    assert.match((await next("UPDATE brain_decisions SET invalid_at='2026-04-01 00:00:00' WHERE id='D003'")).whole!, /another state/);
    assert.equal(await level(), "restricted");
  });

  test("a carry of named rows keeps what a person did meanwhile in a change that the carrier may not see", async (t) => {
    const key = A.pattern("P-1"), until = "2100-01-01T00:00:00.000Z", at = { spaces: [A.space] }, carrier: Actor = { ...loader, spaces: ["main", A.space] }, other = spaceOf("project-b");
    const replace = (base: number, valid: { from?: string }): Op<HostKinds> => ({ op: "supersede", space: A.space, key: "pattern.next", kind: "memory_pattern", title: "Mine", audience: "personal", valid, data: { text: "Mine", standing: "accepted", origin: "none" }, replaces: [{ space: A.space, key, base }] });
    const edits: { over: boolean; edit: (base: number) => Op<HostKinds> }[] = [
      { over: false, edit: (base) => ({ op: "retire", space: A.space, key, base, from: until }) },
      { over: false, edit: (base) => replace(base, { from: until }) },
      // What is over already keeps its dates, and the carry has another row in hand.
      { over: true, edit: (base) => replace(base, {}) },
    ];
    for (const { over, edit } of edits) {
      const kb = await open(t), a = watched("project-a"), submit = kb.submit.bind(kb), rev = async () => (await kb.history(person, key, { space: A.space }))[0]!.rev;
      if (over) change(a.path, "UPDATE brain_patterns SET invalid_at='2026-02-01 00:00:00'");
      await carry(kb, loader, store("project-b").read());
      await carry(kb, carrier, a.read());
      let since = a.at(), theirs = "";
      kb.submit = (async (who, sub) => {
        const r = await submit(who, sub);
        // One change of a person, in this project and in one that this carrier may not enter.
        if (sub.reason === "carry what the source says now") theirs = (await submit(person, { reason: "both", ops: [edit(await rev()), { op: "update", space: other, key: keyOf(id("project-b", "brain_sticky_notes", "SN-001"), "memory_note"), base: 1, set: { title: "Mine" } }] })).id;
        return r;
      }) as typeof kb.submit;
      const next = async (sql: string) => { change(a.path, sql); const done = await carryNamed(kb, carrier, a.from, a.named(since)); since = a.at(); return done; };
      assert.equal((await next(over ? "UPDATE brain_sticky_notes SET content='Water them'" : "UPDATE brain_patterns SET context='Slow network'")).whole, undefined);
      kb.submit = submit;
      assert.ok(theirs && !(await kb.published(carrier, { limit: 200 })).some((x) => x.id === theirs));
      const was = await rev(), done = await next("UPDATE brain_patterns SET context='No network'");
      assert.match(done.whole!, /another state/);
      assert.equal(await rev(), was);
      if (over) { assert.equal((await kb.get(carrier, key, at))!.key, "pattern.next"); continue; }
      assert.equal(done.conflicts.length, 1);
      assert.equal((await kb.get(carrier, key, at))!.valid.to, until);
    }
  });

  test("a correction of what is long over, in a change that the carrier may not see, outlives every later carry", async (t) => {
    const key = A.observation("O-9"), carrier: Actor = { ...loader, spaces: ["main", A.space] };
    // After the ledger was written and before the carry is over, or between two carries.
    for (const during of [true, false]) {
      const kb = await open(t), a = watched("project-a"), submit = kb.submit.bind(kb);
      await carry(kb, loader, store("project-b").read());
      await carry(kb, carrier, a.read());
      const correct = () => submit(person, { reason: "both", ops: [{ op: "update", space: A.space, key, base: 1, correct: true, set: { title: "Mine" } }, { op: "update", space: spaceOf("project-b"), key: keyOf(id("project-b", "brain_sticky_notes", "SN-001"), "memory_note"), base: 1, set: { title: "Mine" } }] });
      let since = a.at(), records = 0;
      kb.submit = (async (who, sub) => { const r = await submit(who, sub); if (sub.reason === "a record of the carrier" && ++records === 2 && during) await correct(); return r; }) as typeof kb.submit;
      change(a.path, "INSERT INTO brain_observations (id, title, narrative, created_at, invalid_at) VALUES ('O-9', 'Long over', 'It was so once', '2026-01-08 00:00:00', '2026-01-09 00:00:00')");
      assert.equal((await carryNamed(kb, carrier, a.from, a.named(since))).whole, undefined);
      // The receipt, the ledger, and where it ended only if nobody else did anything.
      assert.equal(records, during ? 2 : 3);
      kb.submit = submit;
      if (!during) await correct();
      since = a.at();
      change(a.path, "UPDATE brain_observations SET title='Said anew' WHERE id='O-9'");
      const full = await Akb.restore<HostKinds>(sqlite(join(tmp(), "copy.db")), await kb.dump(), { schema: HOST_SCHEMA });
      t.after(() => full.close());
      const some = await carryNamed(kb, carrier, a.from, a.named(since)), all = await carry(full, carrier, a.read());
      assert.ok(some.whole);
      assert.deepEqual([some.conflicts, some.conflicts.length], [all.conflicts, 1]);
      assert.deepEqual(await kept(kb), await kept(full));
      assert.equal((await kb.history(person, key, { space: A.space }))[0]!.title, "Mine");
    }
  });

  test("a source that another connection writes to before or while it is read is carried whole, as it is then", async (t) => {
    const kb = await open(t), a = watched("project-a"), writer = new DatabaseSync(a.path), sn = keyOf(id("project-a", "brain_sticky_notes", "SN-001"), "memory_note");
    t.after(() => writer.close());
    // Only so can one connection commit while another reads.
    assert.equal(writer.prepare("PRAGMA journal_mode=WAL").get()!.journal_mode, "wal");
    const water = (how: string) => writer.exec("UPDATE brain_sticky_notes SET content='Water them " + how + "'"), says = async () => String((await kb.get(loader, sn, { spaces: [A.space], kind: "memory_note" }))!.data.text);
    await carry(kb, loader, a.read());
    let since = a.at(), asked = 0;
    water("once");
    const names = a.named(since), mark = (db: DatabaseSync) => { const m = a.from.mark(db); if (!asked++) { water("twice"); assert.equal(a.from.mark(db), m); } return m; };
    assert.match((await carryNamed(kb, loader, { ...a.from, mark }, names)).whole!, /moved while it was read/);
    assert.match(await says(), /twice/);
    since = a.at();
    water("again");
    const late = a.named(since);
    water("at last");
    assert.match((await carryNamed(kb, loader, a.from, late)).whole!, /moved after its changes were listed/);
    assert.match(await says(), /at last/);
    since = a.at();
    water("as before");
    assert.equal((await carryNamed(kb, loader, a.from, a.named(since))).whole, undefined);
  });

  test("a carry of named rows takes the whole scope when it is not sure, and never for what happens in another", async (t) => {
    const kb = await open(t), a = watched("project-a"), b = watched("project-b"), sn = keyOf(id("project-a", "brain_sticky_notes", "SN-001"), "memory_note");
    let since = "0", n = 0;
    const next = async (opts?: Parameters<typeof carryNamed>[4], alter = (names: Named) => names) => { const names = alter(a.named(since)), done = await carryNamed(kb, loader, a.from, names, opts); since = a.at(); return done.whole; };
    const water = () => change(a.path, "UPDATE brain_sticky_notes SET content='Water them " + ++n + "'");
    assert.match((await next())!, /nothing here tells/);
    water();
    assert.equal(await next(), undefined);
    // Carries, edits and new entries in another scope are nothing to this one.
    await carry(kb, loader, b.read());
    await kb.submit(person, { reason: "said better here", ops: [{ op: "update", space: spaceOf("project-b"), key: keyOf(id("project-b", "brain_sticky_notes", "SN-001"), "memory_note"), base: 1, set: { title: "Mine" } }] });
    water();
    assert.equal(await next(), undefined);
    await carry(kb, loader, b.read());
    const head = await kb.head();
    for (const s of [a, b, a, b]) assert.deepEqual((await carry(kb, loader, s.read())).receipts, []);
    assert.equal(await kb.head(), head);
    // The source moved after it was asked, a list begins too late, and a row is not of this scope.
    const listed = a.named(since);
    water();
    assert.match((await carryNamed(kb, loader, a.from, listed)).whole!, /source moved/);
    since = a.at();
    water();
    assert.match((await next({}, (x) => ({ ...x, since: "7" })))!, /another state/);
    water();
    assert.match((await next({}, (x) => ({ ...x, rows: x.rows.map((r) => ({ ...r, scope: "project-b" })) })))!, /another scope/);
    // A carry that was stopped is finished by a full one.
    water();
    await assert.rejects(carryNamed(kb, loader, a.from, a.named(since), { stop: () => { throw new Error("stopped"); } }), /stopped/);
    assert.equal(await next(), undefined);
    const submit = kb.submit.bind(kb);
    let records = 0;
    kb.submit = (async (who, sub) => { if (sub.reason === "a record of the carrier" && ++records > 1) throw new Error("stopped"); return submit(who, sub); }) as typeof kb.submit;
    water();
    await assert.rejects(carryNamed(kb, loader, a.from, a.named(since)), /stopped/);
    kb.submit = submit;
    // Which of the true reasons is found first does not matter. It was a full one, and all of it stands.
    assert.ok(await next());
    whole(await prove(kb, loader, a.read()));
    // The ledger goes back.
    water();
    assert.equal(await next(), undefined);
    const ledger = (await kb.list(loader, { spaces: [A.space], prefix: "host.ledger" }))[0]!.key;
    await kb.undo(person, (await kb.history(loader, ledger, { space: A.space }))[0]!.changeset, "away with it");
    assert.match((await next())!, /./);
    water();
    assert.equal(await next(), undefined);
    assert.match((await carryNamed(kb, { ...loader, kind: "agent" }, a.from, a.named(since))).whole!, /an agent/);
    // A row that a named one touches was changed as well, and the host did not say so.
    change(a.path, "UPDATE brain_learnings SET insight='Not told' WHERE id='L-1'; UPDATE brain_page_edges SET reinforcement_count=3 WHERE from_id='decision:D003'");
    assert.match((await next({}, (x) => ({ ...x, rows: x.rows.filter((r) => r.table !== "brain_learnings") })))!, /was not named/);
    assert.match(String((await kb.get(loader, A.learning("L-1"), { spaces: [A.space], kind: "memory_learning" }))!.data.text), /Not told/);
    // A record of a stranger counts under whatever name, and as long as it stands.
    const theirs = await kb.submit(person, { reason: "a record", ops: [{ op: "create", space: A.space, kind: "memory_record", key: "note.ledger", title: "Mine", audience: "restricted", data: { text: "{}" } }] });
    water();
    const told = await carryNamed(kb, loader, a.from, a.named(since));
    since = a.at();
    assert.match(told.whole!, /was changed since/);
    assert.ok(told.findings.some((f) => f.row === "note.ledger"));
    await kb.undo(person, theirs.id, "not here");
    water();
    assert.match((await next())!, /another state/);
    water();
    assert.equal(await next(), undefined);
    // A person ends a row while it is carried. Its version stays the same, and the next carry must not take the end away.
    const at = { spaces: [A.space] }, until = "2100-01-01T00:00:00.000Z";
    kb.submit = (async (who, sub) => {
      const r = await submit(who, sub);
      if (sub.reason === "carry what the source says now") await submit(person, { reason: "ends then", ops: [{ op: "retire", space: A.space, key: A.pattern("P-1"), base: (await kb.get(loader, A.pattern("P-1"), at))!.rev, from: until }] });
      return r;
    }) as typeof kb.submit;
    change(a.path, "UPDATE brain_patterns SET context='Slow network'");
    assert.equal(await next(), undefined);
    kb.submit = submit;
    change(a.path, "UPDATE brain_patterns SET context='No network'");
    assert.match((await next())!, /another state/);
    assert.equal((await kb.get(loader, A.pattern("P-1"), at))!.valid.to, until);
    // Someone changes a row here, which then stays theirs.
    const [{ rev }] = await kb.history(loader, sn, { space: A.space }) as [{ rev: number }];
    await kb.submit(person, { reason: "said better here", ops: [{ op: "update", space: A.space, key: sn, base: rev, set: { title: "Mine" } }] });
    water();
    const mine = await kb.get(loader, sn, { spaces: [A.space], raw: true }), done = await carryNamed(kb, loader, a.from, a.named(since));
    // A full one, which names the row as a conflict and leaves it just as that person did.
    assert.ok(done.whole);
    assert.ok(done.conflicts.some((c) => c.row === identityText(id("project-a", "brain_sticky_notes", "SN-001"))));
    assert.equal(mine!.title, "Mine");
    assert.deepEqual(await kb.get(loader, sn, { spaces: [A.space], raw: true }), mine);
    assert.equal(done.read.rows >= a.read().rows.length, true);
  });
}
