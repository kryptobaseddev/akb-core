// Test questions asked before and after changes that are not published yet.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { Akb, AkbError, evaluate, sqlite, type Actor, type EvalCase } from "../src/index.ts";
import { DRIVERS, tmp } from "./drivers.ts";

const olivia: Actor = { id: "olivia", kind: "human", roles: ["owner"], audience: "restricted", spaces: ["main"] };
const bot: Actor = { id: "bot", kind: "agent", audience: "internal", spaces: ["main"] };
const evidence = [{ type: "document" as const, ref: "memo" }];
const code = (c: string) => (e: unknown) => e instanceof AkbError && e.code === c;
const shelf = [
  { op: "create" as const, key: "returns.window", kind: "fact" as const, title: "Return window", audience: "public", data: { value: 30, unit: "days" } },
  { op: "create" as const, key: "returns.how-long", kind: "qa" as const, title: "How long to return", audience: "public", data: { question: "How long do I have to return an item?", answer: "You have {{returns.window}} from \"delivery\"." } },
  { op: "create" as const, key: "ups.cutoff", kind: "fact" as const, title: "UPS cutoff", data: { value: "4 pm" } },
  { op: "create" as const, key: "margin.floor", kind: "fact" as const, title: "Margin floor", audience: "restricted", data: { value: "12%" } },
];
const cases: EvalCase[] = [
  { ask: "how long to return an item", expect: "returns.how-long", top: 1, says: ["30 days from \"Delivery\""] },
  { ask: "ups cutoff", expect: ["ups.cutoff"], says: ["4 PM"] },
  { ask: "ups cutoff", audience: "public", never: "ups.cutoff" },
  { ask: "margin floor", audience: "internal", never: ["margin.floor"] },
  { ask: "do you ship to Canada", expect: "shipping.canada" },
];

for (const [name, make] of Object.entries(DRIVERS)) describe(name, () => {
  test("a waiting change that breaks a case is reported with that case, and nothing is published", async () => {
    const kb = await Akb.open(await make());
    await kb.submit(olivia, { reason: "r", ops: shelf });
    const plain = await evaluate(kb, olivia, cases);
    assert.deepEqual([plain.ok, plain.passed, plain.failed, plain.changes], [false, 4, 1, []]);
    assert.deepEqual(plain.cases[4]!.why, ["shipping.canada is not there for this reader"]);

    const breaks = await kb.submit(bot, { reason: "Longer window", evidence, ops: [{ op: "update", key: "returns.window", base: 1, set: { data: { value: 45 } } }] });
    const fixes = await kb.submit(bot, { reason: "Canada", evidence, ops: [{ op: "create", key: "shipping.canada", kind: "qa", title: "Shipping to Canada", audience: "public", data: { question: "Do you ship to Canada?", answer: "Yes." } }] });
    assert.deepEqual([breaks.status, fixes.status], ["pending", "pending"]);
    const before = canon(await kb.dump()), r = await evaluate(kb, olivia, cases);
    assert.deepEqual([r.passed_before, r.passed, r.broken, r.fixed], [4, 4, 1, 1]);
    assert.deepEqual(r.changes, [{ id: breaks.id, reason: "Longer window", published: true }, { id: fixes.id, reason: "Canada", published: true }]);
    assert.equal(r.cases[0]!.broken_by, breaks.id); assert.match(r.cases[0]!.why[0]!, /does not say "30 days/);
    assert.equal(r.cases[4]!.fixed_by, fixes.id); assert.deepEqual([r.cases[4]!.before!.ranks, r.cases[4]!.ranks], [{ "shipping.canada": null }, { "shipping.canada": 1 }]);
    assert.equal(r.cases[1]!.before, undefined, "an untouched case has no before");
    assert.equal(canon(await kb.dump()), before, "the store is exactly as it was");
    assert.equal((await evaluate(kb, olivia, cases, { pending: false })).broken, 0);
    await kb.close();
  });

  test("changes not submitted yet: leaks, successors, clashes and knowledge sets", async () => {
    const kb = await Akb.open(await make());
    await kb.submit(olivia, { reason: "r", ops: shelf });
    const four = cases.slice(0, 4), before = canon(await kb.dump());
    const leak = await evaluate(kb, olivia, four, { changes: [{ reason: "Tell everyone", ops: [{ op: "update", key: "ups.cutoff", base: 1, set: { audience: "public" } }] }] });
    assert.deepEqual([leak.ok, leak.cases[2]!.broken_by, leak.cases[2]!.why], [false, "change 1", ["ups.cutoff came back as number 1"]]);
    const moved = await evaluate(kb, olivia, four, { changes: [{ reason: "Rename", ops: [{ op: "supersede", replaces: [{ key: "ups.cutoff", base: 1 }], key: "carrier.cutoff", kind: "fact", title: "UPS cutoff", data: { value: "4 pm" } }] }] });
    assert.equal(moved.ok, true, "a successor answers for the entry it replaced");
    const clash = await evaluate(kb, olivia, four, { changes: [{ reason: "Old copy", ops: [{ op: "retire", key: "ups.cutoff", base: 9 }] }, { akb: "1.0", package: { name: "more", version: "1.0.0" }, entries: [{ key: "store.hours", kind: "fact", title: "Store hours", data: { value: "9 to 5" } }] }] });
    assert.equal(clash.ok, false); assert.equal(clash.failed, 0);
    assert.match(clash.changes[0]!.why!, /^STALE_BASE/); assert.deepEqual(clash.changes[1], { id: "change 2", reason: "Import more", published: true });
    assert.equal(canon(await kb.dump()), before);
    await kb.close();
  });

  test("a rehearsal gives nobody more than they had", async () => {
    const kb = await Akb.open(await make());
    await kb.submit(olivia, { reason: "r", ops: shelf });
    const hidden = await kb.submit({ ...bot, id: "other", audience: "restricted" }, { reason: "secret plan", evidence, ops: [{ op: "update", key: "margin.floor", base: 1, set: { data: { value: "9%" } } }] });
    assert.equal(hidden.status, "pending");
    const seen = await evaluate(kb, { ...bot, kind: "human", id: "ann" }, [{ ask: "margin floor", expect: "margin.floor" }]);
    assert.doesNotMatch(JSON.stringify(seen), /secret|9%|12%/); assert.deepEqual(seen.changes, []);
    await assert.rejects(evaluate(kb, bot, [{ ask: "x", audience: "restricted", never: "a" }]), code("DENIED"));
    await assert.rejects(kb._publishRehearsal(olivia, hidden.id), code("DENIED"));
    for (const bad of [[], [{ ask: "x" }], [{ expect: "a" }], [{ ask: "x", expects: "a" }], undefined]) await assert.rejects(evaluate(kb, bot, bad as any), code("INVALID"));
    await kb.close();
  });

  test("a waiting schema change can be tried too, and meaning search sees new entries", async () => {
    const embedder = { model: "toy", embed: async (t: string[]) => t.map((s) => [/delet|remov/i.test(s) ? 1 : 0, 0.1]) };
    const kb = await Akb.open(await make(), { embedder });
    await kb.submit(olivia, { reason: "r", ops: shelf });
    const p = await kb.setSchema(bot, { akb: "1.0", name: "shop", version: "1.0.0", extends: "akb-core", kinds: { product: { description: "One product", required: ["sku"], fields: { sku: { type: "string" } } } } });
    assert.equal(p.status, "pending");
    const r = await evaluate(kb, olivia, [{ ask: "removal", expect: "mug.blue" }], { changes: [{ reason: "First product", ops: [{ op: "create", key: "mug.blue", kind: "product", title: "Cannot be deleted", data: { sku: "M1" } }] }] as any });
    assert.deepEqual([r.ok, r.changes.map((c) => c.published), r.cases[0]!.fixed_by], [true, [true, true], "change 1"]);
    assert.equal(kb.schema.kinds.has("product"), false);
    await kb.close();
  });
});
const canon = (v: unknown) => JSON.stringify(v);

test("akb eval on the command line fails a build when a case breaks", async () => {
  const d = tmp(), CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const run = (...a: string[]) => { try { return { code: 0, out: JSON.parse(execFileSync(process.execPath, ["--no-warnings", CLI, ...a], { cwd: d, encoding: "utf8", stdio: "pipe" })) }; } catch (e: any) { return { code: e.status as number, out: JSON.parse(e.stdout || e.stderr) }; } };
  const kb = await Akb.open(sqlite(join(d, "akb.db"))); await kb.submit(olivia, { reason: "r", ops: shelf }); await kb.close();
  writeFileSync(join(d, "cases.yaml"), "cases:\n  - ask: ups cutoff\n    expect: ups.cutoff\n    says: [4 pm]\n");
  writeFileSync(join(d, "change.yaml"), "reason: Later\nops:\n  - { op: update, key: ups.cutoff, base: 1, set: { data: { value: 5 pm } } }\n");
  assert.deepEqual([run("eval", "cases.yaml").code, run("eval", "cases.yaml").out.cases, run("eval", "cases.yaml", "--all").out.cases.length], [0, [], 1]);
  const r = run("eval", "cases.yaml", "--with", "change.yaml");
  assert.deepEqual([r.code, r.out.broken, r.out.cases[0].broken_by], [1, 1, "change 1"]);
  assert.equal(run("get", "ups.cutoff").out.data.value, "4 pm");
});
