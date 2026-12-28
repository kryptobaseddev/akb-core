// Driven by host-memory.ts on a closed synthetic export. A checkpoint on one immutable
// handle says nothing about a changing file, another export, search or concurrent writes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { Actor, Entry } from "../src/engine-file.ts";
import type { HostKinds } from "../test/fixtures/host-memory.ts";

type Trial = { path: string; now: number; worker: Actor; loader: Actor; keys: string[]; hidden: string; missing: string };
type Metrics = Record<string, number>;
type Sample = { metrics: Metrics; entries: Entry[] };

/** Each child starts with no AKB in memory. Startup includes Node and loading the bundled engine. */
async function sample({ path, now, worker, loader, keys, hidden, missing }: Trial, fixed: boolean): Promise<Sample> {
  const { sqlite, Akb }: typeof import("../src/engine-file.ts") = await import(new URL("../dist/engine-file.js", import.meta.url).href);
  const start = performance.now();
  const driver = sqlite(path, { shipped: true }), read = driver.read;
  // Count rows crossing the engine's SQL boundary, excluding the driver's own PRAGMAs.
  let rows = 0;
  driver.read = (fn) => read((db) => fn({ ...db, all: async (q, p) => {
    const result = await db.all(q, p);
    rows += result.length;
    return result;
  } }));
  const kb = await Akb.open<HostKinds>(driver, { clock: () => new Date(now) });
  try {
    const opened = performance.now(), openRows = rows;
    const opts = fixed ? { known: (await kb.checkpoint())?.seq ?? 0 } : {};
    const ready = performance.now(), before = rows;
    const metrics: Metrics = { startup_ms: start, open_ms: opened - start, open_rows: openRows,
      checkpoint_ms: fixed ? ready - opened : 0, checkpoint_rows: before - openRows };
    const entries: Entry[] = [];
    for (const key of keys) {
      const n = entries.length + 1, prior = rows, t = performance.now();
      const entry = await kb.get(worker, key, opts);
      const done = performance.now();
      assert(entry);
      entries.push(entry);
      if ([1, 2, 3, 10].includes(n)) {
        metrics["get" + n + "_ms"] = done - t;
        metrics["get" + n + "_rows"] = rows - prior;
      }
      if (n === 2 || n === 10) {
        metrics["reads" + n + "_ms"] = done - ready;
        metrics["reads" + n + "_rows"] = rows - before;
        metrics["start_to_" + n + "_ms"] = done;
      }
    }
    metrics.peak_MiB = process.resourceUsage().maxRSS / 1024;
    // Controls after the timed reads. Establish that one key is actually present.
    assert.equal(await kb.get(worker, hidden, opts), null);
    assert.equal(await kb.get(worker, missing, opts), null);
    assert.equal((await kb.get(loader, hidden, opts))?.key, hidden);
    assert.equal(await kb.get(loader, missing, opts), null);
    return { metrics, entries };
  } finally { await kb.close(); }
}

if (process.argv[2] === "--sample") console.log(JSON.stringify(await sample(JSON.parse(process.argv[3]!), process.argv[4] === "fixed")));

export async function measure(source: string, path: string, worker: Actor, loader: Actor, space: string, keyOf: (n: number) => string) {
  // The integrity sweep also warms the filesystem. Neither scan runs in a reader process.
  execFileSync("python3", [fileURLToPath(new URL("./storage.py", import.meta.url)), source, path], { stdio: "inherit" });
  const notes = [1, 2, 4, 5, 6, 8, 10, 11, 12, 13], keys = notes.map(keyOf);
  const trial: Trial = { path, now: Date.now(), worker, loader: { ...loader, spaces: [space] }, keys, hidden: keyOf(3), missing: keyOf(-1) };
  const db = new DatabaseSync(source, { readOnly: true });
  const note = db.prepare("SELECT title, body FROM demo_notes WHERE id=?");
  const texts = notes.map((i) => { const row = note.get("n" + i)!; return row.title + "\n\n" + row.body; });
  db.close();
  const runs = { default: [] as Metrics[], fixed: [] as Metrics[] };
  let reference: Entry[] | undefined;
  for (const mode of ["default", "fixed", "fixed", "default", "default", "fixed"] as const) {
    const { metrics, entries }: Sample = JSON.parse(execFileSync(process.execPath,
      ["--no-warnings", import.meta.filename, "--sample", JSON.stringify(trial), mode], { encoding: "utf8" }));
    assert.equal(entries.length, keys.length);
    entries.forEach((entry, i) => {
      assert.equal(entry.key, keys[i]);
      assert.equal(entry.data.text, texts[i]);
      assert.equal(entry.citation, space + "/" + keys[i] + "@1");
      assert.deepEqual(entry.citations, [entry.citation]);
    });
    reference ??= entries;
    assert.deepEqual(entries, reference);
    runs[mode].push(metrics);
  }
  console.log("All 6 readers agree on ten full entries, source texts, citations, hidden and missing controls.");
  for (const [mode, samples] of Object.entries(runs)) {
    const median: Metrics = {};
    for (const name of Object.keys(samples[0]!)) median[name] = +samples.map((m) => m[name]!).sort((a, b) => a - b)[1]!.toFixed(3);
    console.log(JSON.stringify({ mode, samples: samples.length, median, max_peak_MiB: Math.max(...samples.map((m) => m.peak_MiB!)) }));
  }
}
