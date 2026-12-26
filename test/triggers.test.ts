// Finding what applies to the task at hand: files, commands, error codes and labels.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { Akb, AkbError, Schema, akbTools, sqlite, type Actor, type SchemaFile, type Situation, type Trigger } from "../src/index.ts";
import { Triggers, fits, triggersIn, within } from "../src/triggers.ts";
import { DRIVERS } from "./drivers.ts";

const olivia: Actor = { id: "olivia", kind: "human", roles: ["owner"], audience: "restricted", spaces: ["project:shop", "main"] };
const bot: Actor = { id: "bot", kind: "agent", audience: "internal", spaces: ["agent:bot", "main"] };
const invalid = (p: Promise<unknown>) => assert.rejects(p, (e) => e instanceof AkbError && e.code === "INVALID");
const steps = (key: string, triggers: Trigger[], more: object = {}) => ({ op: "create" as const, key, kind: "procedure" as const, title: key.replaceAll(".", " "), data: { steps: [`follow ${key}`], triggers }, ...more });

test("path patterns", () => {
  for (const [p, path, yes] of [
    ["src/**", "src/a/b.ts", true], ["src/**", "lib/src/a.ts", false], ["src/", "src/a/b.ts", true], ["src/*.ts", "src/a.ts", true], ["src/*.ts", "src/a/b.ts", false],
    ["**/*.test.ts", "x.test.ts", true], ["**/*.test.ts", "a/b/x.test.ts", true], ["package.json", "apps/web/package.json", true], ["*.yml", ".github/workflows/ci.yml", true],
    [".github/**/ci.y?l", ".github/workflows/ci.yml", true], ["./src/a.ts", "src/a.ts", true], ["src/a.ts", ".\\src\\a.ts", true], ["app/[slug]/page.tsx", "app/[slug]/page.tsx", true], ["app/[slug]/page.tsx", "app/s/page.tsx", false],
    ["src/a.ts", "src/a.tsx", false], ["src/**/x/**/y.ts", "src/x/a/x/b/y.ts", true], ["/src/a.ts", "src/a.ts", true], ["/a.ts", "src/a.ts", false],
  ] as const) assert.equal(fits(p, path), yes, `${p} on ${path}`);
  const t = performance.now();
  assert.equal(fits("**/" + "*a".repeat(140) + "b", "a".repeat(1000) + "/" + "a".repeat(1000)), false);
  assert.ok(performance.now() - t < 1000, "no pattern may be slow");
});
test("a field that held something else before it became a trigger is read as having none", () => {
  assert.deepEqual([triggersIn("text"), triggersIn(undefined), triggersIn(["a", { files: ["x", 1], other: 2 }])], [[], [], [{ files: ["x"] }]]);
});
test("command patterns are whole words", () => {
  for (const [p, c, yes] of [["gh pr merge", "cd x && gh pr merge 12 --admin", true], ["npm publish", "pnpm publish", false], ["git push", "git push-all", false], ["--admin", "gh pr merge --admin", true], ["new DatabaseSync", "new DatabaseSync(path)", true], ["rm -rf dist/", "rm -rf dist/x", true], ["push", "pushpin push", true]] as const) assert.equal(within(p, c), yes, `${p} in ${c}`);
});
test("looking patterns up finds the same as trying every one", () => {
  let seed = 5; const next = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 16) % n; };
  const pick = <T,>(l: T[]) => l[next(l.length)]!, part = () => pick(["src", "lib", "a", "b.ts", "c"]), run = (n: number, f: () => string, j: string) => Array.from({ length: n + 1 }, f).join(j);
  const glob = () => pick(["", "", "/", "./"]) + run(next(4), () => pick([part(), part(), "*", "**", "?", "*.ts"]), "/") + pick(["", "", "/"]), word = () => pick(["git", "push", "-f", "&&", "npm", "run-x"]);
  const t = new Triggers(), all = new Map<string, Trigger[]>();
  for (let i = 0; i < 400; i++) { const list: Trigger[] = Array.from({ length: next(2) + 1 }, () => next(3) ? { files: [glob()], ...(next(3) ? {} : { errors: [pick(["E1", "E2"])] }) } : { commands: [run(next(2), word, " ")] }); t.add(`r${i}`, list); all.set(`r${i}`, list); }
  for (let i = 0; i < 400; i += 3) { t.remove(`r${i}`); all.delete(`r${i}`); }
  let found = 0;
  for (let i = 0; i < 200; i++) {
    const s = { files: [run(next(4), part, "/")], commands: [run(next(5), word, " ")], errors: next(2) ? ["E1"] : [] };
    const want = [...all].filter(([, l]) => l.some((x) => (!x.files || x.files.some((p) => s.files.some((f) => fits(p, f)))) && (!x.commands || x.commands.some((p) => s.commands.some((c) => within(p, c)))) && (!x.errors || x.errors.some((e) => s.errors.includes(e))))).map(([r]) => r);
    assert.deepEqual([...t.match(s, () => true).keys()].sort(), want.sort()); found += want.length;
  }
  assert.ok(found > 500);
});

for (const [name, make] of Object.entries(DRIVERS)) describe(name, () => {
  const seen = async (kb: Akb<any>, who: Actor, situation: Situation, query = "", more: object = {}) => (await kb.search(who, query, { situation, ...more })).map((h) => h.key);

  test("an entry is found by what the caller is doing, for as long as it applies", async () => {
    const d = await make(), kb = await Akb.open(d), other = await Akb.open(d);
    await kb.submit(olivia, { reason: "r", ops: [
      steps("merge.safely", [{ commands: ["gh pr  merge"] }]),
      steps("workflow.edits", [{ files: [".github/workflows/**"], labels: ["ci", "release"] }, { errors: ["ETIMEDOUT"] }]),
      steps("secret.rotation", [{ commands: ["gh pr merge"] }], { audience: "restricted" }),
      steps("shop.only", [{ commands: ["gh pr merge"] }], { space: "project:shop" }),
      steps("later.rule", [{ commands: ["gh pr merge"] }], { valid: { from: "2099-01-01" } }),
    ] });
    await other.warm();
    const merging = { commands: ["gh pr merge 12 --admin"] };
    assert.deepEqual(await seen(kb, bot, merging), ["merge.safely"], "nothing hidden, elsewhere or not yet in force");
    assert.deepEqual((await kb.search(bot, "", { situation: merging }))[0]!.matched, ["command gh pr merge"]);
    assert.deepEqual((await seen(kb, olivia, merging)).sort(), ["merge.safely", "secret.rotation", "shop.only"]);
    assert.ok((await seen(kb, bot, merging, "", { at: "2099-02-01" })).includes("later.rule"));
    assert.deepEqual(await seen(kb, bot, merging, "", { kind: "lesson" }), []);
    // Hidden entries do not even show in the score.
    const score = (await kb.search(bot, "", { situation: merging }))[0]!.score;
    await kb.submit(olivia, { reason: "r", ops: [steps("secret.other", [{ commands: ["gh pr merge"] }], { audience: "restricted" })] });
    assert.equal((await kb.search(bot, "", { situation: merging }))[0]!.score, score);
    // Inside one trigger every part must match; between triggers any one is enough.
    const matched = async (s: Situation) => (await kb.search(bot, "", { situation: s })).find((h) => h.key === "workflow.edits")?.matched;
    assert.equal(await matched({ files: [".github/workflows/ci.yml"] }), undefined);
    assert.deepEqual(await matched({ files: [".github/workflows/ci.yml"], labels: ["ci"] }), ["file .github/workflows/**", "label ci"]);
    assert.deepEqual(await matched({ errors: ["ETIMEDOUT"] }), ["error ETIMEDOUT"]);
    assert.equal(await matched({ errors: ["etimedout2"] }), undefined);
    // Every reader follows a change, and an old trigger stops firing.
    await kb.submit(olivia, { reason: "r", ops: [{ op: "update", key: "merge.safely", base: 1, set: { data: { triggers: [{ commands: ["git push"] }] } } }] });
    for (const x of [kb, other]) { assert.ok((await x.search(bot, "", { situation: merging })).every((h) => !h.matched)); assert.deepEqual(await seen(x, bot, { commands: ["git push"] }), ["merge.safely"]); }
    await kb.submit(olivia, { reason: "r", ops: [{ op: "retire", key: "merge.safely", base: 2 }] });
    for (const x of [kb, other]) assert.deepEqual(await seen(x, bot, { commands: ["git push"] }), []);
    await kb.close();
  });

  test("a situation adds to the answer and does not drown the question", async () => {
    const kb = await Akb.open(await make());
    await kb.submit(olivia, { reason: "r", ops: [
      { op: "create", key: "flaky.tests", kind: "decision", title: "Flaky tests are quarantined", data: { decision: "Quarantine a flaky test the same day", rationale: "Retries hide failures" } },
      ...["alpha", "bravo", "delta"].map((w) => steps(`pipeline.${w}`, [{ files: ["ci/**"] }])),
      { op: "create", key: "coffee.machine", kind: "article", title: "Coffee machine", data: { body: "Beans on the left" } },
    ] });
    const hits = await seen(kb, bot, { task: "Repair the pipeline", files: ["ci/build.yml"] }, "how do we treat flaky tests");
    assert.equal(hits[0], "flaky.tests"); assert.deepEqual(hits.slice(1).sort(), ["pipeline.alpha", "pipeline.bravo", "pipeline.delta"]);
    const c = await kb.context(bot, { situation: { files: ["ci/build.yml"] } });
    assert.match(c.text, /follow pipeline.alpha/); assert.doesNotMatch(c.text, /triggers|ci\/\*\*/, "a prompt has no room for patterns");
    assert.equal((await kb.context(bot)).text, "");
    await kb.close();
  });

  test("an unrelated situation never beats an exact answer", async () => {
    const kb = await Akb.open(await make());
    await kb.submit(olivia, { reason: "r", ops: [
      { op: "create", key: "flaky.tests", kind: "article", title: "Flaky tests are quarantined", data: { body: "The same day" } },
      steps("deploy.pipeline", [{ files: ["ci/**"], commands: ["npm publish"], errors: ["E403"] }], { title: "Deploy pipeline publish tests registry token workflow release" }),
      ...["alpha", "bravo", "delta"].map((w) => ({ op: "create" as const, key: `note.${w}`, kind: "article" as const, title: `Tests note ${w}`, data: { body: "Are tests flaky" } })),
    ] });
    const stale = { task: "Deploy the pipeline and publish the release workflow with a registry token", files: ["ci/build.yml"], commands: ["npm publish"], errors: ["E403"] };
    assert.equal((await seen(kb, bot, stale, "Flaky tests are quarantined"))[0], "flaky.tests");
    assert.equal((await seen(kb, bot, stale))[0], "deploy.pipeline");
    await kb.close();
  });

  test("the words of a replaced entry find its successor, whatever the caller is doing", async () => {
    const kb = await Akb.open(await make()), art = (key: string, title: string, more: object = {}) => ({ key, kind: "article" as const, title, data: { body: "x" }, ...more });
    await kb.submit(olivia, { reason: "r", ops: [
      { op: "create", ...art("queue.hosted", "Merge through the hosted queue") }, { op: "create", ...art("pay.old", "Bonus table for directors", { audience: "restricted" }) }, { op: "create", ...art("fax.line", "Fax line for suppliers") },
      steps("registry.publish", [{ commands: ["npm publish"], errors: ["E403"] }], { title: "Publish to the registry" }),
      ...["alpha", "bravo"].map((w) => ({ op: "create" as const, ...art(`note.${w}`, `Note ${w}`) })),
    ] });
    await kb.submit(olivia, { reason: "r", ops: [
      { op: "supersede", replaces: [{ key: "queue.hosted", base: 1 }], ...art("landing.order", "Land finished work one by one") },
      { op: "supersede", replaces: [{ key: "pay.old", base: 1 }], ...art("pay.public", "How pay works") }, { op: "retire", key: "fax.line", base: 1 } ] });
    await kb.submit(olivia, { reason: "r", ops: [{ op: "supersede", replaces: [{ key: "landing.order", base: 1 }], ...art("landing.lead", "The lead lands everything") }] });
    const stale = { task: "Publish the package to the registry", commands: ["npm publish"], errors: ["E403"] };
    for (const s of [undefined, stale]) for (const q of ["Merge through the hosted queue", "land finished work one by one"]) {
      const keys = (await kb.search(bot, q, { situation: s })).map((h) => h.key);
      assert.equal(keys[0], "landing.lead", q); assert.equal(new Set(keys).size, keys.length); assert.ok(!keys.some((k) => ["queue.hosted", "landing.order"].includes(k)));
    }
    // Words the caller may not read lead nowhere, and neither do entries that were retired.
    assert.deepEqual(await kb.search(bot, "bonus directors"), []); assert.equal((await kb.search(olivia, "bonus directors"))[0]!.key, "pay.public");
    assert.deepEqual(await kb.search(bot, "fax suppliers"), []);
    assert.deepEqual(await kb.search(bot, "hosted queue merge", { kind: "fact" }), []);
    await kb.close();
  });

  test("a lesson comes back when the agent does the same thing again", async () => {
    const kb = await Akb.open(await make()), use = async (tool: string, args: unknown) => await akbTools(kb, bot, { tools: "full" }).find((t) => t.name === tool)!.execute(args) as any;
    assert.equal((await use("akb_remember", { memory: { when: "force pushing", do: "ask first", triggers: [{ commands: ["git push --force"] }] } })).ok, true);
    assert.equal((await use("akb_recall", { situation: { commands: ["git push --force origin main"] } })).result[0].data.do, "ask first");
    assert.match((await use("akb_context", { situation: { commands: ["git push --force"] } })).result.text, /ask first/);
    assert.deepEqual((await use("akb_search", { situation: { commands: ["ls"] } })).result, []);
    for (const triggers of [[{ files: ["src/*.{ts,js}"] }], [{ files: ["**"] }], [{}], [{ paths: ["x"] }], [{ files: [] }]]) assert.equal((await use("akb_remember", { memory: { when: "a", do: "b", triggers } })).error.code, "INVALID", JSON.stringify(triggers));
    await invalid(kb.search(bot, "x", { situation: { file: ["a"] } as Situation }));
    await kb.close();
  });

  test("a project can put triggers on its own kinds, and hide them", async () => {
    const schema: SchemaFile = { akb: "1.0", name: "shop", version: "1.0.0", extends: "akb-core", kinds: { runbook: { required: ["body"], fields: { body: { type: "string" }, applies: { "x-akb-trigger": true }, quietly: { "x-akb-trigger": true, "x-akb-audience": "restricted" } } } } };
    const kb = await Akb.open<any>(await make(), { schema });
    await kb.submit(olivia, { reason: "r", ops: [{ op: "create", key: "db.restore", kind: "runbook", title: "Database restore", data: { body: "stop writers first", applies: [{ errors: ["EDATABASE"] }], quietly: [{ errors: ["ESECRET"] }] } }] });
    assert.deepEqual(await seen(kb, bot, { errors: ["EDATABASE"] }), ["db.restore"]);
    assert.deepEqual(await seen(kb, bot, { errors: ["ESECRET"] }), []); assert.deepEqual(await seen(kb, olivia, { errors: ["ESECRET"] }), ["db.restore"]);
    await kb.close();
    assert.throws(() => new Schema({ ...schema, kinds: { runbook: { fields: { applies: { "x-akb-trigger": true, type: "string" } } } } }), /fixed shape/);
  });

  test("a store made with an earlier core gains what the core gained", async () => {
    // Written by 0.3.3 without a schema of its own.
    const kb = await Akb.restore(await make(), JSON.parse(readFileSync(new URL("./fixtures/dump-plain-core.json", import.meta.url), "utf8")));
    await kb.as(bot).remember({ when: "merging", do: "wait", triggers: [{ commands: ["gh pr merge"] }] });
    assert.equal((await kb.as(bot).recall("", { situation: { commands: ["gh pr merge"] } })).length, 1);
    assert.deepEqual(await kb.verifyIntegrity(), []); assert.equal(kb.schema.source.version, new Schema().source.version);
    await kb.close();
  });
});
