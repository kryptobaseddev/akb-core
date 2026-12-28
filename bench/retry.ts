// What it costs to send the same import again: `node --no-warnings bench/retry.ts [records]`.
// One entry per change set, as importRecords makes them, in an SQLite file. All text is made up.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Akb, importRecords, sqlite, type Actor, type MigrationRecord } from "../src/index.ts";

const n = Number(process.argv[2] ?? 4000), BATCH = 250, dir = mkdtempSync(join(tmpdir(), "akb-retry-"));
const actor: Actor = { id: "bench", kind: "system", audience: "restricted" };
const letters = (i: number) => String(i).replace(/\d/g, (d) => "abcdefghij"[Number(d)]!);
const records = Array.from({ length: n }, (_, i): MigrationRecord => ({ id: `row-${i}`, date: "2026-01-01", sources: [{ type: "system", ref: `row-${i}` }],
  entry: { kind: "article", key: `note.x${letters(i)}`, title: `Note ${letters(i)}`, data: { body: `What was noted under ${letters(i)}` } } }));
const kb = await Akb.open(sqlite(join(dir, "kb.db")));
const pass = async () => {
  const start = performance.now();
  let repeated = 0;
  for (let i = 0; i < n; i += BATCH) {
    const part = records.slice(i, i + BATCH), first = await importRecords(kb, actor, `part-${i}`, part);
    const done = first.results ? first : await importRecords(kb, actor, `part-${i}`, part, { apply: first.digest });
    repeated += done.results!.filter((r) => r.repeated).length;
  }
  return { ms: Math.round(performance.now() - start), repeated };
};
try { console.log(JSON.stringify({ node: process.version, records: n, first: await pass(), again: await pass() })); }
finally { await kb.close(); rmSync(dir, { recursive: true, force: true }); }
