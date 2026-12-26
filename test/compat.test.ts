// What programs and files written for earlier releases rely on. Every rule about the store runs on every database.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { Akb, AkbError, Schema, evaluate, exportBundle, importBundle, openAkb, readBundle, type Actor, type Driver, type Op } from "../src/index.ts";
import { bundleDigest } from "../src/bundle.ts";
import { AkbAgent } from "../src/agent.ts";
import { SPACE, keyOf, named } from "../src/names.ts";
import { akbTools } from "../src/tools.ts";
import { DRIVERS, tmp } from "./drivers.ts";

const spaces = ["main", "user:42", "market:eu", "market", "agent:bot"];
const olivia: Actor = { id: "olivia", kind: "human", roles: ["owner"], audience: "restricted", spaces }, bot: Actor = { id: "bot", kind: "agent", audience: "internal", spaces };
const doc = [{ type: "document" as const, ref: "memo" }];
const fact = (key: string, value: string | number, title: string): Op => ({ op: "create", key, kind: "fact", title, data: { value } });
/** What a program without types can send. */
const untyped = (v: unknown) => v as never;

test("a name is taken apart the same way however its space is written", () => {
  for (const [text, space, key, rev] of [["a.b", "main", "a.b", undefined], ["main/a.b", "main", "a.b", undefined], ["main/a.b@3", "main", "a.b", 3], ["market/a.b", "market", "a.b", undefined], ["market:eu/a.b@2", "market:eu", "a.b", 2], ["user:A_1/a.b", "user:A_1", "a.b", undefined]] as const) {
    assert.deepEqual(named(text), { space, key, rev, given: text.includes("/") }, text); assert.equal(keyOf(text), key, text);
  }
  for (const text of ["a/b/c", "Docs/a.b", "/a.b", "main:/a.b"]) assert.equal(named(text), undefined, text);
});

test("a name can carry every space the schema lets anyone use, and no other", () => {
  const usable = (schema: Schema, space: string) => { try { schema.spaceType(space); return true; } catch (e) { assert.ok(e instanceof AkbError); return false; } };
  // A store may hold a space that no entry can use, from before that was refused. Then a name does not carry it either.
  const schema = new Schema({ akb: "1.0", name: "shop", version: "1.0.0", extends: "akb-core", spaces: { shelf: {}, team2: {}, "a-b": {}, Upper: {} } }, true), types = Object.keys(schema.spaces);
  assert.ok(["main", "project", "market", "user", "shelf", "team2"].every((t) => types.includes(t)));
  let used = 0;
  for (const type of types) for (const space of [type, ...["42", "A_1", "a.b-c", "x"].map((id) => `${type}:${id}`), `${type}:`, `${type}:a b`, `${type}:a:b`]) for (const rev of [undefined, 3]) {
    const text = `${space}/returns.window${rev ? `@${rev}` : ""}`, n = named(text);
    if (usable(schema, space)) { used++; assert.deepEqual(n, { space, key: "returns.window", rev, given: true }, text); assert.equal(keyOf(text), "returns.window"); assert.ok(SPACE.test(space)); }
    else assert.ok(!n || !usable(schema, n.space), text);
    assert.equal(SPACE.test(space), n !== undefined, text);
  }
  assert.ok(used > 40, String(used));
});

for (const [name, make] of Object.entries(DRIVERS)) describe(name, () => {
  test("the space in a name counts wherever a name is taken", async () => {
    // A report counts when it is later than what it is about, so no two things happen at once.
    let ms = Date.now(); const kb = await Akb.open(await make(), { clock: () => new Date(ms++) }), agent = kb.as(bot), put = (...ops: Op[]) => kb.submit(bot, { reason: "r", evidence: doc, ops });
    await put(fact("ups.pickup-cutoff", "3pm", "UPS pickup cutoff"));
    const near = (key: string, title: string, distinct: string): Op => ({ op: "create", key, kind: "fact", title, data: { value: "4pm" }, distinct_from: [distinct] });
    await assert.rejects(put(near("ups.cutoff-pickup-time", "UPS pickup cutoff time", "main/other.key")), { code: "COMPETING" });
    assert.equal((await put(near("ups.cutoff-pickup-time", "UPS pickup cutoff time", "main/ups.pickup-cutoff"))).status, "published");
    // A report goes to the entry it names.
    await kb.submit(olivia, { reason: "r", ops: [{ op: "create", space: "user:42", key: "reply.style", kind: "preference", title: "Reply style", data: { topic: "Reply style", value: "short" } }] });
    for (const key of ["user:42/reply.style@1", "main/ups.pickup-cutoff"]) await kb.signal(olivia, { kind: "wrong", key, note: "n" });
    assert.deepEqual((await kb.get(olivia, "reply.style", { spaces: ["user:42"] }))!.flagged, ["wrong"]);
    assert.deepEqual((await kb.get(olivia, "ups.pickup-cutoff"))!.flagged, ["wrong"]);
    await assert.rejects(kb.signal({ ...bot, spaces: ["main"] }, { kind: "wrong", key: "user:42/reply.style", note: "n" }), { code: "DENIED" });
    // So does a replacement.
    await kb.submit(olivia, { reason: "r", ops: [{ ...fact("old.count", 1, "Old count"), space: "market:eu" }, fact("old.count", 2, "Old count")] });
    await assert.rejects(kb.as(olivia).write({ key: "new.count", value: 3, replaces: ["market:eu/old.count@1"] }), { code: "INVALID", message: /same space/ });
    assert.equal((await kb.get(olivia, "old.count", { spaces: ["main"] }))!.key, "old.count");
    await kb.as(olivia).write({ key: "new.count", value: 3, replaces: ["main/old.count@1"] });
    assert.equal((await kb.get(olivia, "old.count", { spaces: ["main"] }))!.key, "new.count");
    // One key in two spaces is two entries, so changing one does not settle the other.
    const steps = (space: string): Op => ({ op: "create", space, key: "how.pack", kind: "article", title: "How to pack", data: { body: "Use a box.", depends_on: ["ups.pickup-cutoff"] } });
    await kb.submit(olivia, { reason: "r", ops: [steps("main"), steps("market:eu")] });
    assert.match((await kb.as(olivia).write([{ key: "ups.pickup-cutoff@1", value: "5pm" }, { key: "how.pack@1", data: { body: "Use two boxes." } }])).text, /still hold: market:eu\/how\.pack@1$/m);
    // A path is not a name, and does not spoil the names beside it.
    assert.match(await agent.read(["docs/memo.md", "main/ups.pickup-cutoff"]), /"docs\/memo\.md" is not a key[^]*5pm/);
    await kb.close();
  });

  test("main/ means the shared space, and no space means where the caller looks first", async () => {
    const all = ["project", "main"], maker: Actor = { ...olivia, spaces: all }, kb = await Akb.open(await make()), agent = kb.as({ ...bot, spaces: all });
    await kb.submit(maker, { reason: "r", ops: [fact("a.count", 1, "A count"), { ...fact("a.count", 2, "A count"), space: "project" }] });
    // Reading: by name, by citation, and what changed since one.
    assert.match(await agent.read(["a.count"]), /^\[project\/a\.count@1/);
    assert.match(await agent.read(["main/a.count"]), /^\[a\.count@1/);
    assert.match(await agent.read(["main/a.count@1"]), /main\/a\.count@1/); assert.doesNotMatch(await agent.read(["main/a.count@1"]), /project|\[/);
    assert.doesNotMatch(await agent.read(["project/a.count@1"]), /\[/);
    // Checking a reply says the same of both spellings.
    assert.deepEqual(await kb.check(maker, { citations: ["main/a.count@1", "a.count@1", "project/a.count@1"], reference: "t" }), { ok: true, replaced: [] });
    // Writing and replacing.
    await kb.as(maker).write({ key: "main/a.count@1", value: 5 });
    assert.deepEqual([(await kb.get(maker, "a.count", { spaces: ["main"] }))!.data.value, (await kb.get(maker, "a.count", { spaces: ["project"] }))!.data.value], [5, 2]);
    assert.deepEqual((await kb.check(maker, { citations: ["main/a.count@1"], reference: "t" })).replaced, [{ cited: "main/a.count@1", now: "a.count@2" }]);
    await assert.rejects(kb.as(maker).write({ key: "main/a.count", space: "project", value: 6 }), { code: "INVALID", message: /not in project/ });
    // Reporting.
    await kb.signal(maker, { kind: "wrong", key: "main/a.count", note: "n" });
    await assert.rejects(kb.signal(maker, { kind: "wrong", key: "main/a.count", space: "project", note: "n" }), { code: "INVALID" });
    assert.deepEqual([(await kb.get(maker, "a.count", { spaces: ["main"] }))!.flagged, (await kb.get(maker, "a.count", { spaces: ["project"] }))!.flagged], [["wrong"], undefined]);
    // Saying that something is another topic.
    await kb.submit(maker, { reason: "r", ops: [{ ...fact("ups.pickup-cutoff", "3pm", "UPS pickup cutoff"), space: "project" }] });
    const near = (distinct: string): Op => ({ op: "create", space: "project", key: "ups.cutoff-pickup-time", kind: "fact", title: "UPS pickup cutoff time", data: { value: "4pm" }, distinct_from: [distinct] });
    const put = (op: Op) => kb.submit({ ...bot, spaces: all }, { reason: "r", evidence: doc, ops: [op] });
    await assert.rejects(put(near("main/ups.pickup-cutoff")), { code: "COMPETING" });
    assert.equal((await put(near("ups.pickup-cutoff"))).status, "published");
    await kb.close();
  });

  test("a report about something that is no entry keeps its words", async () => {
    const kb = await Akb.open(await make()), texts = ["docs/memo.md", "Returns Page", "src/a/b.ts", "team@home", "docs/memo.md@3"];
    for (const key of texts) await kb.signal(olivia, { kind: "wrong", key, note: "n" });
    const more = akbTools(kb, olivia).find((t) => t.name === "akb_more")!;
    assert.ok((await more.execute({ do: "report", problem: "wrong", key: "docs/other.md", note: "n" })).ok);
    assert.deepEqual((await kb.worklist(olivia)).signals.map((s) => s.key).sort(), [...texts, "docs/other.md"].sort());
    await kb.close();
  });

  test("nothing is stored as the text null", async () => {
    const kb = await Akb.open(await make());
    await kb.signal(olivia, untyped({ kind: "gap", key: null, space: null, note: "nobody says when" }));
    assert.deepEqual((await kb.worklist(olivia)).signals.map((s) => s.key), [null]);
    const write = akbTools(kb, olivia).find((t) => t.name === "akb_write")!;
    assert.ok((await write.execute({ changes: [{ key: "a.count", value: 1, why: null }], source: ["document:memo"] })).ok);
    assert.equal((await kb.history(olivia, "a.count"))[0]!.reason, "Updated a.count");
    await assert.rejects(kb.signal(olivia, untyped(null)), { code: "INVALID" });
    await assert.rejects(kb.signal(olivia, untyped({ kind: "wrong", key: "a.count", note: null })), { code: "INVALID" });
    await kb.close();
  });

  test("a dump whose cells came from anywhere is checked cell by cell", async () => {
    const kb = await Akb.open(await make()); await kb.submit(olivia, { reason: "r", ops: [fact("a.count", 1, "A count")] });
    const { tables } = await kb.dump(), loose: Record<string, Record<string, unknown>[]> = tables;
    const copy = await Akb.restore(await make(), { tables: loose }); assert.equal((await copy.get(olivia, "a.count"))!.data.value, 1); await copy.close();
    for (const cell of [{}, true, ["x"]]) await assert.rejects(Akb.restore(await make(), { tables: { ...loose, akb_entry: [{ ...loose.akb_entry![0], kind: cell }] } }), { code: "INVALID" });
    await kb.close();
  });
});

test("front matter means what it meant in 0.8.0", () => {
  const schema = new Schema(), d = tmp(), read = (front: string, file = "a.md") => {
    const dir = join(d, String(Math.random())), path = join(dir, file); mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file.endsWith(".md") ? `---\n${front}\n---\nDo it.\n` : `${front}\n`);
    return readBundle(dir, schema).entries[0]!;
  };
  const note = "type: article\ntitle: Steps\n";
  for (const [said, flag] of [["yes", true], ["'true'", true], ["1", true], ["true", true], ["false", undefined], ["", undefined], ["0", undefined], ["''", undefined]] as const)
    for (const f of ["pinned", "override"] as const) assert.equal(read(`${note}${f}: ${said}`)[f], flag, `${f}: ${said}`);
  for (const nothing of ["''", "", "false", "[]"]) {
    assert.deepEqual(read(`${note}data: ${nothing}`).data, { body: "Do it." }, `data: ${nothing}`);
    assert.equal(read(`${note}valid: ${nothing}`).valid?.from, undefined, `valid: ${nothing}`);
  }
  for (const nothing of ["''", "", "false"]) for (const f of ["space", "audience"] as const) assert.equal(read(`${note}${f}: ${nothing}`)[f], undefined, `${f}: ${nothing}`);
  const { valid } = read(`${note}valid: { from: '', to: 2027-01-01 }`); assert.deepEqual([valid?.from, valid?.to], [undefined, "2027-01-01"]);
  assert.deepEqual(read(`${note}tags: returns`).tags, ["returns"]);
  assert.deepEqual(read(`${note}tags: ''`).tags, []);
  // An entry in YAML reads the same way.
  const e = read("kind: fact\ntitle: Window\npinned: yes\nvalid: ''\nspace: ''\ntags: returns\ndata: { value: 30 }", "window.yaml");
  assert.deepEqual([e.pinned, e.valid, e.space, e.tags, e.data], [true, undefined, undefined, ["returns"], { value: 30 }]);
  // What has no meaning is still refused, by name.
  assert.throws(() => read("kind: fact\ntitle: [a]", "bad.yaml"), (x) => x instanceof AkbError && /^bad\.yaml: .*title/s.test(x.message));
});

test("a manifest may say in its plain fields what it could say in 0.8.0", async () => {
  const d = tmp(); let n = 0;
  const read = async (head: object, entry: object = {}) => {
    const kb = await Akb.open(await DRIVERS.sqlite!()), path = join(d, `${n++}.json`);
    writeFileSync(path, JSON.stringify({ akb: "1.0", package: { name: "shop", version: "1.0.0" }, entries: [{ key: "a.count", kind: "fact", title: "A count", data: { value: 1 }, ...entry }], ...head }));
    const bundle = readBundle(path, kb.schema); await importBundle(kb, olivia, bundle);
    const e = (await kb.get(olivia, "a.count"))!; await kb.close();
    return { ...bundle.package, tags: e.tags };
  };
  for (const [given, text] of [[2024, "2024"], [true, "true"], [["a", 1], '["a",1]'], ["plain", "plain"], [null, undefined]] as const) assert.equal((await read({ package: { name: "shop", version: "1.0.0", description: given } })).description, text);
  for (const [given, text] of [[2, "2"], [1.5, "1.5"], [true, "true"], ["1.0.0", "1.0.0"]] as const) assert.equal((await read({ package: { name: "shop", version: given } })).version, text);
  // Nothing in a field that may be left out is the same as leaving it out.
  for (const nothing of ["", false, 0, null]) await read({ digest: nothing, schema: nothing, sources: nothing });
  // What cannot be a tag was passed over in an entry.
  for (const [tags, kept] of [[2024, []], [true, []], [{ a: 1 }, []], ["returns", ["returns"]], [["b", "a"], ["a", "b"]]] as const) assert.deepEqual((await read({}, { tags })).tags, kept);
});

test("what is not JSON is refused or written as text, never kept as null or {}", async () => {
  const kb = await Akb.open(await DRIVERS.sqlite!()), day = new Date("2027-01-02T00:00:00Z"), circle: Record<string, unknown> = {}; circle.self = circle;
  const holds = (x: unknown) => ({ op: "create", key: "a.note", kind: "article", title: "A note", data: { body: "Text", summary: x } }), put = (x: unknown) => kb.submit(olivia, { reason: "r", ops: [untyped(holds(x))] });
  const bundle = (x: unknown) => importBundle(kb, olivia, untyped({ akb: "1.0", package: { name: "shop", version: "1.0.0" }, entries: [holds(x)] }));
  const odd = [new Map([["a", 1]]), new Set(["a"]), Number.NaN, Infinity, 5n, new Date("no date"), /a/, new Error("x"), Promise.resolve(1), [undefined], [() => 1], circle, { deep: [new Map()] }];
  for (const x of odd) for (const way of [put, bundle, (v: unknown) => kb.as(olivia).write({ key: "a.note", kind: "article", data: untyped({ body: "Text", summary: v }) })])
    await assert.rejects(way(x), (e) => e instanceof AkbError && e.code === "INVALID" && /JSON|holds itself/.test(e.message + JSON.stringify(e.detail)), String(typeof x));
  for (const x of odd) assert.throws(() => kb.schema.check("article", untyped({ body: "Text", summary: x })), { code: "INVALID" });
  assert.equal((await kb.list(olivia, {})).length, 0);
  // A date says itself how it is written, and a field that is undefined is left out.
  await bundle(day); assert.equal((await kb.get(olivia, "a.note"))!.data.summary, day.toISOString());
  await kb.submit(olivia, { reason: "r", ops: [untyped({ op: "update", key: "a.note", base: 1, set: { data: { body: "More", summary: undefined } } })] });
  assert.deepEqual((await kb.get(olivia, "a.note"))!.data, { body: "More", summary: day.toISOString() });
  // Neither does a file bring one in.
  const path = join(tmp(), "nan.yaml"); writeFileSync(path, 'akb: "1.0"\npackage: { name: shop, version: 1.0.0 }\nentries: [{ key: a.count, kind: fact, title: A count, data: { value: .nan } }]\n');
  assert.throws(() => readBundle(path, kb.schema), { code: "INVALID", message: /value/ });
  assert.throws(() => new Schema(untyped({ akb: "1.0", name: "shop", version: "1.0.0", extends: "akb-core", kinds: { shelf: { fields: { rows: { type: "number", default: Number.NaN } } } } })), { code: "INVALID_SCHEMA" });
  const { tables } = await kb.dump(), loose: Record<string, Record<string, unknown>[]> = tables;
  await assert.rejects(Akb.restore(await DRIVERS.sqlite!(), { tables: untyped({ ...loose, akb_event: loose.akb_event!.map((r) => ({ ...r, object_id: Number.NaN })) }) }), { code: "INVALID" });
  await kb.close();
});

test("a sealed file still counts as sealed after its flags are read", async () => {
  const kb = await Akb.open(await DRIVERS.sqlite!()), path = join(tmp(), "set.json");
  const raw = { akb: "1.0" as const, package: { name: "shop", version: "1.0.0" }, entries: [{ key: "a.count", kind: "fact", title: "A count", pinned: 1, valid: "", data: { value: 1 } }] };
  const seal = (b: object) => writeFileSync(path, JSON.stringify({ ...b, digest: bundleDigest(untyped(raw)) }));
  seal(raw);
  assert.deepEqual((await importBundle(kb, olivia, readBundle(path, kb.schema))).plan.create, ["main/a.count"]);
  seal({ ...raw, entries: [{ ...raw.entries[0], data: { value: 2 } }] });
  await assert.rejects(async () => importBundle(kb, olivia, readBundle(path, kb.schema)), { code: "BAD_DIGEST" });
  await kb.close();
});

test("every method that answers later refuses later too, whatever it is given", async () => {
  /** What answers at once, and is not part of this. */
  const NOW = new Set(["constructor", "schema", "dialect", "_passages", "as", "assertActor", "kinds", "_may"]);
  const later = async (what: string, call: () => unknown) => {
    let got: unknown;
    try { got = call(); } catch (e) { assert.fail(`${what} threw at once: ${e}`); }
    assert.ok(got instanceof Promise, `${what} gives a promise`);
    const [done] = await Promise.allSettled([got]);
    if (done!.status === "fulfilled" && done!.value instanceof Akb) await done!.value.close();
  };
  const open = async () => Akb.open(await DRIVERS.sqlite!());
  for (const given of [null, undefined, 5]) {
    const args = Array(5).fill(given), methods = (p: object) => Object.getOwnPropertyNames(p).filter((n) => !NOW.has(n));
    for (const [of, proto] of [["Akb", Akb.prototype], ["AkbAgent", AkbAgent.prototype]] as const) for (const name of methods(proto)) for (const who of [given, olivia]) {
      const kb = await open(), on: object = of === "Akb" ? kb : kb.as(olivia);
      await later(`${of}.${name}(${who === olivia ? "olivia, " : ""}${given})`, () => Reflect.get(on, name).apply(on, who === olivia && of === "Akb" ? [who, ...args] : args));
      if (name !== "close") await kb.close();
    }
    for (const [name, fn] of Object.entries({ open: Akb.open, restore: Akb.restore, exportBundle, importBundle, evaluate })) await later(`${name}(${given})`, () => Reflect.apply(fn, Akb, args));
  }
  await later("openAkb", () => openAkb(untyped({ db: 5 })));
  const kb = await open();
  for (const tools of ["lean", "full"] as const) for (const t of akbTools(kb, olivia, { tools })) await later(t.name, () => t.execute(null));
  await kb.close();
  assert.ok(Object.getOwnPropertyNames(Akb.prototype).length > 20);
});
export type { Driver };
