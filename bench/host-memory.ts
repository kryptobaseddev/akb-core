// Times a host's memory carried into an AKB and back, on made-up rows. Usage: node --no-warnings bench/host-memory.ts [rows, 1000 or more for steady numbers]
import { performance } from "node:perf_hooks";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Akb, sqlite, type Actor } from "../src/index.ts";
import { HOST_SCHEMA, carry, plain, prove, readStore, takeBack, writeBack, type HostKinds, type Plan } from "../test/fixtures/host-memory.ts";
const N = Math.max(20, Math.trunc(Number(process.argv[2] ?? 1000)) || 1000), dir = mkdtempSync(join(tmpdir(), "akbh-")), from = join(dir, "source.db"), to = join(dir, "kb.db"), back = join(dir, "back.db");
const spaces = ["main", "project:*", "shared:*"], loader: Actor = { id: "host", kind: "system", audience: "restricted", spaces }, person: Actor = { id: "operator", kind: "human", audience: "restricted", roles: ["owner"], spaces };
const utc = ["made", "ended"];
const PLAN: Plan = {
  demo_choices: { as: "entry", kind: "memory_decision", key: ["id"], says: ["body"], from: "made", to: "ended", successor: "next", standing: (r) => plain(r.state), level: "internal", utc },
  demo_notes: { as: "entry", kind: "memory_observation", key: ["id"], says: ["title", "body"], from: "made", to: "ended", level: "personal", closed: (r) => plain(r.owner) !== "all", utc },
  demo_ties: { as: "edge", key: ["a", "b", "type"], from: (r) => ({ table: "demo_notes", id: r.a! }), to: (r) => ({ table: "demo_choices", id: r.b! }), edge: (r) => plain(r.type), at: "made", level: "personal", utc },
  demo_log: { as: "held", key: ["id"], why: "what was looked up says nothing itself" },
};
const W = "parcel courier refund invoice sample freezer label order carton pallet warranty voucher address licence audit supplier payroll roster safety recall batch solvent column vial".split(" ");
let s = 42; const r = (n: number) => (s = (s * 48271) % 2147483647) % n, words = (n: number) => Array.from({ length: n }, () => W[r(W.length)]).join(" ");
const day = (i: number) => new Date(Date.UTC(2024, 0, 1) + i * 60_000).toISOString().slice(0, 19).replace("T", " ");

// Four notes, three ties and two choices in every ten rows, and one line of a log. One choice in five was replaced, and one of those by nothing that is there.
const db = new DatabaseSync(from), n = { notes: Math.floor(N * .4), ties: Math.floor(N * .3), choices: Math.floor(N * .2) }, tables = "CREATE TABLE demo_choices (id TEXT PRIMARY KEY, body TEXT, state TEXT, made TEXT, ended TEXT, next TEXT); CREATE TABLE demo_notes (id TEXT PRIMARY KEY, title TEXT, body TEXT, owner TEXT, made TEXT, ended TEXT, score REAL); CREATE TABLE demo_ties (a TEXT, b TEXT, type TEXT, made TEXT, PRIMARY KEY (a, b, type)); CREATE TABLE demo_log (id INTEGER PRIMARY KEY, query TEXT);";
db.exec(tables + "BEGIN");
const choice = db.prepare("INSERT INTO demo_choices VALUES (?,?,?,?,?,?)"), note = db.prepare("INSERT INTO demo_notes VALUES (?,?,?,?,?,?,?)"), tie = db.prepare("INSERT INTO demo_ties VALUES (?,?,?,?)"), line = db.prepare("INSERT INTO demo_log VALUES (?,?)");
for (let i = 0; i < n.choices; i++) choice.run("c" + i, words(60), i % 3 ? "accepted" : "proposed", day(i), null, i % 25 === 0 ? "gone" : i % 5 === 0 && i + 1 < n.choices ? "c" + (i + 1) : null);
for (let i = 0; i < n.notes; i++) note.run("n" + i, words(6), i === 7 ? "a".repeat(600_000) : words(80), i % 20 === 3 ? "one" : "all", day(i), i % 10 === 9 ? day(i + 5) : null, i / 7);
for (let i = 0; i < n.ties; i++) tie.run("n" + i, "c" + i % n.choices, "about", day(i));
for (let i = 0, rest = N - n.notes - n.ties - n.choices; i < rest; i++) line.run(i, words(3));
db.exec("COMMIT");

const ms: Record<string, number> = {}, time = async <T,>(name: string, f: () => T | Promise<T>): Promise<T> => { const t = performance.now(), out = await f(); ms[name] = Math.round((performance.now() - t) * 10) / 10; return out; };
const read = () => readStore(from, "demo", PLAN, /^demo_/), size = (path: string) => [path, path + "-wal"].reduce((n, f) => n + (existsSync(f) ? statSync(f).size : 0), 0) / 1e6;
const sound = (what: string, p: Awaited<ReturnType<typeof prove>>) => { if (!p.ok) throw new Error(what + ": the proof failed: " + JSON.stringify([p.missing.slice(0, 3), p.changed.slice(0, 3), p.extra.slice(0, 3), p.refused.slice(0, 3), p.unplanned])); return p; };
const kb = await Akb.open<HostKinds>(sqlite(to), { schema: HOST_SCHEMA });
try {
  const snap = await time("read_ms", read), first = await time("first_carry_ms", () => carry(kb, loader, snap));
  const proof = sound("first carry", await time("prove_ms", () => prove(kb, loader, snap)));
  const same = await time("unchanged_repeat_ms", () => carry(kb, loader, snap));
  if (same.receipts.length) throw new Error("a repeat wrote something");
  // One note in a hundred says something else.
  db.exec("UPDATE demo_notes SET body=body||' again', score=score+1 WHERE rowid%100=1 AND length(body)<500000");
  const next = read(), changed = await time("changed_rows_carry_ms", () => carry(kb, loader, next));
  if (!changed.updated) throw new Error("no changed row was carried");
  const last = sound("changed carry", await prove(kb, loader, next)), carried = Object.values(last.tables).reduce((n, t) => n + t.proven, 0), ids = [...first.receipts, ...changed.receipts].flatMap((r) => r.ids);
  const out = new DatabaseSync(back);
  out.exec(tables);
  const written = await time("write_back_ms", () => writeBack(kb, loader, "demo", out));
  const there = Object.keys(last.tables).reduce((n, t) => n + Number(out.prepare("SELECT count(*) AS n FROM " + t).get()?.n ?? 0), 0);
  out.close();
  if (written.left.length || written.written !== carried || there !== carried) throw new Error("carried " + carried + " rows, wrote back " + written.written + ", found " + there + ", left out " + written.left.length);
  const undone = await time("undo_ms", () => takeBack(kb, person, loader, "demo"));
  if (undone.skipped.length || undone.refused.length || undone.undone.length !== ids.length) throw new Error("made " + ids.length + " changes and undid " + undone.undone.length);
  const rest = await prove(kb, loader, next);
  if (rest.missing.length !== carried) throw new Error("undone, and " + (carried - rest.missing.length) + " rows still stand");
  const why = new Map<string, number>();
  for (const h of first.held) { const k = h.row.identity.table + ": " + h.why; why.set(k, (why.get(k) ?? 0) + 1); }
  console.table(Object.entries(proof.tables).map(([table, t]) => ({ table, source: t.source, carried: t.proven, held: t.held })));
  console.table([...why].map(([reason, rows]) => ({ reason, rows })));
  console.table({ rows: N, ...ms, rows_changed: changed.updated, rows_written_back: written.written, rows_left_out: written.left.length, changes_undone: undone.undone.length, source_mb: size(from), akb_mb: size(to), back_mb: size(back), peak_memory_mb: Math.round(process.resourceUsage().maxRSS / 1024) });
} finally { await kb.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
