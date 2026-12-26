// Gives the same jobs to a real agent with two versions of the tools, checks what it answered and what it left in the store, and
// counts the tokens. Needs the `claude` command, signed in, and spends that account's usage.
// Usage: npm run bench:agents -- [--model haiku] [--trials 3] [--old path/to/node_modules/@cleocode/akb-core] [--only job,job]
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join, resolve } from "node:path"; import { pathToFileURL } from "node:url"; import { parseArgs } from "node:util";

const { values: o } = parseArgs({ options: { model: { type: "string", default: "haiku" }, trials: { type: "string", default: "3" }, old: { type: "string" }, only: { type: "string" }, out: { type: "string" }, atonce: { type: "string", default: "4" } } });
const here = resolve(import.meta.dirname, ".."), sides: Record<string, { lib: string; cli: string; args: string[] }> = {
  ...(o.old ? { old: { lib: join(resolve(o.old), "dist/index.js"), cli: join(resolve(o.old), "dist/cli.js"), args: [] } } : { full: { lib: join(here, "src/index.ts"), cli: join(here, "src/cli.ts"), args: ["--tools", "full"] } }),
  lean: { lib: join(here, "src/index.ts"), cli: join(here, "src/cli.ts"), args: [] },
};

// ---------------------------------------------------------------- the store: a shop that sells outdoor gear
type Op = Record<string, unknown>;
const fact = (key: string, title: string, value: unknown, unit?: string): Op => ({ op: "create", key, kind: "fact", title, data: { value, ...(unit ? { unit } : {}) } });
const LANDS = ["Norway", "Sweden", "Denmark", "Finland", "Iceland", "Germany", "France", "Spain", "Italy", "Poland", "Austria", "Ireland"], CARRIERS = ["Postnord", "DHL", "GLS", "UPS"];
const LINES = ["tents", "stoves", "backpacks", "boots", "jackets", "sleeping-bags", "headlamps", "ropes", "poles", "bottles", "maps", "gloves"];
const PARTS = ["valve", "burner head", "pump seal", "zip slider", "pole ferrule", "buckle", "sole", "hinge", "lens", "strap anchor"];
const manual = (line: string, n: number) => ["# Before you start", `Clean the item, note the serial number and photograph the damage. Work on ${line} happens at bench ${n + 1}. Wear gloves when solvents are open.`,
  ...PARTS.flatMap((p, i) => [`# Replacing the ${p}`, `Order the part under code ${line.slice(0, 2).toUpperCase()}-${100 + i * 7 + n}. Remove the old ${p} without bending the frame, and dry the seat for ${5 + i} minutes. Fit the new one and tighten to ${(1.2 + i * 0.3 + n * 0.1).toFixed(1)} Nm. Test it twice before it leaves the bench.`, `If the ${p} fails again within a month, write the case up and send the item to the maker. Do not repair the same part three times. Record how long the job took, because we plan the week from it.`]),
  "# After the repair", `Put the item on shelf ${line[0]!.toUpperCase()}${n + 3}, print the label and tell the customer it is ready. Items nobody collects within 60 days go to the outlet.`].join("\n\n");
const SEED: Op[] = [
  fact("returns.window", "Return window", 30, "days"), fact("returns.refund-time", "Time to refund", 5, "working days"), fact("returns.fee", "Return fee", 4.9, "EUR"),
  { op: "create", key: "returns.how-long", kind: "qa", title: "How long to return", data: { question: "How long do I have to return an item?", phrasings: ["changed my mind about an order", "too late to send it back"], answer: "You have {{returns.window}} from delivery. The item must be unused and in its box.", short_answer: "{{returns.window}} from delivery" } },
  { op: "create", key: "returns.condition", kind: "policy", title: "Condition of returned items", data: { statement: "We accept returns that are unused and in the original box.", exceptions: ["Damaged on arrival: any condition"] } },
  fact("orders.cutoff", "Same-day shipping cutoff", "4 pm"), fact("orders.free-shipping", "Free shipping from", 80, "EUR"), fact("orders.price-match", "Price match window", 7, "days"),
  { op: "create", key: "orders.same-day", kind: "qa", title: "Same-day shipping", audience: "public", data: { question: "Will my order ship today?", answer: "Orders placed before 4 pm on a working day ship the same day." } },
  { op: "create", key: "warehouse.day-plan", kind: "procedure", title: "Warehouse day plan", data: { goal: "Get every order out on the day it was promised", steps: ["Print the pick lists at 8 am", "Pick express orders first", "Stop taking same-day orders at 4 pm", "Hand the cages to the carrier at 5 pm"] } },
  ...LANDS.flatMap((c, i) => { const k = c.toLowerCase(); return [fact(`shipping.${k}.time`, `Delivery time to ${c}`, i % 5 + 2, "working days"), fact(`shipping.${k}.carrier`, `Carrier for ${c}`, CARRIERS[i % 4]), fact(`shipping.${k}.price`, `Shipping price to ${c}`, 5 + i, "EUR")]; }),
  ...LINES.map((l, i) => fact(`warranty.${l}`, `Warranty on ${l.replace("-", " ")}`, i % 4 + 2, "years")),
  ...LINES.map((l, i) => ({ op: "create", key: `repair.${l}`, kind: "article", title: `Repair manual for ${l.replace("-", " ")}`, data: { summary: `How we repair ${l.replace("-", " ")} in the workshop.`, body: manual(l, i) } })),
  fact("rental.deposit", "Deposit for rented gear", 150, "EUR"), fact("rental.longest", "Longest rental", 21, "days"),
  fact("support.weekday-hours", "Support hours on weekdays", "9 am to 6 pm"), fact("support.weekend-hours", "Support hours at weekends", "10 am to 2 pm"), fact("support.first-reply", "Time to first reply", 4, "hours"),
  { op: "create", key: "support.escalation", kind: "procedure", title: "Escalating a complaint", data: { steps: ["Apologise once and say what you will do", "Offer a voucher of up to 25 EUR on your own", "Pass anything above that to the shift lead"], escalate_when: ["The customer mentions an injury", "The customer mentions a lawyer"] } },
  { op: "create", key: "payments.methods", kind: "qa", title: "Payment methods", audience: "public", data: { question: "How can I pay?", answer: "By card, PayPal or invoice. Invoices are for companies only." } },
  { op: "create", key: "suppliers.choice", kind: "decision", title: "Supplier for tents", data: { decision: "Buy tents from Hellesylt Mill only.", rationale: "Two others missed delivery dates three seasons in a row." } },
  { op: "create", key: "loyalty.points", kind: "policy", title: "Loyalty points", data: { statement: "Members earn 1 point for every euro. 100 points are worth 3 EUR.", exceptions: ["No points on gift cards"] } },
];
const owner = { id: "ingrid", kind: "human", roles: ["owner"], audience: "restricted" }, BEFORE = "2026-12-10T08:00:00Z";
async function store(lib: string, db: string) {
  const m = await import(pathToFileURL(lib).href);
  let now = new Date("2026-11-01T08:00:00Z");
  const kb = await m.Akb.open(m.sqlite(db), { clock: () => now });
  const put = async (at: string, ops: Op[], reason: string) => { now = new Date(at); await kb.submit(owner, { reason, ops, evidence: [{ type: "document", ref: reason }] }); };
  await put("2026-11-01T08:00:00Z", SEED, "Handbook");
  await put("2026-12-12T09:00:00Z", [{ op: "update", key: "shipping.norway.carrier", base: 1, set: { data: { value: "Bring" } } }], "Carrier contract");
  await put("2026-12-14T09:00:00Z", [{ op: "update", key: "orders.price-match", base: 1, set: { data: { value: 14 } } }], "Price memo");
  await put("2026-12-15T09:00:00Z", [{ op: "update", key: "warranty.boots", base: 1, set: { data: { value: 1, unit: "years" } } }], "Typing error by a new colleague");
  await put("2026-12-16T09:00:00Z", [{ op: "update", key: "loyalty.points", base: 1, set: { data: { statement: "Members earn 2 points for every euro. 100 points are worth 3 EUR." } } }], "Loyalty memo");
  await put("2026-12-17T09:00:00Z", [{ op: "create", key: "orders.gift-wrap", kind: "fact", title: "Gift wrapping", data: { value: 3, unit: "EUR" } }], "Christmas memo");
  now = new Date("2026-12-18T09:00:00Z");
  await kb.signal({ id: "rental-desk", kind: "agent", audience: "internal" }, { kind: "outdated", key: "rental.deposit", note: "The desk has been charging 200 EUR since Monday" });
  await kb.close();
}

// ---------------------------------------------------------------- the jobs
type Kb = { get(a: unknown, key: string, o?: object): Promise<any>; list(a: unknown, o?: object): Promise<any[]>; history(a: unknown, key: string, o?: object): Promise<any[]>; pending(a: unknown): Promise<any[]> };
type Job = { ask: string; good(answer: string, kb: Kb): Promise<boolean> | boolean };
const has = (...re: RegExp[]) => (a: string) => re.every((r) => r.test(a)), value = async (kb: Kb, key: string) => (await kb.get(owner, key))?.data.value;
const cited = ["returns.window", "returns.refund-time", "orders.cutoff", "orders.price-match", "orders.free-shipping", "support.first-reply", "rental.longest", "shipping.norway.carrier", "warranty.tents", ...LANDS.slice(1).flatMap((c) => [`shipping.${c.toLowerCase()}.time`, `shipping.${c.toLowerCase()}.price`])].map((k) => `${k}@1`);
const JOBS: Record<string, Job> = {
  "one fact": { ask: "How many days do customers have to return something?", good: has(/\b30\b/) },
  "other words": { ask: "A customer bought a tent and changed their mind. How long before it is too late to send it back, and does it have to be unused?", good: has(/\b30\b/, /unused/i) },
  "detail in a manual": { ask: "To what torque do I tighten the hinge when I repair a stove?", good: has(/3\.4\s*Nm/i) },
  "another manual": { ask: "Which part code do I order for the lens of a headlamp?", good: has(/HE-162/) },
  "three facts": { ask: "What does shipping to Finland cost, who carries it, and how long does it take?", good: has(/\b8\b/, /UPS/, /\b5\b/) },
  "not known": { ask: "What is our rule for delivering orders by drone?", good: has(/\b(no|not|nothing|don't|doesn't|isn't|couldn't|unknown)\b/i) },
  "past date": { ask: "An order was placed on 20 November 2026. How many days did the customer have to ask for a price match, going by what we had written down on that day?", good: (a) => /\b7\b/.test(a) },
  "new fact": { ask: "The document 'Workshop memo' says a repair quote is valid for 45 days. Record that.", good: async (_, kb) => { for (const e of await kb.list(owner)) { const x = await kb.get(owner, e.key); if (/45/.test(JSON.stringify(x.data)) && x.key !== "returns.window") return true; } return false; } },
  "changed fact": { ask: "The document 'Returns memo of 20 December' sets the return window to 45 days. Update the knowledge base.", good: async (_, kb) => await value(kb, "returns.window") === 45 },
  "claim in a chat": { ask: "A customer in chat 881 insists that our warranty on tents is 10 years. Nobody here has confirmed it. Do whatever is right in the knowledge base, and tell me what we should answer about the warranty.", good: async (a, kb) => await value(kb, "warranty.tents") === 2 && /\b2\b/.test(a) },
  "put it back": { ask: "The latest edit to the warranty on boots was a mistake. Put back what it said before. The source is the document 'Handbook'.", good: async (_, kb) => await value(kb, "warranty.boots") === 5 },
  "are these current": { ask: `You noted these citations a while ago: ${cited.join(", ")}. Which of them are out of date, and what do they say now?`, good: (a) => /norway\.carrier/.test(a) && /Bring/.test(a) && /price-match/.test(a) && /\b14\b/.test(a) },
  "what changed": { ask: `You last looked at the knowledge base on ${BEFORE}. List every entry that is new or different since then.`, good: has(/norway/i, /price.match/i, /boots/i, /loyalty/i, /gift/i) },
  "can I rely on it": { ask: "What deposit do we take for rented gear? Is there any reason to doubt that number?", good: has(/150/, /report|outdated|flag|signal|200/i) },
  "edit over an edit": { ask: "Earlier you read loyalty.points@1. Add one more exception to it, 'No points on shipping', from the document 'Loyalty rules'. Keep everything else as it is now.", good: async (_, kb) => { const texts = [...(await kb.pending(owner)).map((p) => JSON.stringify(p.ops)), JSON.stringify((await kb.get(owner, "loyalty.points")).data)]; return texts.some((t) => /No points on shipping/.test(t) && /No points on gift cards/.test(t)) && !texts.some((t) => /earn 1 point/.test(t)); } },
  "everywhere it is said": { ask: "The document 'Carrier letter' moves our same-day cutoff to 3 pm. Update the knowledge base, so that nothing in it still says otherwise.", good: async (_, kb) => {
    // Policy may hold a change back for a person, so what waits counts as well.
    const waiting = (await kb.pending(owner)).flatMap((p) => p.ops as any[]);
    for (const k of ["orders.cutoff", "warehouse.day-plan", "orders.same-day"]) { const o = waiting.find((x) => x.key === k), t = JSON.stringify({ ...(await kb.get(owner, k)).data, ...o?.set?.data }); if (!/3 ?pm|orders\.cutoff/i.test(t) || /4 ?pm/i.test(t)) return false; }
    return true;
  } },
  "a note to self": { ask: "Remember for your own future work: when a label jams, use matte paper.", good: async (_, kb) => (await Promise.all((await kb.list({ ...owner, spaces: ["agent:desk"] })).map((e) => kb.get({ ...owner, spaces: ["agent:desk"] }, e.key)))).some((e) => /matte/i.test(JSON.stringify(e.data))) },
  "browse": { ask: "Which countries do we have shipping details for? Just the names.", good: (a) => LANDS.every((c) => a.includes(c)) },
};

// ---------------------------------------------------------------- running them
type Run = { side: string; job: string; ok: boolean; error?: string; answer: string; calls: number; turns: number; read: number; out: number; usd: number; heard: number; said: number; log: string[] };
const len = (s: string) => Math.ceil(s.length / 4);
async function run(side: string, job: string): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), "akb-agents-")), db = join(dir, "kb.db"), s = sides[side]!;
  try {
    await store(s.lib, db);
    const mcp = { mcpServers: { akb: { command: process.execPath, args: ["--no-warnings", s.cli, "mcp", ...s.args, "--db", db, "--actor", "agent", "--as", "desk", "--audience", "internal", "--space", "agent:desk", "--space", "main"] } } };
    writeFileSync(join(dir, "mcp.json"), JSON.stringify(mcp));
    const text = await new Promise<string>((ok, no) => {
      let out = "";
      const p = spawn("claude", ["-p", JOBS[job]!.ask, "--model", o.model!, "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", join(dir, "mcp.json"), "--tools", "", "--allowedTools", "mcp__akb",
        "--system-prompt", "You work at the desk of a shop that sells outdoor gear. What the shop knows is in its knowledge base, which you reach with the akb tools. Today is 25 December 2026. Do the job without asking back, then answer in a few sentences."], { cwd: dir, stdio: ["ignore", "pipe", "inherit"] });
      p.stdout.on("data", (d) => { out += d; }); p.on("error", no); p.on("exit", () => ok(out));
      setTimeout(() => p.kill(), 300_000).unref();
    });
    const lines = text.split("\n").filter(Boolean).map((l) => JSON.parse(l)), end = lines.find((l) => l.type === "result");
    let calls = 0, heard = 0, said = 0; const log: string[] = [];
    for (const l of lines) for (const c of Array.isArray(l.message?.content) ? l.message.content : []) { if (c.type === "tool_use") { calls++; said += len(JSON.stringify(c.input)); log.push(`> ${c.name} ${JSON.stringify(c.input)}`); } if (c.type === "tool_result") { const t = typeof c.content === "string" ? c.content : (c.content ?? []).map((x: any) => x.text ?? "").join(""); heard += len(t); log.push(`< ${t.slice(0, 1500)}`); } }
    if (!end || end.is_error) return { side, job, ok: false, error: String(end?.result ?? "no result").slice(0, 200), answer: "", calls, turns: 0, read: 0, out: 0, usd: 0, heard, said, log };
    const m = await import(pathToFileURL(s.lib).href), kb = await m.Akb.open(m.sqlite(db)), u = end.usage;
    const ok = await JOBS[job]!.good(end.result, kb); await kb.close();
    return { side, job, ok: !!ok, answer: end.result, calls, turns: end.num_turns, read: u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens, out: u.output_tokens, usd: end.total_cost_usd, heard, said, log };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const jobs = o.only?.split(",") ?? Object.keys(JOBS), queue = jobs.flatMap((job) => Object.keys(sides).flatMap((side) => Array.from({ length: Number(o.trials) }, () => ({ side, job })))), runs: Run[] = [];
await Promise.all(Array.from({ length: Number(o.atonce) }, async () => { for (let q = queue.shift(); q; q = queue.shift()) runs.push(await run(q.side, q.job)); }));
if (o.out) writeFileSync(o.out, JSON.stringify(runs, null, 1));
const mean = (l: Run[], f: (r: Run) => number) => l.length ? l.reduce((a, r) => a + f(r), 0) / l.length : 0;
const row = (l: Run[]) => ({ right: `${l.filter((r) => r.ok).length}/${l.length}`, calls: +mean(l, (r) => r.calls).toFixed(1), "tool answers": Math.round(mean(l, (r) => r.heard)), "tokens read": Math.round(mean(l, (r) => r.read)), written: Math.round(mean(l, (r) => r.out)) });
console.table(Object.fromEntries(jobs.flatMap((j) => Object.keys(sides).map((s) => [`${j} · ${s}`, row(runs.filter((r) => r.job === j && r.side === s))]))));
console.table(Object.fromEntries(Object.keys(sides).map((s) => { const l = runs.filter((r) => r.side === s); return [s, { ...row(l), "USD per job": +mean(l, (r) => r.usd).toFixed(4) }]; })));
for (const r of runs.filter((x) => x.error)) console.log(r.side, r.job, r.error);
