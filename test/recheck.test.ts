// Every column of a store is either found out when someone changes it, or on the list below with the reason why not.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { Akb, AkbError, importBundle, sqlite, type Actor, type Bundle, type BundleEntry, type Op } from "../src/index.ts";
import { bundleDigest } from "../src/bundle.ts";
import { COLUMNS, type TableName, type Tables } from "../src/ddl.ts";
import { PART } from "../src/limits.ts";
import { entryLeft, reportRow, setLeft } from "../src/recheck.ts";
import { PAST_CORES } from "../src/schema.ts";
import { canonical, sha256 } from "../src/util.ts";
import { DRIVERS } from "./drivers.ts";

type Row = Record<string, string | number | null>;
type Dump = { tables: Record<string, Row[]> };
const spaces = ["main", "user:42", "agent:bot"], olivia: Actor = { id: "olivia", kind: "human", roles: ["owner"], audience: "restricted", spaces }, omar: Actor = { ...olivia, id: "omar" }, bot: Actor = { id: "bot", kind: "agent", audience: "internal", spaces };
const fact = (key: string, value: string | number, more: object = {}): Op => ({ op: "create", key, kind: "fact", title: key.replace(/\W/g, " "), data: { value }, ...more });
/** One of everything a store can hold. */
async function filled(kb: Akb): Promise<Akb> {
  const put = (who: Actor, ...ops: Op[]) => kb.submit(who, { reason: "r", evidence: [{ type: "document", ref: "memo" }], ops }), open = { audience: "public" };
  await put(olivia, fact("returns.window", 30), fact("ups.cutoff", "3pm"));
  await kb.submit(bot, { reason: "In a memo", evidence: [{ type: "document", ref: "memo" }], run: "night", idempotency_key: "k", ops: [{ op: "create", key: "returns.how", kind: "article", title: "How to return", tags: ["returns"], data: { body: "Within {{returns.window}} days.", depends_on: ["ups.cutoff"] } }] });
  await put(olivia, { op: "update", key: "returns.window", base: 1, set: { data: { value: 45 } } });
  await put(bot, { op: "verify", key: "ups.cutoff", base: 1 });
  await kb.review(olivia, (await put(bot, fact("price.list", 5, open))).id, "approve", "fine");
  await kb.review(olivia, (await put(bot, fact("price.bulk", 4, open))).id, "reject", "not yet");
  await kb.withdraw(bot, (await put(bot, fact("price.old", 3, open))).id);
  const late = await put(bot, fact("price.sale", 2, open)); await put(olivia, fact("price.sale", 1)); assert.equal((await kb.review(olivia, late.id, "approve")).status, "stale");
  await put(olivia, { op: "supersede", key: "ups.last-pickup", kind: "fact", title: "Last pickup", data: { value: "4pm" }, replaces: [{ key: "returns.window", base: 2 }] });
  await kb.undo(olivia, (await put(olivia, fact("oops.count", 1))).id, "wrong");
  await put(olivia, { op: "create", space: "user:42", key: "reply.style", kind: "preference", title: "Reply style", data: { topic: "Reply style", value: "short" } }); await kb.forget(olivia, "user:42", "reply.style");
  const report = await kb.signal(bot, { kind: "wrong", key: "returns.how", note: "it is 60" }); await kb.signal(bot, { kind: "gap", note: "no fax number" }); await kb.closeSignal(olivia, report);
  await kb.check(bot, { citations: ["returns.how@1"], reference: "msg-1" });
  await importBundle(kb, olivia, { akb: "1.0", package: { name: "shop", version: "1.0.0" }, entries: [{ key: "shop.hours", kind: "fact", title: "Shop hours", data: { value: "9-5" } }] });
  await kb.embedPending();
  const raised = await put(bot, fact("price.big", 9, open));
  await kb.setSchema(olivia, { akb: "1.0", name: "shop", version: "1.0.0", extends: "akb-core", approval: { knowledge: { approvers: 2 } } });
  await put(olivia, fact("open.count", 9));
  assert.deepEqual([(await kb.review(olivia, raised.id, "approve")).needed, (await kb.review(omar, raised.id, "approve")).status], [2, "published"]);
  return kb;
}
const embedder = { model: "tiny", embed: async (l: string[]) => l.map((s) => [s.length % 7, 1, 2]) };
const problems = async (d: Dump): Promise<string[]> => { let kb; try { kb = await Akb.restore(sqlite(":memory:"), d); } catch (e) { return e instanceof AkbError && Array.isArray(e.detail) ? e.detail.map(String) : [String(e)]; } await kb.close(); return []; };
const plain = async (kb: Akb): Promise<Dump> => { const d: Dump = JSON.parse(JSON.stringify(await kb.dump())); return d; };

const OTHER: Record<string, string> = { pending: "rejected", published: "stale", rejected: "pending", stale: "rejected", withdrawn: "pending", open: "closed", closed: "open", approve: "reject", reject: "approve", human: "machine", machine: "human", wrong: "gap", gap: "wrong" };
/** Another value the column could hold. */
const altered = (column: string, v: Row[string]) => v === null ? (/_seq$/.test(column) ? 1 : column === "erased_at" ? "2026-03-01T09:00:00.000Z" : "x") : typeof v === "number" ? (["pinned", "erased", "ok", "layer"].includes(column) ? 1 - v : v + 1)
  : v === "{}" ? '{"q":1}' : v === "[]" ? '["editor"]' : v.startsWith("[erased") ? "y" : /^[[{]/.test(v) ? v.replace(/"(\w)/, '"q$1') : /^\d{4}-\d\d-\d\dT/.test(v) ? `${v.startsWith("9999") ? "9998" : String(Number(v.slice(0, 4)) + 1).padStart(4, "0")}${v.slice(4)}` : OTHER[v] ?? `${v}x`;

/** The only columns where a change can go unnoticed. */
const OPEN: Record<string, string> = {
  "akb_publication.id": "a label that nothing refers to and nobody is shown",
  ...Object.fromEntries([["akb_use", "who asked what is not knowledge, and one hash per question would double the log"], ["akb_cited", "a note of when something was last used, for the worklist"], ["akb_vector", "a cache: embedPending fills it again"]].flatMap(([t, why]) => COLUMNS.get(t as TableName)!.map((c) => [`${t}.${c}`, why]))),
};
delete OPEN["akb_vector.revision_id"]; // it has to name a version
const LOOSE = ["akb_cited", "akb_use", "akb_vector"];

test("a dump with any field changed, or a row taken out, is refused, but for the ones listed", async () => {
  const kb = await filled(await Akb.open(sqlite(":memory:"), { embedder })), good = await plain(kb), text = JSON.stringify(good), missed = new Set<string>(), gone = new Set<string>();
  assert.deepEqual(await problems(good), []); await kb.close();
  for (const [table, list] of Object.entries(good.tables)) {
    assert.ok(list.length, `nothing in ${table}`);
    for (const i of list.keys()) {
      for (const [column, v] of Object.entries(list[i]!)) { const d: Dump = JSON.parse(text); d.tables[table]![i]![column] = altered(column, v); assert.notEqual(JSON.stringify(d), text, column); if (!(await problems(d)).length) missed.add(`${table}.${column}`); }
      const d: Dump = JSON.parse(text); d.tables[table]!.splice(i, 1); if (!(await problems(d)).length) gone.add(table);
    }
  }
  assert.deepEqual([...missed].sort(), Object.keys(OPEN).sort());
  assert.deepEqual([...gone].sort(), LOOSE);
});

// One entry crosses the revision boundary. Each write also advances the event chain.
async function history() {
  const kb = await Akb.open(sqlite(":memory:")), entry = { key: "reply.style", space: "user:42" };
  try {
    await kb.submit(olivia, { reason: "seed", ops: [{ ...entry, op: "create", kind: "observation", title: "Reply style", data: { text: "original" } }] });
    for (let base = 1; base <= PART.proof; base++) await kb.submit(olivia, { reason: "revise", ops: [{ ...entry, op: "update", base, set: { data: { text: `change ${base}` } } }] });
    return await plain(kb);
  } finally { await kb.close(); }
}
let seed: Promise<Dump> | undefined;

for (const [name, make] of Object.entries(DRIVERS)) describe(name, () => {
  test("a proof pages both histories in one snapshot and a bad later page rolls back restore", async (t) => {
    const driver = await make(), good = await (seed ??= history()), n = PART.proof;
    t.after(() => driver.close());
    const altered = structuredClone(good), events = altered.tables.akb_event!, revisions = altered.tables.akb_revision!;
    assert.equal(events.length, n + 1);
    const end = revisions.find((r) => r.rev === n + 1)!;
    end.data = "{}";
    events[n]!.prev_hash = "broken";
    const rejects = async (copy: Dump, ...issues: string[]) => assert.rejects(Akb.restore(driver, copy), (err) =>
      err instanceof AkbError && err.code === "BAD_DIGEST" && Array.isArray(err.detail) && issues.every((issue) => (err.detail as string[]).includes(issue)));
    await rejects(altered, `event ${n + 1}`, `revision ${end.id}`);
    const gap = structuredClone(good);
    gap.tables.akb_event!.splice(n - 1, 1);
    await rejects(gap, `event ${n + 1}`);
    const swapped = structuredClone(good), pair = swapped.tables.akb_event!;
    pair[n - 1]!.seq = n + 1; pair[n]!.seq = n;
    await rejects(swapped, `event ${n}`, `event ${n + 1}`);
    const extra = structuredClone(good);
    extra.tables.akb_event!.push({ ...events[0]!, seq: 0 });
    extra.tables.akb_entry!.push({ ...extra.tables.akb_entry![0]!, id: "", key: "another" });
    extra.tables.akb_revision!.push({ ...end, id: "", entry_id: "", rev: -1 });
    await rejects(extra, "event 0", "revision ");

    const sizes = { event: [] as number[], revision: [] as number[] };
    let reads = 0, checking = false;
    const kb = await Akb.restore({ ...driver, read: (fn) => driver.read((db) => {
      if (!checking) return fn(db);
      reads++;
      return fn({ ...db, async all(sql, values) {
        const rows = await db.all(sql, values);
        if (rows[0] && /FROM akb_(event|revision)\b/.test(sql)) {
          const kind = "details" in rows[0] ? "event" : "data" in rows[0] ? "revision" : null;
          if (kind) { assert.match(sql, /LIMIT /); assert.ok(rows.length <= n); sizes[kind].push(rows.length); }
        }
        return rows;
      } });
    }) }, good);
    checking = true;
    assert.deepEqual(await kb.checkIntegrity(), { problems: [], older: null, unvouched: [] });
    assert.equal(reads, 1);
    assert.deepEqual(sizes, { event: [n, 1], revision: [n, 1] });
    checking = false;
    await kb.forget(olivia, "user:42");
    checking = true;
    assert.deepEqual(await kb.verifyChanges(), []);
    assert.deepEqual(await kb.verifyIntegrity(), []);
  });

  test("a field changed, a row deleted or a row added in the database is found, but for the ones listed", async () => {
    const driver = await make(), kb = await filled(await Akb.open(driver, { embedder })), missed = new Set<string>(), gone = new Set<string>(), added = new Set<string>();
    const run = (sql: string, values: Row[string][] = []) => driver.write((db) => db.all(sql, values)), tables = [...COLUMNS.keys()].filter((t) => t !== "akb_meta");
    if (driver.dialect === "sqlite") for (const r of await run("SELECT name FROM sqlite_master WHERE type='trigger'")) await run(`DROP TRIGGER ${r.name}`); else for (const t of tables) await run(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
    /** False when the database itself refuses it. */
    const does = (sql: string, values: Row[string][]) => run(sql, values).then(() => true, () => false), sound = () => kb.verifyIntegrity().then((bad) => !bad.length, () => false);
    assert.ok(await sound());
    for (const t of tables) for (const r of await run(`SELECT * FROM ${t}`) as Row[]) {
      const cols = Object.keys(r), is = cols.map((c) => `${c} IS NOT DISTINCT FROM ?`).join(" AND "), put = `INSERT INTO ${t} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`;
      for (const c of cols) {
        const other = { ...r, [c]: altered(c, r[c]!) }, twin = { ...other, [cols[0]!]: altered(cols[0]!, r[cols[0]!]!) };
        if (await does(`UPDATE ${t} SET ${c}=? WHERE ${is}`, [other[c]!, ...Object.values(r)])) { if (await sound()) missed.add(`${t}.${c}`); await run(`UPDATE ${t} SET ${c}=? WHERE ${is}`, [r[c]!, ...Object.values(other)]); }
        for (const copy of [other, twin]) if (await does(put, Object.values(copy))) { if (await sound()) added.add(t); await run(`DELETE FROM ${t} WHERE ${is}`, Object.values(copy)); }
      }
      if (await does(`DELETE FROM ${t} WHERE ${is}`, Object.values(r))) { if (await sound()) gone.add(t); await run(put, Object.values(r)); }
    }
    assert.ok(await sound(), "all put back");
    assert.deepEqual([[...missed].sort(), [...gone].sort(), [...added].sort()], [Object.keys(OPEN).sort(), LOOSE, LOOSE]); await kb.close();
  });

  test("a store written by 0.8.0 passes, and so does what is added to it", async () => {
    const old: Dump = JSON.parse(readFileSync(new URL("./fixtures/dump-0-8.json", import.meta.url), "utf8"));
    const kb = await Akb.restore(await make(), old);
    const { problems, older } = await kb.checkIntegrity(), last = old.tables.akb_event!.at(-1)!;
    assert.deepEqual([problems, await kb.verifyChanges(), older], [[], [], { through: last.seq, change_sets: old.tables.akb_changeset!.length, reviews: old.tables.akb_review!.length, reports: old.tables.akb_signal!.length, packages: 1, erased: 1 }]);
    const waiting = await kb.submit(bot, { reason: "r", evidence: [{ type: "document", ref: "memo" }], ops: [fact("later.price", 1, { audience: "public" })] });
    assert.deepEqual([waiting.status, await kb.verifyChanges(), await kb.verifyIntegrity()], ["pending", [], []]);
    assert.deepEqual((await kb.checkIntegrity()).older, older, "what is written now is not older"); await kb.close();
  });

  test("the quick check and the full one agree at every step", async () => {
    const kb = await Akb.open(await make(), { embedder }), steps: string[] = [];
    for (const m of ["submit", "review", "withdraw", "undo", "undoRun", "forget", "signal", "closeSignal", "embedPending", "setSchema"] as const) { const real = kb[m].bind(kb) as (...a: unknown[]) => Promise<unknown>; Object.assign(kb, { [m]: async (...a: unknown[]) => { const r = await real(...a); steps.push(m); assert.deepEqual([await kb.verifyChanges(), await kb.verifyIntegrity(), await kb.verifyChanges()], [[], [], []], m); return r; } }); }
    await filled(kb); await kb.undoRun(olivia, "night", "bad night"); assert.ok(steps.length > 26); await kb.close();
  });

  test("a report is settled by whoever may, though the log holds no name of it, and a run undone keeps its reason", async () => {
    const kb = await Akb.open(await make()), night = (key: string) => kb.submit(bot, { reason: "r", run: "night", evidence: [{ type: "document", ref: "memo" }], ops: [fact(key, 1)] });
    const a = await night("late.fee"), b = await night("paper.colour"); await kb.submit(olivia, { reason: "r", ops: [{ op: "update", key: "paper.colour", base: 1, set: { data: { value: 2 } } }] });
    const mine = await kb.signal(bot, { kind: "gap", note: "one" }), hers = await kb.signal({ ...olivia, audience: "internal" }, { kind: "gap", note: "two" }); assert.ok(!JSON.stringify((await plain(kb)).tables.akb_event).includes(mine));
    await kb.closeSignal(bot, mine); await assert.rejects(kb.closeSignal(bot, hers), { code: "DENIED" }); await kb.closeSignal(olivia, hers);
    const { undone, skipped } = await kb.undoRun(olivia, "night", "bad night"); assert.deepEqual([undone, skipped.map((s) => s.id)], [[a.id], [b.id]]);
    assert.deepEqual([await kb.checkIntegrity(), await kb.verifyChanges()], [{ problems: [], older: null, unvouched: [] }, []]);
    const d = await plain(kb); await kb.close(); assert.deepEqual(await problems(d), []);
    d.tables.akb_changeset!.find((c) => c.id === a.id)!.stale_why = "good night"; assert.deepEqual(await problems(d), [`change set ${a.id}`]);
  });

  test("a report that 0.8.0 made waits for a person, since its log does not say who made it", async () => {
    const old: Dump = JSON.parse(readFileSync(new URL("./fixtures/dump-0-8.json", import.meta.url), "utf8")), s = old.tables.akb_signal!.find((x) => x.status === "open")!, who = { id: String(s.actor_id), spaces: [String(s.space)], audience: "restricted" };
    const kb = await Akb.restore(await make(), old); await assert.rejects(kb.closeSignal({ ...who, kind: "agent" }, String(s.id)), { code: "DENIED" });
    await kb.closeSignal({ ...who, kind: "human" }, String(s.id)); assert.deepEqual([await kb.verifyIntegrity(), await kb.verifyChanges()], [[], []]); await kb.close();
  });
});

test("what 0.8.0 wrote after this version is no damage, and what cannot be told from a change by hand is listed apart", async () => {
  // This version, then the real 0.8.0 in the same file: it updated, reported, closed, approved, rejected, undid, imported, made the rules stricter and erased.
  const d: Dump = JSON.parse(readFileSync(new URL("./fixtures/dump-back-and-forth.json", import.meta.url), "utf8")), kb = await Akb.restore(sqlite(":memory:"), d);
  const { problems: bad, unvouched } = await kb.checkIntegrity();
  assert.deepEqual([bad, await kb.verifyIntegrity(), await kb.verifyChanges()], [[], [], []]);
  assert.deepEqual(unvouched.map((u) => /^(change set|report|the report of change|who has to approve)/.exec(u)?.[0]).sort(), ["change set", "report", "report", "the report of change", "who has to approve"]);
  for (const u of unvouched) assert.match(u, /release 0\.8 or earlier may have .*by hand\. This does not prove damage, nor that there is none: compare with a backup/);
  // And it goes on as a store in use does.
  await kb.submit(omar, { reason: "r", ops: [fact("later.count", 1)] }); for (const s of (await kb.worklist(olivia)).signals) await kb.closeSignal(olivia, s.id);
  await kb.signal(bot, { kind: "gap", note: "later" }); await kb.forget(olivia, "user:42"); assert.deepEqual([await kb.verifyIntegrity(), await kb.verifyChanges()], [[], []]); await kb.close();
  // What this version wrote is still found.
  const covered = d.tables.akb_signal!.findIndex((s) => String(s.id).includes(".")), filed = d.tables.akb_changeset!.findIndex((c) => !c.erased);
  for (const [table, i, column] of [["akb_signal", covered, "note"], ["akb_changeset", filed, "options"], ["akb_changeset", filed, "erased"]] as const) { const x: Dump = structuredClone(d); x.tables[table]![i]![column] = altered(column, x.tables[table]![i]![column]!); assert.notDeepEqual(await problems(x), [], column); }
});

/** Empties a change set the way 0.8.0 does when it erases, and changes what its reviewer said. */
const blank = (d: Dump, id: string) => {
  const cs = d.tables.akb_changeset!.find((c) => c.id === id)!, { imported } = JSON.parse(String(cs.options)) as { imported?: boolean };
  Object.assign(cs, { ops: "[]", options: JSON.stringify({ imported }), evidence: "[]", reason: "[erased]", stale_why: null, idempotency_key: null, erased: 1, status: cs.status === "pending" ? "withdrawn" : cs.status! });
  for (const r of d.tables.akb_review!) if (r.changeset_id === id) r.comment = "I never agreed";
};
/** One more event, hashed as the store does it. */
const forged = (d: Dump, action: string, details: object) => {
  const last = d.tables.akb_event!.at(-1)!, e = { ...last, seq: Number(last.seq) + 1, action, object_id: null, details: JSON.stringify(details), prev_hash: last.hash! };
  d.tables.akb_event!.push({ ...e, hash: sha256(last.hash + canonical({ seq: e.seq, at: e.at!, actor: e.actor_id!, kind: e.actor_kind!, action, object: null, details: e.details })) });
};

test("an erasure, real or forged, does not cover for a change to what it cannot reach", async () => {
  const d: Dump = JSON.parse(readFileSync(new URL("./fixtures/dump-back-and-forth.json", import.meta.url), "utf8")), of = (x: Dump, status: string) => String(x.tables.akb_changeset!.find((c) => c.status === status && c.author_kind === "agent")!.id);
  // Approved, and only about the shared space.
  const shared = structuredClone(d); blank(shared, of(d, "published")); assert.deepEqual(await problems(shared), [`change set ${of(d, "published")}`]);
  // Never published, so the log does not say what it was about.
  for (const status of ["pending", "rejected"]) {
    const x = structuredClone(d); blank(x, of(d, status)); const kb = await Akb.restore(sqlite(":memory:"), x), { unvouched } = await kb.checkIntegrity(); await kb.close();
    assert.equal(unvouched.filter((u) => u.startsWith(`change set ${of(d, status)}: `)).length, 1, status);
  }
  // A store that no older release has seen, with an erasure made up by hand.
  const kb = await filled(await Akb.open(sqlite(":memory:"))), clean = await plain(kb), id = of(clean, "published"); await kb.close();
  const x = structuredClone(clean); forged(x, "space.erased", { entries: [] }); assert.deepEqual(await problems(x), []); blank(x, id); assert.ok((await problems(x)).includes(`change set ${id}`));
  const entry = String(clean.tables.akb_entry!.find((e) => e.space === "main" && e.key === "price.list")!.id), y = structuredClone(clean); forged(y, "space.erased", { entries: [entry] }); blank(y, id);
  Object.assign(y.tables.akb_entry!.find((e) => e.id === entry)!, { key: `erased.${entry}`, topic: "" });
  assert.ok((await problems(y)).includes(`entry ${entry}`));
});

test("an erasure made up in the format of this version, with the space changed to fit, is found, and a checkpoint shows it", async () => {
  const kb = await filled(await Akb.open(sqlite(":memory:"))), mark = (await kb.checkpoint())!, clean = await plain(kb), t = clean.tables; await kb.close();
  type Of<T extends TableName> = Tables[T]; const rows = <T extends TableName>(d: Dump, table: T) => d.tables[table] as unknown as Of<T>[];
  const entry = String(t.akb_entry!.find((e) => e.key === "price.list")!.id), sets = ["published", "rejected"].map((s) => String(t.akb_changeset!.find((c) => c.status === s && c.author_kind === "agent" && String(c.ops).includes('"price.'))!.id));
  const d = structuredClone(clean), at = String(t.akb_event!.at(-1)!.at), seq = mark.seq + 1, mine = rows(d, "akb_revision").filter((r) => r.entry_id === entry), spans = rows(d, "akb_publication").filter((p) => p.entry_id === entry);
  Object.assign(d.tables.akb_entry!.find((e) => e.id === entry)!, { space: "user:42", kind: "preference", key: `erased.${entry}`, topic: "" });
  for (const r of mine) Object.assign(r, { title: "[erased]", tags: "[]", data: "{}", salt: "", erased_at: at });
  for (const p of spans) p.retired_seq ??= seq;
  for (const table of ["akb_reference", "akb_vector", "akb_cited"]) d.tables[table] = d.tables[table]!.filter((r) => !mine.some((x) => x.id === r.revision_id));
  for (const id of sets) { blank(d, id); Object.assign(d.tables.akb_changeset!.find((c) => c.id === id)!, { ops: '[{"op":"create","space":"user:42","key":"[erased]"}]', options: '{"salt":"made up"}' }); }
  const report = rows(d, "akb_signal").find((s) => s.note === "no fax number")!; d.tables.akb_signal = d.tables.akb_signal!.filter((s) => s.id !== report.id);
  forged(d, "space.erased", { entries: [entry], left: { [entry]: entryLeft(rows(d, "akb_entry").find((e) => e.id === entry)!, mine, spans) }, packages: {}, gone: [reportRow(report)], reports: d.tables.akb_signal.length,
    sets: Object.fromEntries(sets.map((id) => [id, setLeft(rows(d, "akb_changeset").find((c) => c.id === id)!, rows(d, "akb_review").filter((r) => r.changeset_id === id))])) });
  const opened = t.akb_event!.find((e) => e.action === "signal.opened" && String(e.details).includes(reportRow(report)!))!.seq;
  assert.deepEqual((await problems(d)).sort(), [`entry ${entry}`, ...sets.map((id) => `change set ${id}`), `signal of change ${opened}`].sort());
  // The same in a file, where only the log is compared.
  const driver = sqlite(":memory:"), back = await Akb.restore(driver, clean); assert.equal(await back.compare(mark), "held");
  const e = d.tables.akb_event!.at(-1)!; await driver.write((db) => db.all(`INSERT INTO akb_event (${Object.keys(e).join(",")}) VALUES (${Object.keys(e).map(() => "?").join(",")})`, Object.values(e)));
  assert.equal(await back.compare(mark), "forked"); await back.close();
});

test("an erasure in a space that a later schema opened to it is no problem", async () => {
  const kb = await Akb.open(sqlite(":memory:")), team = { ...olivia, spaces: ["main", "project:x", "user:42"] }, own = { akb: "1.0", name: "shop", extends: "akb-core" };
  await kb.submit(team, { reason: "r", ops: [fact("a.count", 1, { space: "project:x" }), fact("b.count", 1)] }); const mark = (await kb.checkpoint())!;
  await kb.setSchema(team, { ...own, version: "1.0.0", spaces: { project: { erasable: true } } }); await kb.forget(team, "project:x");
  await kb.setSchema(team, { ...own, version: "1.1.0" });
  assert.deepEqual([await kb.checkIntegrity(), await kb.compare(mark)], [{ problems: [], older: null, unvouched: [] }, "held"]); await kb.close();
});

test("erasing takes along every salt, and every plain hash, that could confirm a guess", async () => {
  const kb = await Akb.open(sqlite(":memory:"), { embedder }), mine = { space: "user:42" };
  const item: BundleEntry = { ...mine, key: "home.address", kind: "preference", title: "Home address", data: { topic: "Home address", value: "9 Mill Lane" } }, pack: Bundle = { akb: "1.0", package: { name: "moved", version: "1.0.0" }, entries: [item, { key: "moving.day", kind: "fact", title: "Moving day", data: { value: "Friday" } }] };
  await importBundle(kb, olivia, pack); await kb.signal(bot, { kind: "wrong", ...mine, key: "home.address", note: "Not Mill Lane" });
  const before = await plain(kb), of = (d: Dump, t: string) => d.tables[t]!, options = (r: Row) => JSON.parse(String(r.options)) as { salt?: string };
  const personal = new Set(of(before, "akb_entry").filter((e) => e.key === "home.address").map((e) => e.id)), about = of(before, "akb_changeset").filter((c) => String(c.ops).includes("Mill Lane"));
  const salts = [...of(before, "akb_revision").filter((r) => personal.has(r.entry_id!)).map((r) => r.salt), ...about.map((c) => options(c).salt), ...of(before, "akb_package_item").filter((i) => i.package === "moved" && (i.item === "#salt" || String(i.item).includes("home.address"))).map((i) => String(i.hash).split(" ")[0]), ...of(before, "akb_signal").filter((s) => s.key === "home.address").map((s) => s.id), bundleDigest(pack)];
  assert.equal(salts.length, 6); for (const s of salts) assert.ok(s && JSON.stringify(before).includes(String(s)));
  await kb.forget(olivia, "user:42", "home.address");
  const after = JSON.stringify(await kb.dump()); for (const s of [...salts, "Mill Lane", "home.address"]) assert.ok(!after.includes(String(s)), String(s));
  assert.deepEqual([await kb.verifyIntegrity(), (await kb.checkIntegrity()).older], [[], null]);
  // The rest of the package still knows what it brought, and the erased entry can come back.
  const { plan } = await importBundle(kb, olivia, pack); assert.deepEqual([plan.create, plan.unchanged], [["user:42/home.address"], ["main/moving.day"]]);
  assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
});

test("the reason of an undo goes when the text it is about is erased", async () => {
  const kb = await Akb.open(sqlite(":memory:")), { id } = await kb.submit(olivia, { reason: "r", ops: [{ op: "create", space: "user:42", key: "home.address", kind: "preference", title: "Home address", data: { topic: "Home address", value: "here" } }] });
  await kb.undo(olivia, id, "moved to 9 Mill Lane"); assert.deepEqual([await kb.verifyIntegrity(), await kb.verifyChanges()], [[], []]);
  const d = await plain(kb), cs = d.tables.akb_changeset![0]!; assert.equal(cs.stale_why, "moved to 9 Mill Lane"); assert.ok(!JSON.stringify(d.tables.akb_event).includes("Mill Lane"));
  cs.stale_why = "moved to 8 Mill Lane"; assert.deepEqual(await problems(d), [`change set ${id}`]);
  await kb.forget(olivia, "user:42"); assert.ok(!JSON.stringify(await kb.dump()).includes("Mill Lane")); assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  // What 0.8.0 published can be undone now, and what it undid has its reason in the log.
  const old: Dump = JSON.parse(readFileSync(new URL("./fixtures/dump-0-8.json", import.meta.url), "utf8")), back = await Akb.restore(sqlite(":memory:"), old), last = (await back.published(olivia, { limit: 50 })).filter((c) => !c.undone);
  let done = 0; for (const c of last) try { await back.undo(olivia, c.id, "wrong"); done++; } catch (e) { assert.ok(e instanceof AkbError); }
  assert.ok(done); assert.deepEqual([await back.verifyIntegrity(), await back.verifyChanges(), await problems(await plain(back))], [[], [], []]); await back.close();
});

test("a report without a salt is listed whatever its date, in a store this version began", async () => {
  const kb = await filled(await Akb.open(sqlite(":memory:"))), d = await plain(kb), some = d.tables.akb_signal!.find((s) => s.status === "open")!; await kb.close();
  d.tables.akb_signal!.push({ ...some, id: "made-up", at: "2020-01-01T00:00:00.000Z" });
  const back = await Akb.restore(sqlite(":memory:"), d), { unvouched } = await back.checkIntegrity(); await back.close();
  assert.ok(unvouched.some((u) => u.startsWith("report made-up: ")));
});

test("a clock that steps back after a store is made is no damage", async () => {
  const began = Date.parse("2026-03-01T09:00:05Z"); let t = began;
  const kb = await Akb.open(sqlite(":memory:"), { clock: () => new Date(t) }); t -= 5000;
  await kb.submit(olivia, { reason: "r", ops: [fact("a.count", 1)] });
  assert.deepEqual([await kb.checkIntegrity(), await problems(await plain(kb))], [{ problems: [], older: null, unvouched: [] }, []]); await kb.close();
  // The log of 0.8.0 does not say when the store was made, so a person is told.
  const old: Dump = JSON.parse(readFileSync(new URL("./fixtures/dump-0-8.json", import.meta.url), "utf8")); old.tables.akb_schema![0]!.at = new Date(Date.parse(String(old.tables.akb_event![0]!.at)) + 5000).toISOString();
  const back = await Akb.restore(sqlite(":memory:"), old), { problems: bad, unvouched } = await back.checkIntegrity(); await back.close();
  assert.deepEqual([bad, unvouched], [[], ["schema 1: dated after the first change; the clock went back, or someone changed the date by hand"]]);
});

test("change sets and reports made in one millisecond are listed in the order they came", async () => {
  const kb = await Akb.open(sqlite(":memory:"), { clock: () => new Date("2026-03-01T09:00:00Z") }), names = ["one", "two", "three", "four", "five", "six"];
  for (const n of names) { await kb.submit(bot, { reason: n, evidence: [{ type: "document", ref: "memo" }], ops: [fact(`${n}.count`, 1, { audience: "public" })] }); await kb.signal(bot, { kind: "gap", note: n }); }
  assert.deepEqual([(await kb.pending(olivia)).map((c) => c.reason), (await kb.worklist(olivia)).signals.map((s) => s.note)], [names, names]); await kb.close();
});

test("what is worked out from an entry is worked out again", async () => {
  const driver = sqlite(":memory:"), kb = await filled(await Akb.open(driver, { embedder })), run = (sql: string) => driver.write((db) => db.all(sql));
  for (const [sql, back] of [["UPDATE akb_reference SET key='other.key'", "UPDATE akb_reference SET key='returns.window'"], ["UPDATE akb_identity SET identity=identity || 'x'", "UPDATE akb_identity SET identity=substr(identity, 1, length(identity)-1)"]] as const) {
    await run(sql); assert.match((await kb.verifyIntegrity()).join(), /^(references|identity) of /, sql); await run(back); assert.deepEqual(await kb.verifyIntegrity(), []);
  }
  await kb.close();
});

test("a store that an older release opened and never wrote to passes after this one writes", async () => {
  const fresh = await Akb.open(sqlite(":memory:")), d = await plain(fresh), s = d.tables.akb_schema![0]!; await fresh.close();
  s.digest = [...PAST_CORES].at(-1)!; s.body = String(s.body).replace(/"version":"[\d.]+"/, '"version":"1.3.0"');
  const kb = await Akb.restore(sqlite(":memory:"), d);
  await kb.submit(olivia, { reason: "r", ops: [fact("a.count", 1)] });
  assert.deepEqual([await kb.verifyIntegrity(), await kb.verifyChanges()], [[], []]);
  // The digest of an old core on a schema that is not the core would switch its rules off.
  await kb.setSchema(olivia, { akb: "1.0", name: "shop", version: "1.0.0", extends: "akb-core" });
  const own = await plain(kb); own.tables.akb_schema![1]!.digest = s.digest!;
  assert.match((await problems(own)).join(), /schema 2/); await kb.close();
});
