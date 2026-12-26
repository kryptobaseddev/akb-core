// Times the common operations on SQLite. Usage: npm run bench -- [entries, 5000 or more]
import { performance } from "node:perf_hooks";
import { mkdtempSync, rmSync, statSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { Akb, sqlite, type Actor, type Op } from "../src/index.ts";
const N = Number(process.argv[2] ?? 20000);
const dir = mkdtempSync(join(tmpdir(), "akbb-")), db = join(dir, "k.db");
const kb = await Akb.open(sqlite(db));
const owner: Actor = { id: "o", kind: "human", roles: ["owner"], audience: "restricted", spaces: ["main"] };
const agent: Actor = { id: "a", kind: "agent", audience: "internal", spaces: ["main"] };
const W = "parcel courier refund invoice sample storage freezer label customer order account billing carton pallet warranty discount voucher shipment address phone export licence audit supplier contract payroll holiday roster training safety incident recall batch purity solvent reagent column vial pipette centrifuge".split(" ");
let s = 42; const r = (n: number) => (s = (s * 48271) % 2147483647) % n, w = () => W[r(W.length)];
const uniq = (i: number) => String(i).split("").map((c: any) => "bcdfghjklm"[c]).join("") + "x";
const ops: Op[] = []; for (let i = 0; i < N; i++) ops.push(i % 4 ? { op: "create", key: "topic." + w() + "." + uniq(i), kind: "qa", title: w() + " " + w() + " " + uniq(i), audience: i % 3 ? "internal" : "public", data: { question: "How does the " + w() + " " + w() + " work for " + uniq(i) + "?", answer: "The policy for " + w() + " and " + w() + " is to " + w() + " the " + w() + " before the " + w() + "." } } : { op: "create", key: "fact." + w() + "." + uniq(i), kind: "fact", title: w() + " " + uniq(i), audience: "public", data: { value: i, unit: "days", subject: w() + " " + uniq(i), attribute: w() } });
const out: Record<string, number> = {}; let t = performance.now();
for (let i = 0; i < N; i += 1000) await kb.submit(owner, { ops: ops.slice(i, i + 1000), reason: "load" });
out["load_all_ms"] = performance.now() - t;
t = performance.now(); await kb.search(owner, "parcel"); out["first_search_ms"] = performance.now() - t;
await kb.get(agent, ops[5]!.key); await kb.get(agent, ops[5]!.key);
async function med(name: string, n: number, f: (i: number) => Promise<unknown>) { const a: number[] = []; for (let i = 0; i < n; i++) { const t = performance.now(); await f(i); a.push(performance.now() - t); } a.sort((x, y) => x - y); out[name] = a[n >> 1]!; out[name + "_p95"] = a[Math.floor(n * .95)]!; }
await med("get", 2000, (i) => kb.get(agent, ops[(i * 7) % N]!.key));
await med("search_common", 40, (i) => kb.search(agent, "how does the " + W[i % W.length] + " policy work"));
await med("search_rare", 40, (i) => kb.search(agent, uniq(i * 31 + 1)));
await med("search_typo", 40, (i) => { const x = W[i % W.length]!; return kb.search(agent, x.slice(0, 2) + x[3]! + x[2]! + x.slice(4)); });
await med("context", 40, (i) => kb.context(agent, { query: W[i % W.length] + " " + W[(i + 3) % W.length] }));
await med("list_prefix", 20, (i) => kb.list(agent, { prefix: "fact." + W[i % W.length] }));
await med("check", 100, (i) => kb.check(agent, { citations: [ops[i * 3]!.key + "@1"], reference: "m" }));
await med("update", 100, (i) => kb.submit(owner, { ops: [{ op: "update", key: ops[i * 4]!.key, base: 1, set: { data: { value: -i } } }], reason: "u" }));
{ const t = performance.now(); await Promise.all(Array.from({ length: 640 }, (_, i) => kb.submit(owner, { ops: [{ op: "update", key: ops[i * 4 + 2000]!.key, base: 1, set: { data: { value: -i } } }], reason: "u" }))); out.update_each_of_640_at_once = (performance.now() - t) / 640; }
t = performance.now(); await kb.worklist(agent); out.worklist_first = performance.now() - t;
{ const a: number[] = []; for (let i = 0; i < 20; i++) { await kb.submit(owner, { ops: [{ op: "update", key: ops[i * 4 + 800]!.key, base: 1, set: { data: { value: -i } } }], reason: "u" }); await kb.get(agent, ops[5]!.key); t = performance.now(); await kb.worklist(agent); a.push(performance.now() - t); } out.worklist_after_a_change = a.sort((x, y) => x - y)[10]!; }
t = performance.now(); const bad = await kb.verifyIntegrity(); out.verify = performance.now() - t; if (bad.length) throw new Error("integrity");
await kb.submit(owner, { ops: [{ op: "update", key: ops[1000]!.key, base: 1, set: { data: { value: -1 } } }], reason: "u" });
t = performance.now(); if ((await kb.verifyChanges()).length) throw new Error("integrity"); out.verify_after_a_change = performance.now() - t;
out.db_mb = statSync(db).size / 1e6; out.rss_mb = process.memoryUsage().rss / 1e6;
await kb.close(); rmSync(dir, { recursive: true, force: true }); console.table(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, Number(v.toFixed(3))])));
