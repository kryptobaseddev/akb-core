// Times a host's memory carried into an AKB and back, and what one short process pays to use it, on made-up rows. Every step runs in a process of its own.
// Usage: node --no-warnings bench/host-memory.ts [rows, or several sizes: 1000,10000,50000] [mixed, ties or both]
// After npm run build, with Python 3 and SQLite dbstat: node --no-warnings bench/host-memory.ts 1000,30000 immutable
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Akb, sqlite, type Actor, type SearchIndex } from "../src/index.ts";
import { HOST_SCHEMA, carry, carryNamed, counting, graph, keyOf, plain, prove, readStore, spaceOf, takeBack, ties, writeBack, type HostKinds, type Plan } from "../test/fixtures/host-memory.ts";
const spaces = ["main", "project:*", "shared:*"], loader: Actor = { id: "host", kind: "system", audience: "restricted", spaces }, person: Actor = { id: "operator", kind: "human", audience: "restricted", roles: ["owner"], spaces }, SPACE = spaceOf("demo"), worker: Actor = { id: "worker", kind: "agent", audience: "personal", spaces: [SPACE] };
const utc = ["made", "ended"];
const PLAN: Plan = {
  demo_choices: { as: "entry", kind: "memory_decision", key: ["id"], says: ["body"], from: "made", to: "ended", successor: "next", standing: (r) => plain(r.state), level: "internal", utc },
  demo_notes: { as: "entry", kind: "memory_observation", key: ["id"], says: ["title", "body"], from: "made", to: "ended", level: "personal", closed: (r) => plain(r.owner) !== "all", utc },
  demo_ties: { as: "edge", key: ["a", "b", "type"], from: (r) => ({ table: "demo_notes", id: r.a! }), to: (r) => ({ table: "demo_choices", id: r.b! }), edge: (r) => plain(r.type), at: "made", level: "personal", utc,
    names: ({ table, id: [id = null] }) => table === "demo_notes" ? [{ a: id }] : table === "demo_choices" ? [{ b: id }] : [] },
  demo_log: { as: "held", key: ["id"], why: "what was looked up says nothing itself" },
};
const W = "parcel courier refund invoice sample freezer label order carton pallet warranty voucher address licence audit supplier payroll roster safety recall batch solvent column vial".split(" ");
let s = 42; const r = (n: number) => (s = (s * 48271) % 2147483647) % n, words = (n: number) => Array.from({ length: n }, () => W[r(W.length)]).join(" ");
const day = (i: number) => new Date(Date.UTC(2024, 0, 1) + i * 60_000).toISOString().slice(0, 19).replace("T", " ");

const tables = "CREATE TABLE demo_choices (id TEXT PRIMARY KEY, body TEXT, state TEXT, made TEXT, ended TEXT, next TEXT); CREATE TABLE demo_notes (id TEXT PRIMARY KEY, title TEXT, body TEXT, owner TEXT, made TEXT, ended TEXT, score REAL); CREATE TABLE demo_ties (a TEXT, b TEXT, type TEXT, made TEXT, PRIMARY KEY (a, b, type)); CREATE TABLE demo_log (id INTEGER PRIMARY KEY, query TEXT);";
/** One choice in five was replaced, and one of those by nothing that is there. One note in ten is over, and one in twenty is private. */
function fill(path: string, N: number, share: { notes: number; ties: number; choices: number }) {
  const db = new DatabaseSync(path), n = { notes: Math.floor(N * share.notes), ties: Math.floor(N * share.ties), choices: Math.floor(N * share.choices) };
  // What a host needs so that nobody reads a whole table to find who names a row.
  db.exec(tables + "CREATE INDEX demo_ties_b ON demo_ties (b); CREATE INDEX demo_choices_next ON demo_choices (next); BEGIN");
  const choice = db.prepare("INSERT INTO demo_choices VALUES (?,?,?,?,?,?)"), note = db.prepare("INSERT INTO demo_notes VALUES (?,?,?,?,?,?,?)"), tie = db.prepare("INSERT INTO demo_ties VALUES (?,?,?,?)"), line = db.prepare("INSERT INTO demo_log VALUES (?,?)");
  for (let i = 0; i < n.choices; i++) choice.run("c" + i, words(60), i % 3 ? "accepted" : "proposed", day(i), null, i % 25 === 0 ? "gone" : i % 5 === 0 && i + 1 < n.choices ? "c" + (i + 1) : null);
  for (let i = 0; i < n.notes; i++) note.run("n" + i, words(6), i === 7 ? "a".repeat(600_000) : words(80), i % 20 === 3 ? "one" : "all", day(i), i % 10 === 9 ? day(i + 5) : null, i / 7);
  // The same note again names the next choice, so no tie comes twice.
  for (let i = 0; i < n.ties; i++) tie.run("n" + i % n.notes, "c" + (i + Math.floor(i / n.notes) * (n.choices - n.notes % n.choices + 1)) % n.choices, "about", day(i));
  for (let i = 0, rest = N - n.notes - n.ties - n.choices; i < rest; i++) line.run(i, words(3));
  db.exec("COMMIT");
  return db;
}
/** This host counts its changes here. */
const mark = (db: DatabaseSync) => String(db.prepare("PRAGMA user_version").get()?.user_version);
/** Four notes, three ties and two choices in every ten rows, or eight ties for every note, as in a store that is mostly graph. The rest is a log. */
const MIXED = { notes: .4, ties: .3, choices: .2 }, TIES = { notes: .1, ties: .8, choices: .08 };
const size = (path: string) => [path, path + "-wal"].reduce((n, f) => n + (existsSync(f) ? statSync(f).size : 0), 0) / 1e6, peak = () => Math.round(process.resourceUsage().maxRSS / 1024);

/** Everything the carry can do, one after the other, and every count checked. */
async function mixed(N: number) {
const dir = mkdtempSync(join(tmpdir(), "akbh-")), from = join(dir, "source.db"), to = join(dir, "kb.db"), back = join(dir, "back.db"), db = fill(from, N, MIXED);
const ms: Record<string, number> = {}, time = async <T,>(name: string, f: () => T | Promise<T>): Promise<T> => { const t = performance.now(), out = await f(); ms[name] = Math.round((performance.now() - t) * 10) / 10; return out; };
const read = () => readStore(from, "demo", PLAN, /^demo_/);
const sound = (what: string, p: Awaited<ReturnType<typeof prove>>) => { if (!p.ok) throw new Error(what + ": the proof failed: " + JSON.stringify([p.missing.slice(0, 3), p.changed.slice(0, 3), p.extra.slice(0, 3), p.refused.slice(0, 3), p.unplanned, p.unfinished, p.proven])); return p; };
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
  const last = sound("changed carry", await prove(kb, loader, next)), carried = last.proven, ids = [...first.receipts, ...changed.receipts].flatMap((r) => r.ids);
  const out = new DatabaseSync(back);
  out.exec(tables);
  const written = await time("write_back_ms", () => writeBack(kb, loader, "demo", out));
  const there = Object.keys(last.tables).reduce((n, t) => n + Number(out.prepare("SELECT count(*) AS n FROM " + t).get()?.n ?? 0), 0);
  out.close();
  if (written.left.length || written.edited.length || written.written !== carried || there !== carried) throw new Error("carried " + carried + " rows, wrote back " + written.written + ", found " + there + ", left out " + written.left.length);
  const undone = await time("undo_ms", () => takeBack(kb, person, loader, "demo"));
  if (undone.skipped.length || undone.refused.length || undone.undone.length !== ids.length) throw new Error("made " + ids.length + " changes and undid " + undone.undone.length);
  const rest = await prove(kb, loader, next);
  if (rest.proven || !rest.missing.length) throw new Error("undone, and " + rest.proven + " rows still stand");
  const why = new Map<string, number>();
  for (const h of first.held) { const k = h.row.identity.table + ": " + h.why; why.set(k, (why.get(k) ?? 0) + 1); }
  console.table(Object.entries(proof.tables).map(([table, t]) => ({ table, source: t.source, carried: t.proven, held: t.held })));
  console.table([...why].map(([reason, rows]) => ({ reason, rows })));
  console.table({ rows: N, ...ms, rows_changed: changed.updated, rows_written_back: written.written, rows_left_out: written.left.length, changes_undone: undone.undone.length, source_mb: size(from), akb_mb: size(to), back_mb: size(back), peak_memory_mb: Math.round(process.resourceUsage().maxRSS / 1024) });
} finally { await kb.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
}

/** What one process reports. */
type Told = { ms: number; peak_mb: number; /** Of the AKB. */ akb_rows?: number; /** Of the source. */ source_rows?: number; [more: string]: number | string | undefined };
const ROW = { scope: "demo", table: "demo_notes", id: ["tn1"] }, NOTE = keyOf(ROW, "memory_observation"), QUERY = "refund parcel warranty";
const OPEN = "carry one changed row, by name, in an open process", NEW = "carry one changed row, by name, in a new process", AGE = "carry one row again and again, until its versions are ", CRASH = "crash while one changed row is carried";
/** The host changes that row once more, and counts it. */
function touch(path: string) {
  const db = new DatabaseSync(path);
  try { db.exec("UPDATE demo_notes SET body=body||' again' WHERE id='n1'; PRAGMA user_version=" + (Number(mark(db)) + 1)); } finally { db.close(); }
}
/** One step, as a host that starts anew for every command pays for it: from the start of the process to the answer. */
async function step(what: string, to: string, from: string): Promise<Told> {
  const count = counting(sqlite(to)), kb = what === "start only" ? undefined : await Akb.open<HostKinds>(count.driver, { schema: HOST_SCHEMA }), more: { [name: string]: number | string } = {};
  const need = (ok: unknown) => { if (!ok) throw new Error(what + ": no answer"); }, read = () => readStore(from, "demo", PLAN, /^demo_/, mark), all = { spaces: [SPACE] };
  const byName = (kb: Akb<HostKinds>) => {
    const db = new DatabaseSync(from, { readOnly: true }), at = mark(db);
    db.close();
    return carryNamed(kb, loader, { path: from, scope: "demo", plan: PLAN, mine: /^demo_/, mark }, { since: String(Number(at) - 1), at, rows: [ROW] });
  };
  if (kb && what === "first carry, whole") {
    const snap = read(), done = await carry(kb, loader, snap);
    Object.assign(more, { source_rows: snap.rows.length, made: done.made, held: done.held.length });
  } else if (kb && what === "carry one changed row, whole") {
    const snap = read(), done = await carry(kb, loader, snap);
    need(done.updated === 1);
    more.source_rows = snap.rows.length;
  } else if (kb && what.startsWith(AGE)) {
    for (let n = Number(what.slice(AGE.length)); n > 1; n--) { touch(from); const done = await byName(kb); need(!done.whole && done.updated === 1); }
    more.versions = (await kb.history(loader, NOTE, { space: SPACE })).length;
  } else if (kb && (what.startsWith(OPEN) || what.startsWith(NEW))) {
    const open = what.startsWith(OPEN);
    // A process that stays open has loaded the AKB long before, so there only the carry itself counts.
    if (open) await kb.warm();
    const rows = count.rows(), start = performance.now(), done = await byName(kb);
    if (done.whole) throw new Error("the whole scope was carried: " + done.whole);
    need(done.updated === 1 && !done.read.unindexed.length);
    more.source_rows = done.read.rows;
    if (open) {
      Object.assign(more, { ms: Math.round(performance.now() - start), akb_rows: count.rows() - rows });
      // The first one also pays for what a loaded copy works out only once.
      touch(from);
      const again = performance.now(), next = await byName(kb);
      need(!next.whole && next.updated === 1);
      more.next_ms = Math.round(performance.now() - again);
    }
  } else if (kb && what === CRASH) {
    // It ends after the row was written and before the ledger was.
    const submit = kb.submit.bind(kb);
    let records = 0;
    kb.submit = async (who, sub) => { if (sub.reason === "a record of the carrier" && ++records > 1) throw new Error(CRASH); return submit(who, sub); };
    need(await byName(kb).then(() => false, (e: unknown) => { if (e instanceof Error && e.message === CRASH) return true; throw e; }));
  } else if (kb && what === "go on after a crash, whole") {
    const done = await byName(kb);
    need(done.whole && !done.conflicts.length);
    more.source_rows = done.read.rows;
  } else if (kb && what === "make a search index") {
    const index = await kb.searchIndex(worker);
    if (!index) throw new Error("no index could be made");
    writeFileSync(to + ".idx", JSON.stringify(index), { mode: 0o600 });
    more.index_mb = size(to + ".idx");
    // Without a write it lasts until something starts or ends, or until a minute after something ended.
    const { until }: { until: string } = JSON.parse(index.content);
    more.index = until.startsWith("9999") ? "has no end" : "lasts " + Math.round((Date.parse(until) - Date.now()) / 1000) + " s";
  } else if (kb && what === "open and get") need(await kb.get(worker, NOTE, all));
  else if (kb && what === "open and list what names a node") {
    // By the library alone. Each answer is a tie, and only the tie says what is at its other end.
    const found = (await kb.trace(loader, NOTE, all))?.used_by ?? [];
    for (const cited of found) need(await kb.get(loader, cited.slice(SPACE.length + 1, cited.lastIndexOf("@")), all));
    need(found.length);
    more.found = found.length;
  } else if (kb && what === "open and take one graph step") {
    const found = ties(await graph(kb, loader, worker, "demo"), { key: NOTE }, "from");
    need(found.length);
    more.found = found.length;
  } else if (kb && what === "open and search") need((await kb.search(worker, QUERY)).length);
  else if (kb && what === "open and search with a saved index") {
    const index: SearchIndex = JSON.parse(readFileSync(to + ".idx", "utf8")), { until }: { until: string } = JSON.parse(index.content);
    more.index = until <= new Date().toISOString() ? "over since " + Math.round((Date.now() - Date.parse(until)) / 1000) + " s" : "in time";
    need((await kb.search(worker, QUERY, { index })).length);
  }
  else if (kb) throw new Error("no such step: " + what);
  const told = { ms: Math.round(performance.now()), peak_mb: peak(), akb_rows: count.rows(), ...more };
  if (kb && /carry/.test(what)) Object.assign(told, { ledger_parts: (await kb.list(loader, { ...all, prefix: "host.ledger", limit: 1_000_000 })).length });
  // Whether a search went through the whole AKB, whatever it was given. If it did, that is loaded now and asking for it reads nothing.
  if (kb && what.startsWith("open and search")) {
    const rows = count.rows();
    await kb.warm();
    Object.assign(told, { searched: count.rows() > rows ? "the saved index" : "the whole AKB" });
  }
  await kb?.close();
  return told;
}

if (process.argv[2] === "--mixed") await mixed(Number(process.argv[3]));
else if (process.argv[2] === "--step") { const [what = "", to = "", from = ""] = process.argv.slice(3); console.log(JSON.stringify(await step(what, to, from))); }
else {
  const sizes = (process.argv[2] ?? "1000").split(",").map((n) => Math.max(100, Math.trunc(Number(n)) || 1000)), shape = process.argv[3] ?? "both", self = (...args: string[]) => ["--no-warnings", import.meta.filename, ...args];
  for (const N of sizes) {
    if (shape !== "ties" && shape !== "immutable") {
      console.log("\n" + N + " rows of every kind");
      if (spawnSync(process.execPath, self("--mixed", String(N)), { stdio: "inherit" }).status !== 0) process.exitCode = 1;
    }
    if (shape === "mixed") continue;
    const dir = mkdtempSync(join(tmpdir(), "akbh-")), from = join(dir, "source.db"), moved = join(dir, "moved.db"), to = join(dir, "kb.db"), shown: Record<string, Told | { failed: string }> = {};
    /** The middle time and the highest memory of a few runs. A step that fails is shown as failed, for that is a result too. */
    const run = (what: string, to: string, source = from, times = 1): Told | undefined => {
      const all: Told[] = [];
      for (let i = 0; i < times; i++) {
        const p = spawnSync(process.execPath, self("--step", what, to, source), { encoding: "utf8", maxBuffer: 1e8 });
        if (p.status !== 0) { shown[what] = { failed: p.stderr.split("\n").find((l) => /error/i.test(l))?.slice(0, 200) ?? "ended by " + (p.signal ?? p.status) }; process.exitCode = 1; return undefined; }
        all.push(JSON.parse(p.stdout));
      }
      all.sort((a, b) => a.ms - b.ms);
      const each = (name: string) => { const said = new Set(all.flatMap((x) => x[name] ?? [])); return said.size ? { [name]: [...said].join(", ") } : {}; };
      return shown[what] = { ...all[Math.floor(all.length / 2)]!, peak_mb: Math.max(...all.map((x) => x.peak_mb)), ...each("index"), ...each("searched") };
    };
    try {
      fill(from, N, TIES).close();
      if (shape === "immutable") {
        if (N < 140) throw new Error("Need at least 14 notes for ten distinct visible keys");
        const first = run("first carry, whole", to);
        if (!first) throw new Error(JSON.stringify(shown));
        console.log(N + " source rows, " + Math.floor(N * TIES.ties) + " ties", first);
        const { measure } = await import("./immutable.ts");
        await measure(from, to, worker, loader, SPACE, (i) => keyOf({ ...ROW, id: ["tn" + i] }, "memory_observation"));
        continue;
      }
      copyFileSync(from, moved);
      touch(moved);
      console.log("\n" + N + " rows, " + Math.floor(N * TIES.ties) + " of them ties, " + size(from).toFixed(1) + " MB at the source. Each step in a new process: ms from its start to the answer. In an open process, ms and rows are of the carry alone");
      const first = run("first carry, whole", to);
      if (first) {
        first.akb_mb = +size(to).toFixed(1);
        const onCopy = (kb: string, source: string, ...steps: string[]) => {
          const copy = to + ".moved";
          copyFileSync(kb, copy);
          for (const what of steps) if (!run(what, copy, source)) break;
          rmSync(copy);
        };
        onCopy(to, moved, "carry one changed row, whole");
        onCopy(to, moved, CRASH, "go on after a crash, whole");
        // The carry asks for every version of each row it touches.
        for (const n of [1, 10, 100]) {
          const aged = to + ".aged", source = from + ".aged";
          copyFileSync(to, aged);
          copyFileSync(from, source);
          if (n === 1 || run(AGE + n, aged, source)) {
            touch(source);
            // The open process changes the source once more, so it comes last.
            for (const way of [NEW, OPEN]) onCopy(aged, source, way + ", versions before: " + n);
          }
          rmSync(aged);
          rmSync(source);
        }
        run("make a search index", to);
        for (const what of ["start only", "open and get", "open and list what names a node", "open and take one graph step", "open and search", "open and search with a saved index"]) run(what, to, from, 3);
      }
      console.table(shown);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
