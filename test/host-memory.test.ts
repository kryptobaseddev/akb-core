import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { copyFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test } from "node:test";
import { Akb, sqlite, type Actor, type Op } from "../src/index.ts";
import { DRIVERS, tmp } from "./drivers.ts";
import { MOST } from "../src/limits.ts";
import { sha256 } from "../src/util.ts";
import { BATCH, HOST_SCHEMA, SECRET, carry, close, graph, identityText, instant, keyOf, plain, prove, reach, readStore, spaceOf, takeBack, tieKey, ties, writeBack, type End, type Finding, type HostKinds, type Name, type Plan, type Row } from "./fixtures/host-memory.ts";

const loader: Actor = { id: "host", kind: "system", audience: "restricted", spaces: ["main", "project:*", "shared:*"] };
const person: Actor = { id: "operator", kind: "human", audience: "restricted", roles: ["owner"], spaces: ["main", "project:*", "shared:*"] };
const reader = (...scopes: string[]): Actor => ({ id: "worker", kind: "agent", audience: "personal", spaces: scopes.map(spaceOf) });

/** What a graph id such as "observation:O-1" names. Anything else lies outside. */
const TABLES: Record<string, string> = { observation: "brain_observations", decision: "brain_decisions", learning: "brain_learnings", pattern: "brain_patterns" };
/** Tasks and code are the host's to show. Anything else that is not here may be something private that is gone. */
const node = (c: string | null | undefined): End => { const text = plain(c), [type, ...id] = text.split(":"); return TABLES[type!] ? { table: TABLES[type!]!, id: "t" + id.join(":") } : { outside: text, level: type === "task" || type === "symbol" ? "personal" : "restricted" }; };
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
  docs_attachments: { as: "entry", kind: "memory_document", key: ["id"], says: ["slug", "summary", "keywords"], from: "created_at", utc: UTC, successor: "superseded_by", level: "internal" },
  brain_page_nodes: { as: "entry", kind: "memory_node", key: ["id"], says: ["label"], from: "created_at", utc: UTC, level: "personal", about: (r) => node(r.id) },
  brain_page_edges: { as: "edge", key: ["from_id", "to_id", "edge_type"], from: (r) => node(r.from_id), to: (r) => node(r.to_id), edge: (r) => plain(r.edge_type), at: "created_at", utc: UTC, level: "personal", live: (r) => Number(plain(r.weight)) > 0 },
  brain_memory_links: { as: "edge", key: ["memory_type", "memory_id", "task_id", "link_type"], from: (r) => node("t" + plain(r.memory_type) + ":" + plain(r.memory_id)), to: (r) => task(r.task_id), edge: (r) => plain(r.link_type), at: "created_at", utc: UTC, level: "personal" },
  docs_attachment_refs: { as: "edge", key: ["attachment_id", "owner_type", "owner_id"], from: (r) => ({ table: "docs_attachments", id: r.attachment_id! }), to: (r) => task(r.owner_id), edge: () => "attached", at: "attached_at", utc: UTC, level: "internal" },
  brain_retrieval_log: { as: "held", key: ["id"], why: "what was looked up is telemetry, which ranks but does not say anything" },
};
const MINE = /^(brain|docs)_/;

function source(path: string, scope: string, extra = 0) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE brain_decisions (id TEXT PRIMARY KEY, decision TEXT NOT NULL, rationale TEXT NOT NULL, confirmation_state TEXT NOT NULL DEFAULT 'proposed', alternatives_json TEXT, created_at TEXT, invalid_at TEXT, superseded_by TEXT, supersedes TEXT, peer_id TEXT DEFAULT 'global', peer_scope TEXT DEFAULT 'project', validator_run_at INTEGER, content_hash TEXT, uid TEXT, birth_fp TEXT);
    CREATE TABLE brain_patterns (id TEXT PRIMARY KEY, pattern TEXT NOT NULL, context TEXT NOT NULL, frequency INTEGER, success_rate REAL, anti_pattern TEXT, mitigation TEXT, examples_json TEXT, extracted_at TEXT, invalid_at TEXT, peer_id TEXT DEFAULT 'global', peer_scope TEXT DEFAULT 'project');
    CREATE TABLE brain_learnings (id TEXT PRIMARY KEY, insight TEXT NOT NULL, application TEXT, confidence REAL, created_at TEXT, invalid_at TEXT, peer_id TEXT DEFAULT 'global', peer_scope TEXT DEFAULT 'project');
    CREATE TABLE brain_observations (id TEXT PRIMARY KEY, title TEXT NOT NULL, subtitle TEXT, narrative TEXT, facts_json TEXT, source_ids TEXT, times_derived INTEGER, quality_score REAL, created_at TEXT, invalid_at TEXT, superseded_by TEXT, peer_id TEXT DEFAULT 'global', peer_scope TEXT DEFAULT 'project', raw BLOB);
    CREATE TABLE brain_sticky_notes (id TEXT PRIMARY KEY, content TEXT NOT NULL, created_at TEXT);
    CREATE TABLE brain_attention (id TEXT PRIMARY KEY, content TEXT NOT NULL, tags BLOB, created_at INTEGER, expires_at INTEGER);
    CREATE TABLE docs_attachments (id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, slug TEXT, summary TEXT, keywords TEXT, doc_version INTEGER, created_at TEXT, supersedes TEXT, superseded_by TEXT);
    CREATE TABLE docs_attachment_refs (attachment_id TEXT, owner_type TEXT, owner_id TEXT, attached_at TEXT, attached_by TEXT, PRIMARY KEY (attachment_id, owner_type, owner_id));
    CREATE TABLE brain_page_nodes (id TEXT PRIMARY KEY, label TEXT, created_at TEXT);
    CREATE TABLE brain_page_edges (from_id TEXT, to_id TEXT, edge_type TEXT, weight REAL, created_at TEXT, reinforcement_count INTEGER, PRIMARY KEY (from_id, to_id, edge_type));
    CREATE TABLE brain_memory_links (memory_type TEXT, memory_id TEXT, task_id TEXT, link_type TEXT, created_at TEXT, PRIMARY KEY (memory_type, memory_id, task_id, link_type));
    CREATE TABLE brain_retrieval_log (id INTEGER PRIMARY KEY AUTOINCREMENT, query TEXT, entry_ids TEXT);`);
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
  add("docs_attachments", { id: "doc-a", sha256: "0".repeat(64), slug: "guide", summary: "First text", doc_version: 1, created_at: "2026-01-01 00:00:00", superseded_by: "doc-b" });
  add("docs_attachments", { id: "doc-b", sha256: "1".repeat(64), slug: "guide", summary: "Second text", doc_version: 2, created_at: "2026-01-02 00:00:00", supersedes: "doc-a" });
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
/** Everything is proven but what stays with the host, and that is never called equal. */
const whole = (p: Awaited<ReturnType<typeof prove>>) => { assert.ok(p.ok); assert.deepEqual([p.missing, p.changed, p.extra], [[], [], []]); for (const [t, x] of Object.entries(p.tables)) { assert.equal(x.equal, x.held === 0, t); assert.equal(x.proven + x.held, x.source, t); } const proven = Object.values(p.tables).reduce((n, x) => n + x.proven, 0); assert.ok(proven > 0); assert.equal(p.readings, 3 * proven); };
/** What stays behind of every store made here: two in a circle, one that leads nowhere, one replaced by something older; ties to what is private, over or gone, twice; and the log. */
const HELD: Record<string, number> = { brain_decisions: 4, brain_page_edges: 4, brain_retrieval_log: 1 }, STAYS = 9;
const open = async (make = DRIVERS.sqlite!) => Akb.open<HostKinds>(await make(), { schema: HOST_SCHEMA });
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
/** Everything one reader is told by any call that lists, counts or explains. */
async function told(kb: Akb<HostKinds>, who: Actor, space = A.space) {
  const list = await kb.list(who, { spaces: [space], limit: 10_000 }), out: unknown[] = [list, await kb.published(who, { limit: 200 }), await kb.changes(who, { since: 0, limit: 10_000 }), await kb.search(who, "Tie", { spaces: [space], limit: 1000 })];
  for (const f of list) out.push(await kb.get(who, f.key, { spaces: [space] }), await kb.history(who, f.key, { space }), await kb.trace(who, f.key, { spaces: [space] }));
  return JSON.stringify(out);
}

if (process.argv[2] === "--carry") {
  const kb = await Akb.open<HostKinds>(sqlite(process.argv[3]!), { schema: HOST_SCHEMA });
  await carry(kb, loader, readStore(process.argv[4]!, "project-a", PLAN, MINE), (batch) => { if (batch === 2) { process.send!("halfway"); process.kill(process.pid, "SIGKILL"); } });
} else {
  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " carries every row of three stores exactly, with colliding ids, and says what stays behind", async (t) => {
    const kb = await Akb.open<HostKinds>(await make(), { schema: HOST_SCHEMA }), scopes = ["global", "project-a", "project-b"], stores = scopes.map((s) => store(s));
    t.after(() => kb.close());
    for (const s of stores) {
      const snap = s.read(), done = await carry(kb, loader, snap);
      assert.ok(done.receipts.length > 0 && done.receipts.every((r) => !r.pending));
      const count: Record<string, number> = {};
      for (const h of done.held) { count[h.row.identity.table] = (count[h.row.identity.table] ?? 0) + 1; assert.ok(h.why); assert.match(found(done, h.row.identity), /stays with the host/); }
      assert.deepEqual(count, HELD);
      assert.equal(done.made, snap.rows.length - STAYS);
      const what = (row: string) => done.findings.filter((f) => f.row === identityText(id(snap.scope, "brain_decisions", row))).map((f) => f.what);
      for (const d of ["D005", "D006"]) assert.match(what(d).join(), /circle/);
      assert.match(what("D007").join(), /does not exist/);
      assert.match(what("D008").join(), /no newer/);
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
    const kb = await Akb.open<HostKinds>(await make(), { schema: HOST_SCHEMA }), s = store("project-a"), me = reader("project-a");
    t.after(() => kb.close());
    await carry(kb, loader, s.read());
    const decision = (d: string) => keyOf(id("project-a", "brain_decisions", d), "memory_decision");
    for (const old of ["D001", "D002", "D004"]) assert.equal((await kb.get(me, decision(old)))?.key, decision("D003"), old);
    assert.match(String((await kb.get(me, decision("D001"), { at: "2026-03-01T12:00:00Z", kind: "memory_decision" }))!.data.text), /Choice D001/);
    assert.equal((await kb.get(me, decision("D009"), { kind: "memory_decision" }))!.data.standing, "proposed");
    assert.equal((await kb.get(me, decision("D010"), { kind: "memory_decision" }))!.data.standing, "unverified");
    // Where it cannot be told what replaced a row, nobody finds it here.
    for (const d of ["D005", "D006", "D007", "D008"]) for (const who of [me, loader]) assert.equal(await kb.get(who, decision(d), { spaces: [spaceOf("project-a")] }), null, d);
    assert.equal((await kb.get(me, decision("D001"), { at: "2026-03-01T12:00:00Z", kind: "memory_decision" }))!.data.standing, "superseded");
    assert.equal((await kb.get(me, decision("D003"), { kind: "memory_decision" }))!.data.standing, "accepted");
    const gone = keyOf(id("project-a", "brain_observations", "O-7"), "memory_observation");
    assert.equal(await kb.get(me, gone), null);
    assert.equal((await kb.get(me, gone, { at: "2026-01-20", kind: "memory_observation" }))!.data.standing, "invalidated");
    const secret = keyOf(id("project-a", "brain_observations", "O-6"), "memory_observation");
    assert.equal(await kb.get(me, secret), null);
    assert.deepEqual(await kb.history(me, secret, { space: spaceOf("project-a") }), []);
    assert.deepEqual((await kb.search(me, "secret walnut")).filter((f) => f.key === secret), []);
    assert.ok(await kb.get(loader, secret, { spaces: [spaceOf("project-a")] }));
    // Nothing carried may end by itself.
    for (const kind of ["memory_decision", "memory_pattern", "memory_learning", "memory_observation", "memory_document"]) assert.equal(kb.schema.kind(kind).expiresDays, null);
  });

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " follows ties both ways through circles, and tells nobody of an end they may not know", async (t) => {
    const kb = await Akb.open<HostKinds>(await make(), { schema: HOST_SCHEMA }), s = store("project-a"), me = reader("project-a");
    t.after(() => kb.close());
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
    // A collaborator reads decisions and documents, and nothing the owner's agents noted for themselves.
    const guest: Actor = { ...me, id: "guest", audience: "internal" };
    assert.ok(await kb.get(guest, d.key));
    for (const x of [o, l, p]) assert.equal(await kb.get(guest, x.key), null);
    assert.deepEqual(ties(await graph(kb, loader, guest, "project-a"), o, "from"), []);
    assert.deepEqual((await kb.search(guest, "relay port")).map((f) => f.key), []);
    // A label copies the title of a private row, so it is as private.
    assert.equal(await kb.get(me, keyOf(id("project-a", "brain_page_nodes", "observation:O-6"), "memory_node")), null);
    assert.ok(await kb.get(me, keyOf(id("project-a", "brain_page_nodes", "task:T1"), "memory_node")));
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
    const kb = await Akb.open<HostKinds>(await make(), { schema: HOST_SCHEMA }), s = store("project-a"), path = join(tmp(), "back.db");
    t.after(() => kb.close());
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

  test("a table nobody planned for stops everything, and damage to a carried row is found", async (t) => {
    const s = store("project-a"), db = new DatabaseSync(s.path);
    const kb = await Akb.open<HostKinds>(await DRIVERS.sqlite!(), { schema: HOST_SCHEMA });
    t.after(() => kb.close());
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
    whole(await prove(kb, loader, read()));
    // So many rows that the ledger is in parts, and every one of them comes back.
    assert.ok((await kb.list(loader, { spaces: [A.space], prefix: "host.ledger", limit: 1000 })).length > 1);
    assert.deepEqual(await writeBack(kb, loader, "project-a", blank(s).db), { written: rows, left: [] });
    const head = await kb.head(), last = await carry(kb, loader, read());
    assert.deepEqual([last.receipts, last.same], [[], rows]);
    assert.equal(await kb.head(), head);
    assert.deepEqual(await kb.verifyIntegrity(), []);
  });

  test("taking the import back keeps later work, names it, and leaves the source as it was", async (t) => {
    const s = store("project-a"), kb = await Akb.open<HostKinds>(await DRIVERS.sqlite!(), { schema: HOST_SCHEMA }), space = spaceOf("project-a"), me = reader("project-a");
    t.after(() => kb.close());
    const before = s.read().digest, done = await carry(kb, loader, s.read());
    const edited = keyOf(id("project-a", "brain_learnings", "L-1"), "memory_learning");
    const now = await kb.get(loader, edited, { spaces: [space], raw: true, kind: "memory_learning" });
    await kb.submit(person, { reason: "a correction since", ops: [{ op: "update", space, key: edited, base: 1, set: { data: { text: "Corrected since the import" } } }] });
    await kb.submit(person, { reason: "new since", ops: [{ op: "create", space, kind: "memory_note", key: "note.after", title: "Written after", data: { text: "Written after the import", standing: "accepted", origin: "none" } }] });
    const { undone, skipped } = await takeBack(kb, person, loader, "project-a"), all = done.receipts.flatMap((r) => r.ids);
    assert.equal(skipped.length, 1);
    assert.match(skipped[0]!.why, /changed again afterwards/);
    assert.equal(undone.length, all.length - 1);
    assert.equal((await kb.get(me, edited, { kind: "memory_learning" }))!.data.text, "Corrected since the import");
    assert.equal(now!.data.origin, (await kb.get(loader, edited, { spaces: [space], raw: true, kind: "memory_learning" }))!.data.origin);
    assert.ok(await kb.get(me, "note.after"));
    assert.deepEqual((await kb.list(me)).map((e) => e.key).sort(), [edited, "note.after"].sort());
    assert.equal(s.read().digest, before);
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
    const kb = await open(make), s = store("project-a"), me = reader("project-a"), note = keyOf(id("project-a", "brain_sticky_notes", "SN-001"), "memory_note");
    t.after(() => kb.close());
    const first = await carry(kb, loader, s.read());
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
    // The second carry stands on the first, so both come back only newest first.
    const { skipped } = await takeBack(kb, person, loader, "project-a");
    assert.equal(skipped.length, 1);
    assert.ok(first.receipts.length && done.receipts.length);
    assert.deepEqual((await kb.list(loader, { spaces: [A.space], limit: 1000 })).filter((f) => f.kind !== "memory_record").map((f) => f.key).sort(), [SECRET, note].sort());
  });

  test("what was undone here is missed by the proof and carried again, all of it or a part", async (t) => {
    const kb = await open(), s = store("project-a"), me = reader("project-a"), rows = s.read().rows.length - STAYS;
    t.after(() => kb.close());
    await carry(kb, loader, s.read());
    await takeBack(kb, person, loader, "project-a");
    const empty = await prove(kb, loader, s.read());
    assert.equal(empty.missing.length, rows);
    assert.ok(Object.values(empty.tables).every((x) => !x.proven && !x.equal));
    const again = await carry(kb, loader, s.read());
    assert.deepEqual([again.again.length, again.made, again.same], [rows, 0, 0]);
    whole(await prove(kb, loader, s.read()));
    const old = (await kb.get(me, A.decision("D001"), { kind: "memory_decision" }))!;
    assert.deepEqual([old.data.standing, old.data.replaced_by], ["superseded", [A.decision("D002")]]);
    // One row only.
    const one = (await kb.history(loader, A.learning("L-1"), { space: A.space }))[0]!;
    await kb.undo(person, one.changeset, "not this one");
    assert.deepEqual((await prove(kb, loader, s.read())).missing, [identityText(id("project-a", "brain_learnings", "L-1"))]);
    assert.deepEqual((await carry(kb, loader, s.read())).again, [identityText(id("project-a", "brain_learnings", "L-1"))]);
    whole(await prove(kb, loader, s.read()));
    assert.deepEqual(await kb.verifyIntegrity(), []);
  });

  test("a row that the library says was replaced is not edited. The carrier says so, and goes on once a person undid the replacement", async (t) => {
    const kb = await open(), s = store("project-a"), me = reader("project-a"), at = { at: "2026-03-02T12:00:00Z" }, d4 = id("project-a", "brain_decisions", "D004"), rests = async () => ties(await graph(kb, loader, me, "project-a"), { key: A.observation("O-1") }, "to").filter((x) => x.edge === "derived_from").length;
    t.after(() => kb.close());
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
    await carry(kb, loader, s.read());
    whole(await prove(kb, loader, s.read()));
    assert.equal(await kb.get(me, A.decision("D004"), at), null);
    assert.deepEqual(await kb.history(me, A.decision("D004"), { space: A.space }), []);
    assert.equal((await kb.history(loader, A.decision("D004"), { space: A.space }))[0]!.data.standing, "superseded");
  });

  test("the proof fails for each thing that was altered here, and names it", async (t) => {
    const kb = await open(), s = store("project-a"), g = async () => graph(kb, loader, loader, "project-a");
    t.after(() => kb.close());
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
      const kb = await open(), s = store("project-a");
      try {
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
      } finally { await kb.close(); }
    }
    // One that was carried while it was small is put away, for it no longer says what the source does.
    const kb = await open(), s = store("project-a"), l1 = identityText(id("project-a", "brain_learnings", "L-1"));
    t.after(() => kb.close());
    await carry(kb, loader, s.read());
    change(s.path, "UPDATE brain_learnings SET insight=" + long(600_000) + " WHERE id='L-1'");
    assert.ok((await prove(kb, loader, s.read())).changed.some((c) => c.row === l1));
    await carry(kb, loader, s.read());
    const p = await prove(kb, loader, s.read());
    whole(p);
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
    const kb = await open(), s = store("project-a"), { db, rows } = blank(s.path), most = s.read().rows.length - STAYS;
    t.after(() => { db.close(); return kb.close(); });
    await carry(kb, loader, s.read());
    db.exec("CREATE UNIQUE INDEX narrow ON brain_observations (peer_scope)");
    await assert.rejects(writeBack(kb, loader, "project-a", db), /UNIQUE constraint/);
    assert.deepEqual([rows(), db.isTransaction], [0, false]);
    // This one is only refused at the end, when every row is in.
    db.exec("DROP INDEX narrow; DROP TABLE brain_sticky_notes; PRAGMA foreign_keys=ON; CREATE TABLE elsewhere (id TEXT PRIMARY KEY); CREATE TABLE brain_sticky_notes (id TEXT PRIMARY KEY, content TEXT NOT NULL REFERENCES elsewhere (id) DEFERRABLE INITIALLY DEFERRED, created_at TEXT)");
    await assert.rejects(writeBack(kb, loader, "project-a", db), /FOREIGN KEY constraint/);
    assert.deepEqual([rows(), db.isTransaction], [0, false]);
    db.exec("INSERT INTO elsewhere VALUES ('Water the plants')");
    assert.deepEqual(await writeBack(kb, loader, "project-a", db), { written: most, left: [] });
    assert.equal(rows(), most);
  });

  test("a row that was altered, damaged or taken away here since the last carry stops the way back, and is named", async (t) => {
    const kb = await open(), s = store("project-a"), { db, rows } = blank(s.path), space = A.space, sn = id("project-a", "brain_sticky_notes", "SN-001"), key = keyOf(sn, "memory_note"), most = s.read().rows.length - STAYS;
    t.after(() => { db.close(); return kb.close(); });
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

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " believes no receipt that the carrier did not sign, and none about another space", async (t) => {
    const kb = await open(make), a = store("project-a"), b = store("project-b"), space = A.space;
    t.after(() => kb.close());
    const first = await carry(kb, loader, a.read()), other = await carry(kb, loader, b.read()), target = other.receipts[0]!.ids[0]!, mine = first.receipts.flatMap((r) => r.ids);
    const forge = (who: Actor, key: string, text: string) => kb.submit(who, { reason: "a receipt", ops: [{ op: "create", space, kind: "memory_record", key, title: "Record of the carrier", audience: "restricted", data: { text } }] });
    const body = JSON.stringify({ done: true, ids: ["w" + target], seed: "x" }), real = (await kb.list(loader, { spaces: [space], kind: "memory_record", limit: 100 })).map((f) => f.key), receipt = real.find((k) => k.startsWith("host.receipt."))!;
    const signed = (await kb.get(loader, receipt, { spaces: [space], kind: "memory_record" }))!.data.text;
    // By someone else, by the carrier's own author without the signature, with a signature from another record, and in no shape at all.
    await forge(person, "host.receipt.person", JSON.stringify({ body, sign: "0".repeat(64) }));
    await forge(loader, "host.receipt.author", JSON.stringify({ body, sign: "0".repeat(64) }));
    await forge(loader, "host.receipt.copied", signed);
    await forge(loader, "host.receipt.broken", "{");
    // A change by the same author that bears the sources of a real one.
    const sources = (await kb.dump()).tables.akb_changeset!.find((c) => c.id === mine[0])!.evidence;
    await kb.submit(loader, { reason: "by other means", evidence: JSON.parse(String(sources)), ops: [{ op: "create", space, kind: "memory_note", key: "note.loose", title: "Loose", audience: "personal", data: { text: "Loose", standing: "accepted", origin: "none" } }] });
    const forged = ["host.receipt.author", "host.receipt.broken", "host.receipt.copied", "host.receipt.person"], p = await prove(kb, loader, a.read());
    assert.deepEqual([p.ok, p.refused.map((x) => x.row).sort(), p.missing, p.changed], [false, forged, [], []]);
    const again = await carry(kb, loader, a.read());
    assert.deepEqual([again.receipts, forged.every((k) => again.findings.some((f) => f.row === k))], [[], true]);
    // A real one that someone changed stops everything that needs it, until that is undone.
    const base = (await kb.get(loader, receipt, { spaces: [space] }))!.rev, r = await kb.submit(person, { reason: "altered", ops: [{ op: "update", space, key: receipt, base, set: { data: { text: JSON.stringify({ body, sign: "0".repeat(64) }) } } }] });
    await assert.rejects(carry(kb, loader, a.read()), { code: "CONFLICT" });
    await assert.rejects(writeBack(kb, loader, "project-a", blank(a.path).db), { code: "CONFLICT" });
    await kb.undo(person, r.id, "as it was");
    // Someone who is not the carrier has nothing here to take back.
    assert.deepEqual((await kb.list(loader, { spaces: [space], kind: "memory_note" })).length > 0, true);
    await assert.rejects(takeBack(kb, person, person, "project-a"), { code: "CONFLICT" });
    const back = await takeBack(kb, person, loader, "project-a");
    assert.deepEqual([[...back.undone].sort(), back.skipped, back.refused.map((x) => x.row).sort()], [[...mine].sort(), [], forged]);
    assert.ok(await kb.get(loader, "note.loose", { spaces: [space] }));
    whole(await prove(kb, loader, b.read()));
    assert.deepEqual(await kb.verifyIntegrity(), []);
  });

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " knows its own changes by their ids, whatever run someone else names", async (t) => {
    const kb = await open(make), s = store("project-a");
    t.after(() => kb.close());
    const first = await carry(kb, loader, s.read()), run = first.receipts[0]!.run, at = { spaces: [A.space] };
    const note = id("project-a", "brain_sticky_notes", "SN-001"), rows = [[A.learning("L-1"), "carry-manual", person], [A.pattern("P-1"), "close-manual", person], [keyOf(note, "memory_note"), run, person], [A.observation("O-2"), run, loader]] as const;
    // The last is the carrier's own author at work by other means, under the very same run.
    for (const [key, name, who] of rows) assert.equal((await kb.submit(who, { reason: "said here", run: name, ops: [{ op: "update", space: A.space, key, base: 1, set: { data: { text: "Said here" } } }] })).status, "published");
    await kb.submit(person, { reason: "new here", run, ops: [{ op: "create", space: A.space, kind: "memory_note", key: "note.after", title: "After", audience: "personal", data: { text: "Said here", standing: "accepted", origin: "none" } }] });
    change(s.path, "UPDATE brain_learnings SET insight='From the source'; UPDATE brain_patterns SET pattern='From the source'; UPDATE brain_sticky_notes SET content='From the source'; UPDATE brain_observations SET title='From the source' WHERE id IN ('O-2', 'O-4')");
    const done = await carry(kb, loader, s.read()), stand = async () => { for (const key of [...rows.map((r) => r[0]), "note.after"]) assert.equal((await kb.get(loader, key, at))!.data.text, "Said here", key); };
    assert.deepEqual([done.conflicts.length, done.updated], [rows.length, 1]);
    await stand();
    // Their bytes here are older than the source as well, so they are named and not written back.
    assert.equal((await writeBack(kb, loader, "project-a", blank(s.path).db)).left.length, rows.length);
    const { undone, skipped } = await takeBack(kb, person, loader, "project-a"), ids = [...first.receipts, ...done.receipts].flatMap((r) => r.ids);
    assert.deepEqual([skipped.length, undone.length], [rows.length, ids.length - rows.length]);
    assert.ok(undone.every((x) => ids.includes(x)));
    await stand();
    assert.deepEqual((await kb.list(loader, { ...at, limit: 1000 })).filter((f) => f.kind !== "memory_record").map((f) => f.key).sort(), [...rows.map((r) => r[0]), "note.after", SECRET].sort());
    assert.deepEqual(await kb.verifyIntegrity(), []);
  });

  test("a carry that was stopped before its receipt is still told from the work of others, and can be taken back", async (t) => {
    const kb = await open(), s = store("project-a"), stop = (n: number) => (step: number) => { if (step === n) throw new Error("stopped"); }, text = async (key: string) => (await kb.get(loader, key, { spaces: [A.space] }))!.data.text;
    t.after(() => kb.close());
    await carry(kb, loader, s.read());
    change(s.path, "UPDATE brain_learnings SET insight='Once'; UPDATE brain_patterns SET pattern='Once'; UPDATE brain_sticky_notes SET content='Once'");
    await assert.rejects(carry(kb, loader, s.read(), stop(2)), /stopped/);
    const keys = [A.learning("L-1"), A.pattern("P-1"), keyOf(id("project-a", "brain_sticky_notes", "SN-001"), "memory_note")], said = await Promise.all(keys.map(text)), sent = keys.filter((_, i) => String(said[i]).startsWith("Once"));
    assert.equal(sent.length, 2);
    // Someone changes one of the two that got through, under the run it came with. The other moves on in the source.
    const run = (await kb.dump()).tables.akb_changeset!.filter((c) => c.author_id === loader.id && c.reason === "carry what the source says now").at(-1)!.run, base = (await kb.get(loader, sent[0]!, { spaces: [A.space] }))!.rev;
    await kb.submit(person, { reason: "said here", run: String(run), ops: [{ op: "update", space: A.space, key: sent[0]!, base, set: { data: { text: "Said here" } } }] });
    change(s.path, "UPDATE brain_learnings SET insight='Twice'; UPDATE brain_patterns SET pattern='Twice'; UPDATE brain_sticky_notes SET content='Twice'");
    await assert.rejects(carry(kb, loader, s.read(), stop(0)), /stopped/);
    const done = await carry(kb, loader, s.read());
    assert.deepEqual([done.updated, done.conflicts.length], [2, 1]);
    assert.equal(await text(sent[0]!), "Said here");
    for (const key of keys) if (key !== sent[0]) assert.match(String(await text(key)), /^Twice/);
    const head = await kb.head();
    assert.deepEqual([(await carry(kb, loader, s.read())).receipts, await kb.head()], [[], head]);
    // Stopped once more, and taken back with no receipt but the unfinished one.
    change(s.path, "UPDATE brain_observations SET title='Once' WHERE id IN ('O-1', 'O-2')");
    await assert.rejects(carry(kb, loader, s.read(), stop(1)), /stopped/);
    const { skipped } = await takeBack(kb, person, loader, "project-a");
    // What stands beneath the edit of someone else: the row as it first came, and its change.
    assert.equal(skipped.length, 2);
    assert.deepEqual((await kb.list(loader, { spaces: [A.space], limit: 1000 })).filter((f) => f.kind !== "memory_record").map((f) => f.key).sort(), [sent[0]!, SECRET].sort());
  });

  test("two rows that share what they are named by are held with what names them, in whatever order they stand", async (t) => {
    const sum = "1".repeat(64), attachments = PLAN.docs_attachments!, refs = PLAN.docs_attachment_refs!, doc = (d: string) => id("project-a", "docs_attachments", d);
    assert.ok(attachments.as === "entry" && refs.as === "edge");
    const plan: Plan = { ...PLAN, docs_attachments: { ...attachments, successorBy: "sha256" }, docs_attachment_refs: { ...refs, from: (r) => ({ table: "docs_attachments", id: r.attachment_id!, by: "sha256" }) } };
    for (const twin of ["doc-0", "doc-c"]) {
      const kb = await open(), path = store("project-a").path, read = () => readStore(path, "project-a", plan, MINE);
      t.after(() => kb.close());
      change(path, "UPDATE docs_attachments SET superseded_by='" + sum + "' WHERE id='doc-a'; UPDATE docs_attachment_refs SET attachment_id='" + sum + "'");
      whole(await prove(kb, loader, (await carry(kb, loader, read()), read())));
      assert.ok(await kb.get(loader, keyOf(doc("doc-b"), "memory_document"), { spaces: [A.space] }));
      const fresh = await open();
      t.after(() => fresh.close());
      change(path, "INSERT INTO docs_attachments (id, sha256, slug, created_at) VALUES ('" + twin + "', '" + sum + "', 'twin', '2026-01-03 00:00:00')");
      const done = await carry(fresh, loader, read());
      assert.deepEqual(done.held.filter((h) => h.row.identity.table.startsWith("docs_")).map((h) => identityText(h.row.identity)).sort(), [doc("doc-a"), doc("doc-b"), doc(twin), id("project-a", "docs_attachment_refs", sum, "task", "T1")].map(identityText).sort());
      for (const d of ["doc-b", twin]) assert.match(found(done, doc(d)), /shares its sha256/);
      assert.match(found(done, doc("doc-a")), /more than one answers/);
      for (const d of ["doc-a", "doc-b", twin]) assert.equal(await fresh.get(loader, keyOf(doc(d), "memory_document"), { spaces: [A.space] }), null);
      whole(await prove(fresh, loader, read()));
    }
  });

  test("a decision with an end that is no date is not told as accepted", async (t) => {
    const kb = await open(), late = await open(), s = store("project-a"), me = reader("project-a"), key = A.decision("D003"), standing = async (store: typeof kb) => (await store.get(me, key, { kind: "memory_decision" }))!.data.standing;
    t.after(async () => { await kb.close(); await late.close(); });
    await carry(kb, loader, s.read());
    assert.equal(await standing(kb), "accepted");
    for (const end of ["whenever", "", "2026-02-30 00:00:00"]) {
      change(s.path, "UPDATE brain_decisions SET invalid_at='" + end + "' WHERE id='D003'");
      for (const store of [kb, late]) {
        assert.match(found(await carry(store, loader, s.read()), id("project-a", "brain_decisions", "D003")), /end date that is no date/);
        assert.equal(await standing(store), "unverified", end);
        whole(await prove(store, loader, s.read()));
      }
    }
    assert.ok((await late.history(loader, key, { space: A.space })).every((v) => v.data.standing === "unverified"));
  });

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " closes an entry with every tie and copy, and no name tells what it was", async (t) => {
    const kb = await open(make), s = store("project-a"), me = reader("project-a"), key = A.observation("O-1");
    t.after(() => kb.close());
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
    const other = await open(make);
    try { await carry(other, loader, s.read()); const all = new Set(held.map((f) => f.key)); for (const f of await other.list(loader, { spaces: [A.space], kind: "memory_edge", limit: 1000 })) assert.ok(!all.has(f.key)); } finally { await other.close(); }
  });

  test("a replaced row never reads as accepted, whoever may read what replaced it", async (t) => {
    const kb = await open(), s = store("project-a"), me = reader("project-a");
    t.after(() => kb.close());
    // One gives way to something more private, one is itself more private than what came after it.
    change(s.path, "UPDATE brain_decisions SET confirmation_state='accepted'; UPDATE brain_decisions SET superseded_by='D010' WHERE id='D009'; UPDATE brain_decisions SET peer_id='peer-seven' WHERE id IN ('D010','D001')");
    const done = await carry(kb, loader, s.read()), why = (d: string) => found(done, id("project-a", "brain_decisions", d));
    for (const [d, says] of [["D001", /is more private than its successor/], ["D005", /circle/], ["D006", /circle/], ["D007", /does not exist/], ["D008", /no newer/], ["D009", /replaced by something more private/]] as const) assert.match(why(d), says);
    whole(await prove(kb, loader, s.read()));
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
    const late = await open();
    t.after(() => late.close());
    for (const store of [kb, late]) {
      await carry(store, loader, s.read());
      for (const d of ["D002", "D003", "D004"]) assert.equal(await store.get(me, A.decision(d)), null, d);
      whole(await prove(store, loader, s.read()));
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
        const kb = await open();
        try {
          const done = await carry(kb, loader, snap), l1 = await kb.get(loader, A.learning("L-1"), { spaces: [A.space] });
          whole(await prove(kb, loader, snap));
          assert.equal(done.held.some((h) => h.row.identity.table === "brain_learnings" && /without a zone in created_at/.test(h.why)), held);
          assert.equal(l1?.valid.from, held ? undefined : "2026-01-01T00:00:00.000Z");
          said.add(held + " " + JSON.stringify(done.findings));
        } finally { await kb.close(); }
      }
    }
    // Two zones that differ, one answer for each plan.
    assert.deepEqual([local.size, said.size], [2, 2]);
  });

  test("dates of rows and ties count, what is wrong with one is said, and an end is found by the column the plan names", async (t) => {
    const kb = await open(), path = store("project-a").path, sum = "1".repeat(64), doc = (d: string) => keyOf(id("project-a", "docs_attachments", d), "memory_document");
    t.after(() => kb.close());
    change(path, `UPDATE brain_patterns SET invalid_at='whenever'; UPDATE brain_page_edges SET created_at='someday' WHERE edge_type='co_retrieved';
      UPDATE docs_attachments SET superseded_by='${sum}' WHERE id='doc-a'; UPDATE docs_attachment_refs SET attachment_id='${sum}';`);
    const attachments = PLAN.docs_attachments!, refs = PLAN.docs_attachment_refs!;
    assert.ok(attachments.as === "entry" && refs.as === "edge");
    const snap = readStore(path, "project-a", { ...PLAN, docs_attachments: { ...attachments, successorBy: "sha256" }, docs_attachment_refs: { ...refs, from: (r) => ({ table: "docs_attachments", id: r.attachment_id!, by: "sha256" }) } }, MINE);
    const done = await carry(kb, loader, snap), edge = (...key: string[]) => id("project-a", "brain_page_edges", ...key);
    assert.match(found(done, id("project-a", "brain_observations", "O-3")), /no readable start date/);
    assert.match(found(done, id("project-a", "brain_patterns", "P-1")), /end date that is no date/);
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

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " lets a scoped agent write where the policy says, and tells it nothing of what is hidden", async (t) => {
    const kb = await open(make), me = reader("project-a"), evidence = [{ type: "document" as const, ref: "notes" }];
    t.after(() => kb.close());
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
    assert.deepEqual(await kb.verifyIntegrity(), []);
  });

  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " leaves a reader nothing of a space that was taken from them", async (t) => {
    const kb = await open(make), both = reader("project-a", "project-b"), one = { ...both, spaces: [spaceOf("project-b")] }, key = A.observation("O-1");
    t.after(() => kb.close());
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
    t.after(() => db.close());
    for (const ask of [() => writeBack(kb, lost, "project-a", db), () => carry(kb, lost, s.read()), () => prove(kb, lost, s.read()), () => takeBack(kb, apart, loader, "project-a"), () => close(kb, apart, loader, "project-a", key), () => graph(kb, lost, both, "project-a")]) await assert.rejects(ask, { code: "DENIED" });
    assert.deepEqual([rows(), db.isTransaction, await kb.head()], [0, false, head]);
    assert.ok((await writeBack(kb, loader, "project-a", db)).written > 0);
    assert.ok(!JSON.stringify([await kb.changes(one, { since: 0, limit: 10_000 }), await kb.published(one, { limit: 200 })]).includes(A.space));
  });
}
