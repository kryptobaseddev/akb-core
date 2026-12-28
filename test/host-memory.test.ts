import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { copyFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test } from "node:test";
import { Akb, sqlite, type Actor } from "../src/index.ts";
import { DRIVERS, tmp } from "./drivers.ts";
import { BATCH, HOST_SCHEMA, carry, graph, identityText, keyOf, plain, prepare, prove, reach, readStore, spaceOf, takeBack, ties, writeBack, type End, type HostKinds, type Name, type Plan, type Row } from "./fixtures/host-memory.ts";

const loader: Actor = { id: "host", kind: "system", audience: "restricted", spaces: ["main", "project:*", "shared:*"] };
const person: Actor = { id: "operator", kind: "human", audience: "restricted", roles: ["owner"], spaces: ["main", "project:*", "shared:*"] };
const reader = (...scopes: string[]): Actor => ({ id: "worker", kind: "agent", audience: "personal", spaces: scopes.map(spaceOf) });

/** What a graph id such as "observation:O-1" names. Anything else lies outside. */
const TABLES: Record<string, string> = { observation: "brain_observations", decision: "brain_decisions", learning: "brain_learnings", pattern: "brain_patterns" };
/** Tasks and code are the host's to show. Anything else that is not here may be something private that is gone. */
const node = (c: string | null | undefined): End => { const text = plain(c), [type, ...id] = text.split(":"); return TABLES[type!] ? { table: TABLES[type!]!, id: "t" + id.join(":") } : { outside: text, level: type === "task" || type === "symbol" ? "personal" : "restricted" }; };
const closed = (r: Row) => plain(r.peer_id) !== "global" || !["project", "global"].includes(plain(r.peer_scope));
const task = (c: string | null | undefined): End => ({ outside: "task:" + plain(c), level: "internal" });
const PLAN: Plan = {
  brain_decisions: { as: "entry", kind: "memory_decision", key: ["id"], says: ["decision", "rationale"], from: "created_at", to: "invalid_at", successor: "superseded_by", standing: (r) => plain(r.confirmation_state), level: "internal", closed },
  brain_patterns: { as: "entry", kind: "memory_pattern", key: ["id"], says: ["pattern", "context", "anti_pattern", "mitigation"], from: "extracted_at", to: "invalid_at", level: "personal", closed },
  brain_learnings: { as: "entry", kind: "memory_learning", key: ["id"], says: ["insight", "application"], from: "created_at", to: "invalid_at", level: "personal", closed },
  brain_observations: { as: "entry", kind: "memory_observation", key: ["id"], says: ["title", "subtitle", "narrative"], from: "created_at", to: "invalid_at", successor: "superseded_by", level: "personal", closed },
  brain_sticky_notes: { as: "entry", kind: "memory_note", key: ["id"], says: ["content"], from: "created_at", level: "personal" },
  brain_attention: { as: "entry", kind: "memory_note", key: ["id"], says: ["content"], from: "created_at", to: "expires_at", level: "personal" },
  docs_attachments: { as: "entry", kind: "memory_document", key: ["id"], says: ["slug", "summary", "keywords"], from: "created_at", successor: "superseded_by", level: "internal" },
  brain_page_nodes: { as: "entry", kind: "memory_node", key: ["id"], says: ["label"], from: "created_at", level: "personal", about: (r) => node(r.id) },
  brain_page_edges: { as: "edge", key: ["from_id", "to_id", "edge_type"], from: (r) => node(r.from_id), to: (r) => node(r.to_id), edge: (r) => plain(r.edge_type), at: "created_at", level: "personal", live: (r) => Number(plain(r.weight)) > 0 },
  brain_memory_links: { as: "edge", key: ["memory_type", "memory_id", "task_id", "link_type"], from: (r) => node("t" + plain(r.memory_type) + ":" + plain(r.memory_id)), to: (r) => task(r.task_id), edge: (r) => plain(r.link_type), at: "created_at", level: "personal" },
  docs_attachment_refs: { as: "edge", key: ["attachment_id", "owner_type", "owner_id"], from: (r) => ({ table: "docs_attachments", id: r.attachment_id! }), to: (r) => task(r.owner_id), edge: () => "attached", at: "attached_at", level: "internal" },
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
const whole = (p: Awaited<ReturnType<typeof prove>>) => { assert.deepEqual([p.missing, p.changed, p.extra], [[], [], []]); for (const [t, x] of Object.entries(p.tables)) assert.ok(x.equal, t); };

if (process.argv[2] === "--carry") {
  const kb = await Akb.open<HostKinds>(sqlite(process.argv[3]!), { schema: HOST_SCHEMA });
  await carry(kb, loader, readStore(process.argv[4]!, "project-a", PLAN, MINE), (batch) => { if (batch === 2) { process.send!("halfway"); process.kill(process.pid, "SIGKILL"); } });
} else {
  for (const [driver, make] of Object.entries(DRIVERS)) test(driver + " carries every row of three stores exactly, with colliding ids, and says what stays behind", async (t) => {
    const kb = await Akb.open<HostKinds>(await make(), { schema: HOST_SCHEMA }), scopes = ["global", "project-a", "project-b"], stores = scopes.map((s) => store(s));
    t.after(() => kb.close());
    for (const s of stores) {
      const snap = s.read(), done = await carry(kb, loader, snap);
      assert.ok(done.receipts.every((r) => !r.pending && !r.repeated));
      assert.deepEqual(done.held.map((h) => h.identity.table), ["brain_retrieval_log"]);
      const what = (row: string) => done.findings.filter((f) => f.row === identityText(id(snap.scope, "brain_decisions", row))).map((f) => f.what);
      for (const d of ["D005", "D006"]) assert.match(what(d).join(), /circle/);
      assert.match(what("D007").join(), /does not exist/);
      assert.match(what("D008").join(), /no newer/);
      const proof = await prove(kb, loader, s.read());
      whole(proof);
      assert.deepEqual(proof.tables.brain_retrieval_log, { ...proof.tables.brain_retrieval_log!, source: 1, carried: 0, held: 1 });
      assert.equal(proof.tables.brain_observations!.carried, 9);
    }
    assert.deepEqual(await kb.verifyIntegrity(), []);
    // The same id says what its own store says, and only to who may look there.
    for (const s of scopes) {
      const key = keyOf(id(s, "brain_observations", "O-1"), "memory_observation"), e = await kb.get(reader(s), key, { kind: "memory_observation" });
      assert.match(String(e!.data.text), new RegExp("relay of " + s));
      assert.equal(e!.data.origin, undefined);
      for (const other of scopes) if (other !== s) assert.equal(await kb.get(reader(other), key), null);
    }
    const found = await kb.search(reader("project-a", "global"), "relay port listens");
    assert.deepEqual([...new Set(found.map((f) => f.space))].sort(), [spaceOf("project-a"), spaceOf("global")].sort());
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
    assert.equal((await kb.get(me, decision("D005"), { kind: "memory_decision" }))!.data.standing, "accepted");
    const gone = keyOf(id("project-a", "brain_observations", "O-7"), "memory_observation");
    assert.equal(await kb.get(me, gone), null);
    assert.ok(await kb.get(me, gone, { at: "2026-01-20" }));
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
    await carry(kb, loader, s.read());
    await carry(kb, loader, store("project-b").read());
    const row = (table: string, kind: string, key: string) => ({ id: id("project-a", table, key), key: keyOf(id("project-a", table, key), kind) });
    const o = row("brain_observations", "memory_observation", "O-1"), d = row("brain_decisions", "memory_decision", "D003"), l = row("brain_learnings", "memory_learning", "L-1"), p = row("brain_patterns", "memory_pattern", "P-1"), secret = row("brain_observations", "memory_observation", "O-6");
    const says = (n: Name) => "key" in n ? n.key : n.outside, show = (list: ReturnType<typeof ties>) => list.map((x) => [x.edge, says(x.other)]).sort();
    // Whoever sees everything gets every live tie of the source, and the ended one on request.
    const db = new DatabaseSync(s.path, { readOnly: true });
    const live = db.prepare("SELECT edge_type AS e FROM brain_page_edges WHERE from_id='observation:O-1' AND weight>0 ORDER BY 1").all().map((r) => r.e);
    db.close();
    assert.deepEqual((ties(await graph(kb, loader, "project-a"), o, "from")).map((x) => x.edge), live);
    assert.deepEqual((ties(await graph(kb, loader, "project-a"), o, "from", { ended: true })).filter((x) => !x.live).map((x) => x.other), [{ key: p.key }]);
    // An end that is over cannot be named as a link, so only whoever sees everything is told of it.
    const over = identityText(id("project-a", "brain_observations", "O-7"));
    assert.deepEqual((await kb.history(loader, keyOf(id("project-a", "brain_observations", "O-7"), "memory_observation"), { space: spaceOf("project-a") })).length > 0, true);
    assert.deepEqual(ties(await graph(kb, loader, "project-a"), o, "from").filter((x) => x.edge === "was_near").map((x) => x.other), [{ outside: over }]);
    assert.deepEqual(ties(await graph(kb, loader, "project-a"), { outside: over }, "from").map((x) => x.other), [{ key: d.key }]);
    // An agent of the owner is told of all but the private end and the one that is gone.
    const mine = [["applies_to", "task:T1"], ["contradicts", d.key], ["supports", d.key], ["supports", "symbol:gone"]].sort();
    assert.deepEqual(show(ties(await graph(kb, me, "project-a"), o, "from")), mine);
    assert.deepEqual(show(ties(await graph(kb, me, "project-a"), d, "to")), [["contradicts", o.key], ["supports", o.key]].sort());
    assert.deepEqual(show(ties(await graph(kb, me, "project-a"), { outside: "task:T1" }, "to")).map((x) => x[0]).sort(), ["applies_to", "attached", "produced_by"]);
    assert.deepEqual(ties(await graph(kb, me, "project-a"), secret, "to"), []);
    // A tie of a replaced decision still names that decision and not its successor.
    const old = row("brain_decisions", "memory_decision", "D001");
    assert.deepEqual(show(ties(await graph(kb, me, "project-a"), old, "from")), [["derived_from", o.key]]);
    assert.deepEqual(show(ties(await graph(kb, loader, "project-a"), o, "to")), [["derived_from", old.key], ["supports", l.key]].sort());
    // A collaborator reads decisions and documents, and nothing the owner's agents noted for themselves.
    const guest: Actor = { ...me, id: "guest", audience: "internal" };
    assert.ok(await kb.get(guest, d.key));
    for (const x of [o, l, p]) assert.equal(await kb.get(guest, x.key), null);
    assert.deepEqual(ties(await graph(kb, guest, "project-a"), o, "from"), []);
    assert.deepEqual((await kb.search(guest, "relay port")).map((f) => f.key), []);
    // A label copies the title of a private row, so it is as private.
    assert.equal(await kb.get(me, keyOf(id("project-a", "brain_page_nodes", "observation:O-6"), "memory_node")), null);
    assert.ok(await kb.get(me, keyOf(id("project-a", "brain_page_nodes", "task:T1"), "memory_node")));
    const far = reach(await graph(kb, me, "project-a"), o, "from");
    assert.deepEqual(far.map((x) => [says(x.name), x.depth]).sort(), [[d.key, 1], ["task:T1", 1], ["symbol:gone", 1], [l.key, 2]].sort());
    assert.ok((reach(await graph(kb, me, "project-a"), l, "to")).some((x) => says(x.name) === o.key));
    await assert.rejects(graph(kb, reader("project-b"), "project-a"), { code: "DENIED" });
    // Closed later, it is gone from the past, from search and from every tie that named it.
    const space = spaceOf("project-a");
    await kb.submit(person, { reason: "close it", ops: [{ op: "update", space, key: o.key, base: 1, set: { audience: "restricted" } }] });
    assert.equal(await kb.get(me, o.key), null);
    assert.deepEqual(await kb.history(me, o.key, { space }), []);
    assert.deepEqual(ties(await graph(kb, me, "project-a"), d, "to"), []);
    assert.ok(!(reach(await graph(kb, me, "project-a"), l, "to")).some((x) => says(x.name) === o.key));
    for (const f of await kb.list(me, { kind: "memory_edge", limit: 1000 })) assert.ok(!JSON.stringify(await kb.get(me, f.key)).includes(o.key.split(".")[1]!));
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
    const written = await writeBack(kb, loader, "project-a", db);
    for (const { name } of tables) {
      if (PLAN[name]!.as === "held") continue;
      const columns = db.prepare("SELECT name FROM pragma_table_info(?)").all(name).map((r) => String(r.name));
      // A real is compared as a number, since its text form is rounded.
      const all = columns.map((c) => "typeof(" + c + "), CASE typeof(" + c + ") WHEN 'real' THEN " + c + " ELSE hex(" + c + ") END").join(", ");
      const n = count("SELECT count(*) AS n FROM was." + name);
      assert.ok(n > 0, name + " has nothing to compare");
      rows += n;
      assert.equal(count("SELECT count(*) AS n FROM main." + name), n, name);
      for (const [a, b] of [["was", "main"], ["main", "was"]]) assert.equal(count("SELECT count(*) AS n FROM (SELECT " + all + " FROM " + a + "." + name + " EXCEPT SELECT " + all + " FROM " + b + "." + name + ")"), 0, name);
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
    // Each of these alone must fail the proof: a cell, a new row, a lost row, a counter, and a log the host kept.
    for (const [sql, back] of [
      ["UPDATE brain_observations SET narrative=narrative||' ' WHERE id='O-1'", "UPDATE brain_observations SET narrative=rtrim(narrative) WHERE id='O-1'"],
      ["INSERT INTO brain_learnings (id, insight) VALUES ('L-2','new')", "DELETE FROM brain_learnings WHERE id='L-2'"],
      ["UPDATE brain_observations SET times_derived=times_derived-1 WHERE id='O-1'", "UPDATE brain_observations SET times_derived=times_derived+1 WHERE id='O-1'"],
    ] as const) {
      db.exec(sql);
      const p = await prove(kb, loader, s.read());
      assert.ok(p.missing.length + p.changed.length + p.extra.length > 0, sql);
      assert.ok(Object.values(p.tables).some((x) => !x.equal), sql);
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
    const again = await carry(kb, loader, read()), sizes = prepare(read()).batches.map((b) => b.records.length);
    assert.deepEqual(again.receipts.map((r) => r.repeated), sizes.map((n, i) => i < 2 ? n : 0));
    whole(await prove(kb, loader, read()));
    const head = await kb.head();
    assert.ok((await carry(kb, loader, read())).receipts.every((r, i) => r.repeated === sizes[i]));
    assert.equal(await kb.head(), head);
    assert.deepEqual(await kb.verifyIntegrity(), []);
  });

  test("taking the import back keeps later work, names it, and leaves the source as it was", async (t) => {
    const s = store("project-a"), kb = await Akb.open<HostKinds>(await DRIVERS.sqlite!(), { schema: HOST_SCHEMA }), space = spaceOf("project-a"), me = reader("project-a");
    t.after(() => kb.close());
    const before = s.read().digest, done = await carry(kb, loader, s.read());
    const edited = keyOf(id("project-a", "brain_learnings", "L-1"), "memory_learning");
    const now = await kb.get(loader, edited, { spaces: [space], raw: true });
    await kb.submit(person, { reason: "a correction since", ops: [{ op: "update", space, key: edited, base: 1, set: { data: { text: "Corrected since the import" } } }] });
    await kb.submit(person, { reason: "new since", ops: [{ op: "create", space, kind: "memory_note", key: "note.after", title: "Written after", data: { text: "Written after the import", standing: "accepted", origin: "none" } }] });
    const { undone, skipped } = await takeBack(kb, person, done.receipts), all = done.receipts.flatMap((r) => r.ids);
    assert.equal(skipped.length, 1);
    assert.match(skipped[0]!.why, /changed again afterwards/);
    assert.equal(undone.length, all.length - 1);
    assert.equal((await kb.get(me, edited, { kind: "memory_learning" }))!.data.text, "Corrected since the import");
    assert.equal(now!.data.origin, (await kb.get(loader, edited, { spaces: [space], raw: true }))!.data.origin);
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
}
