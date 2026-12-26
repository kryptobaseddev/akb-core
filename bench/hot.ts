// Which part of the code each operation spends its time in, on SQLite: look here before making anything faster. Usage: node bench/hot.ts [entries] [--profile]
// Without --profile it only times. The shares come from V8's sampling profiler.
import { spawnSync } from "node:child_process";
import type { Profiler, Runtime } from "node:inspector"; import { Session } from "node:inspector/promises";
import { mkdtempSync, rmSync } from "node:fs"; import { tmpdir } from "node:os"; import { basename, join } from "node:path";
import { Akb, sqlite, type Actor, type Op } from "../src/index.ts";

const args = process.argv.slice(2), profiled = args.includes("--profile"), existing = args.includes("--open") ? args[args.indexOf("--open") + 1] : undefined, N = Number(args.find((a) => /^\d+$/.test(a)) ?? 5000);
const owner: Actor = { id: "o", kind: "human", roles: ["owner"], audience: "restricted", spaces: ["main"] };
const agent: Actor = { id: "a", kind: "agent", audience: "internal", spaces: ["main"] };
const W = "parcel courier refund invoice sample storage freezer label customer order account billing carton pallet warranty discount voucher shipment address phone export licence audit supplier contract payroll holiday roster training safety incident recall batch purity solvent reagent column vial pipette centrifuge".split(" ");
/** The same entries as bench/speed.ts, so the numbers compare. */
function entries(n: number): Op[] {
  let s = 42; const w = () => W[(s = (s * 48271) % 2147483647) % W.length]!, out: Op[] = [];
  for (let i = 0; i < n; i++) out.push(i % 4 ? { op: "create", key: `topic.${w()}.${uniq(i)}`, kind: "qa", title: `${w()} ${w()} ${uniq(i)}`, audience: i % 3 ? "internal" : "public", data: { question: `How does the ${w()} ${w()} work for ${uniq(i)}?`, answer: `The policy for ${w()} and ${w()} is to ${w()} the ${w()} before the ${w()}.` } }
    : { op: "create", key: `fact.${w()}.${uniq(i)}`, kind: "fact", title: `${w()} ${uniq(i)}`, audience: "public", data: { value: i, unit: "days", subject: `${w()} ${uniq(i)}`, attribute: w() } });
  return out;
}
const uniq = (i: number) => String(i).split("").map((c) => "bcdfghjklm"[Number(c)]).join("") + "x";

/** The hot spot a frame belongs to by itself, or nothing when it only helps its caller. */
function spot(f: Runtime.CallFrame): string | undefined {
  const { functionName: name, url } = f, file = basename(url);
  if (name === "(garbage collector)") return "garbage collection";
  if (name === "(program)") return "outside JavaScript";
  if (url.startsWith("wasm:")) return "kernel (Rust)";
  if (/[/]zod[/]/.test(url)) return "zod checks";
  if (/[/]ajv/.test(url) || (!url && /^validate\d/.test(name))) return "ajv checks";
  if (!url) return name === "exec" ? "SQLite begin and commit" : ["all", "prepare", "get", "run"].includes(name) ? "SQLite queries" : name === "structuredClone" ? "copying answers" : undefined;
  if (url.startsWith("node:")) return /crypto/.test(url) ? "SHA-256 and random" : undefined;
  if (file === "driver.ts") return "SQLite queries";
  if (file === "kernel.ts") return "text into the kernel";
  if (file === "triggers.ts") return "triggers";
  if (file === "util.ts") return name === "canonical" || name === "revisionText" ? "canonical text" : name === "tidy" || name === "walk" ? "tidy" : name === "sha256" || name === "salt" || name === "random" ? "SHA-256 and random" : `util ${name}`;
  if (name === "parsed") return "JSON.parse";
  if (name === "stored") return "JSON.stringify";
  return /[/](src|bench)[/]/.test(url) ? `${file.replace(".ts", "")} ${name || "(callback)"}` : undefined;
}
function shares(p: Profiler.Profile): [string, number][] {
  const byId = new Map(p.nodes.map((n) => [n.id, n])), up = new Map(p.nodes.flatMap((n) => (n.children ?? []).map((c): [number, number] => [c, n.id]))), at = new Map<number, string>(), sum = new Map<string, number>();
  const of = (id: number): string => { let s = at.get(id); if (s === undefined) { const n = byId.get(id)!, above = up.get(id); at.set(id, s = spot(n.callFrame) ?? (above === undefined ? "other" : of(above))); } return s; };
  let all = 0;
  // Starting and stopping the profiler shows up as time of `phase`, which does nothing else.
  p.samples!.forEach((id, i) => { if (byId.get(id)!.callFrame.functionName === "(idle)" || of(id) === "hot phase") return; const t = p.timeDeltas![i]!; all += t; sum.set(of(id), (sum.get(of(id)) ?? 0) + t); });
  return [...sum].map(([k, t]): [string, number] => [k, t / all]).sort((a, b) => b[1] - a[1]);
}

const out: Record<string, { ms: number; cpu: number; shares?: [string, number][] }> = {};
const session = new Session();
if (profiled) { session.connect(); await session.post("Profiler.enable"); await session.post("Profiler.setSamplingInterval", { interval: 100 }); }
/** Runs something `n` times. The time is of one run, on average. */
async function phase(name: string, n: number, f: (i: number) => Promise<unknown>) {
  if (profiled) await session.post("Profiler.start");
  const used = process.cpuUsage(), t = performance.now();
  for (let i = 0; i < n; i++) await f(i);
  const ms = (performance.now() - t) / n, { user, system } = process.cpuUsage(used);
  out[name] = { ms, cpu: (user + system) / 1000 / n, ...(profiled ? { shares: shares((await session.post("Profiler.stop")).profile) } : {}) };
}

if (existing) {
  // A program that has just started, which is when a store is opened.
  let kb!: Akb;
  await phase("open an existing store, first answer", 1, async () => { kb = await Akb.open(sqlite(existing)); await kb.warm(); await kb.search(agent, "parcel"); });
  await kb.close();
  await phase("open it again, same process", 5, async () => { const k = await Akb.open(sqlite(existing)); await k.warm(); await k.close(); });
  console.log(JSON.stringify(out));
} else {
  const dir = mkdtempSync(join(tmpdir(), "akb-hot-")), path = join(dir, "k.db"), ops = entries(N), kb = await Akb.open(sqlite(path)), word = (i: number) => W[i % W.length]!;
  const facts = ops.filter((_, i) => i % 4 === 0).map((o) => o.key), change = (i: number) => kb.submit(owner, { ops: [{ op: "update", key: facts[i]!, base: 1, set: { data: { value: -i } } }], reason: "u" });
  await phase("load, 1,000 at a time", N / 1000, (i) => kb.submit(owner, { ops: ops.slice(i * 1000, i * 1000 + 1000), reason: "load" }));
  await kb.warm(); await kb.search(owner, "parcel");
  await phase("get", 5000, (i) => kb.get(agent, ops[(i * 7) % N]!.key));
  await phase("search, common words", 200, (i) => kb.search(agent, `how does the ${word(i)} policy work`));
  await phase("search, rare word", 200, (i) => kb.search(agent, uniq(i * 23 + 1)));
  await phase("search, misspelt", 200, (i) => { const x = word(i); return kb.search(agent, x.slice(0, 2) + x[3]! + x[2]! + x.slice(4)); });
  await phase("context", 200, (i) => kb.context(agent, { query: `${word(i)} ${word(i + 3)}` }));
  await phase("list by prefix", 200, (i) => kb.list(agent, { prefix: `fact.${word(i)}` }));
  await phase("check", 200, (i) => kb.check(agent, { citations: [`${ops[i * 3]!.key}@1`], reference: "m" }));
  await phase("update alone", 200, change);
  await phase("640 updates at once, all", 1, () => Promise.all(Array.from({ length: 640 }, (_, i) => change(i + 200))));
  await phase("worklist, first", 1, () => kb.worklist(agent));
  await phase("worklist, nothing changed", 50, () => kb.worklist(agent));
  await phase("an update, then the worklist", 50, async (i) => { await change(i + 900); await kb.worklist(agent); });
  await phase("verifyIntegrity", 3, async () => { if ((await kb.verifyIntegrity()).length) throw new Error("integrity"); });
  await kb.close();
  const child = spawnSync(process.execPath, ["--no-warnings", import.meta.filename, "--open", path, ...(profiled ? ["--profile"] : [])], { encoding: "utf8" });
  if (child.status !== 0) throw new Error(child.stderr);
  Object.assign(out, JSON.parse(child.stdout)); rmSync(dir, { recursive: true, force: true });
  if (args.includes("--json")) console.log(JSON.stringify(out));
  else for (const [name, r] of Object.entries(out)) console.log(`${name}: ${r.ms.toFixed(3)} ms, processor ${r.cpu.toFixed(3)} ms${r.shares ? `\n  ${r.shares.filter(([, s]) => s >= 0.03).map(([k, s]) => `${k} ${Math.round(s * 100)}%`).join(", ")}` : ""}`);
}
