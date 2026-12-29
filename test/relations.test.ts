// Who may know of what, and what rests on what: the rules a review of the relations between entries found broken. Every one runs on every database.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Akb, AkbError, Schema, bundleDigest, composeSchemas, exportBundle, importBundle, openAkb, type Actor, type Driver, type Op, type SchemaFile } from "../src/index.ts";
import { akbReview } from "../src/review.ts";
import { Snapshot } from "../src/view.ts";
import { canonical, sha256 } from "../src/util.ts";
import { DRIVERS } from "./drivers.ts";

const owner: Actor = { id: "olga", kind: "human", roles: ["owner"], audience: "restricted", spaces: ["user:42", "market:eu", "main"] };
const bot = (id: string, more: Partial<Actor> = {}): Actor => ({ id, kind: "agent", audience: "internal", ...more });
const jane = bot("jane", { audience: "public" }), visitor = bot("visitor", { audience: "public" });
const fact = (key: string, value: number, more: object = {}) => ({ op: "create", kind: "fact", key, title: key.replaceAll(".", " "), data: { value, unit: "days" }, ...more }) as Op;
const refusal = async (p: Promise<unknown>): Promise<AkbError> => { try { await p; } catch (e) { assert.ok(e instanceof AkbError, String(e)); return e; } throw new assert.AssertionError({ message: "expected a refusal" }); };
const fails = async (code: string, p: Promise<unknown>) => { const e = await refusal(p); assert.equal(e.code, code, e.message); return e; };
const project = (more: object): SchemaFile => ({ akb: "1.0", name: "shop", version: "1.0.0", extends: "akb-core", ...more });
const wide = project({ audiences: { public: { includes: ["internal"] } } });

/** What a version that did not check audiences wrote when it adopted a schema. */
const adoptedThen = (driver: Driver, file: SchemaFile, more: string[] = []) => driver.write(async (db) => {
  const [last] = await db.all("SELECT seq, hash FROM akb_event ORDER BY seq DESC LIMIT 1"), [s] = await db.all("SELECT seq, body FROM akb_schema ORDER BY seq DESC LIMIT 1"), { digest, source } = new Schema(file, true), body = JSON.stringify(source);
  const seq = Number(last?.seq ?? 0) + 1, prev = String(last?.hash ?? ""), at = "2026-12-01T10:30:00.000Z", details = canonical({ digest, name: source.name, version: source.version, rules: sha256(body), replaced: sha256(String(s!.body)) });
  await db.all("INSERT INTO akb_schema (seq, digest, body, at) VALUES (?,?,?,?)", [Number(s!.seq) + 1, digest, body, at]);
  await db.all("INSERT INTO akb_event (seq, at, actor_id, actor_kind, action, object_id, details, prev_hash, hash) VALUES (?,?,'olga','human','schema.changed',NULL,?,?,?)", [seq, at, details, prev, sha256(prev + canonical({ seq, at, actor: "olga", kind: "human", action: "schema.changed", object: null, details }))]);
  for (const q of more) await db.all(q);
});

for (const [name, make] of Object.entries(DRIVERS)) describe(name, () => {
  const setup = async (schema?: SchemaFile) => {
    let t = Date.parse("2026-12-01T10:00:00Z");
    const kb = await Akb.open<any>(await make(), { clock: () => new Date(t += 1000), ...(schema ? { schema } : {}) });
    return { kb, put: (...ops: Op[]) => kb.submit(owner, { ops, reason: "set up" }) };
  };

  test("an extension cannot let a core audience read more of the core, by any way in", async () => {
    const { kb, put } = await setup();
    await put(fact("a.one", 1));
    const e = await fails("INVALID_SCHEMA", kb.setSchema(owner, wide)); assert.match(e.message, /public.*internal.*define a new audience/);
    await fails("INVALID_SCHEMA", kb.setSchema(owner, project({ audiences: { public: { includes: ["guest"] }, guest: { includes: ["partner"] }, partner: { includes: ["restricted"] } } })));
    // A set brings its own audiences, and is held to the same.
    assert.throws(() => new Schema(composeSchemas(project({}), wide)), /cannot let it read internal/);
    await fails("INVALID_SCHEMA", openAkb({ db: await make(), sets: [{ akb: "1.0", package: { name: "pack", version: "1.0.0" }, schema: wide, entries: [] }] }));
    assert.equal(await kb.get(visitor, "a.one"), null);
    // New audiences are free to read what they like, and core ones may read those.
    await kb.setSchema(owner, project({ audiences: { partner: { includes: ["internal"] }, guest: {}, public: { includes: ["guest"] }, restricted: { includes: ["internal", "partner"] } } }));
    assert.equal((await kb.get(bot("p", { audience: "partner" }), "a.one"))!.data.value, 1); assert.equal(await kb.get(visitor, "a.one"), null);
    await kb.close();
  });

  test("openAkb repairs a store with such a schema once that is approved, and brings its sets then", async () => {
    const store = await make(), d: Driver = Object.create(store, { close: { value: async () => {} } }); await Akb.open(d, { schema: project({}) });
    await adoptedThen(d, project({ approval: "team", audiences: { public: { includes: ["internal"] } } }));
    const kinds = { recipe: { spaces: ["main"], fields: { text: { type: "string" } } } }, set = { akb: "1.0" as const, package: { name: "food", version: "1.0.0" }, schema: { akb: "1.0" as const, name: "food", version: "1.0.0", extends: "akb-core", kinds }, entries: [{ key: "r.one", kind: "recipe", title: "One", data: { text: "Boil." } }] };
    const start = () => openAkb<any>({ db: d, schema: project({ version: "1.0.1", approval: "team" }), sets: [set] }); await fails("SCHEMA_DRIFT", start());
    const kb = await Akb.open<any>(d), [p] = await kb.pending(owner); assert.equal(await kb.get(owner, "r.one"), null);
    for (const id of ["olga", "omar"]) await kb.review({ ...owner, id }, p!.id, "approve");
    const after = await start();
    assert.equal((await after.get(owner, "r.one"))!.data.text, "Boil."); await store.close();
  });

  test("a check after an undo finds nothing wrong, checked before or not", async () => {
    const { kb, put } = await setup(), change = (value: number, base: number): Op => ({ op: "update", key: "a.one", base, set: { data: { value } } });
    await put(fact("a.one", 1)); const first = await put(change(2, 1)); await kb.undo(owner, first.id, "x"); assert.deepEqual(await kb.verifyChanges(), []);
    const second = await put(change(3, 1)); assert.deepEqual(await kb.verifyChanges(), []);
    await kb.undo(owner, second.id, "x"); assert.deepEqual(await kb.verifyChanges(), []);
    // The same for a waiting change that one of two reviewers has approved since.
    await kb.setSchema(owner, project({ approval: "team" }));
    const p = await kb.submit(owner, { reason: "r", ops: [{ op: "create", kind: "policy", key: "p.one", title: "Rule", data: { statement: "Be kind." } }] }); assert.deepEqual(await kb.verifyChanges(), []);
    await kb.review({ ...owner, id: "omar" }, p.id, "approve"); assert.deepEqual(await kb.verifyChanges(), []); assert.deepEqual(await kb.verifyIntegrity(), []);
    await kb.close();
  });

  test("what one public caller reports is not read by another", async () => {
    const { kb, put } = await setup();
    await put(fact("a.pub", 30, { audience: "public" }));
    await kb.signal(jane, { kind: "wrong", key: "a.pub", note: "my order 991" });
    const seen = async (who: Actor) => JSON.stringify([await kb.trace(who, "a.pub"), await kb.worklist(who)]) + await kb.as(who).read(["a.pub"], { why: true }) + await kb.as(who).todo();
    assert.doesNotMatch(await seen(visitor), /jane|991/); assert.equal((await kb.trace(visitor, "a.pub"))!.reports[0]!.kind, "wrong");
    for (const who of [jane, bot("staff")]) assert.match(await seen(who), /jane.*991.*by jane, not verified: "my order 991".*991/s);
    await kb.close();
  });

  test("an entry in another space does not hand over what it rests on in main", async () => {
    const { kb, put } = await setup(), eu = bot("eu", { spaces: ["market:eu"] });
    await put(fact("secret.margin", 62), { op: "create", kind: "article", key: "eu.guide", space: "market:eu", title: "How prices work in europe", data: { body: "Text", depends_on: ["secret.margin"] } });
    assert.doesNotMatch((await kb.as(eu).ask("prices europe")).text, /62|secret/); assert.doesNotMatch(await kb.as(eu).read(["market:eu/eu.guide"], { why: true }), /62|secret/);
    const e = (await kb.get(eu, "eu.guide"))!; assert.deepEqual([e.data, e.basis_missing], [{ body: "Text" }, true]);
    assert.match((await kb.as(owner).ask("prices europe")).text, /rests on: secret\.margin/);
    // What it embeds is part of its text, so that is shown, but there is nothing there this caller could cite or check.
    await put({ op: "create", kind: "article", key: "eu.note", space: "market:eu", title: "Margin note", data: { body: "It is {{secret.margin}}." } });
    const note = (await kb.get(eu, "eu.note"))!; assert.deepEqual([note.data.body, note.citations], ["It is 62 days.", ["market:eu/eu.note@1"]]);
    assert.ok((await kb.check(eu, { citations: note.citations, reference: "r" })).ok);
    await kb.close();
  });

  test("no read, history, raw record, export or refusal names an entry that was hidden since", async () => {
    const { kb, put } = await setup(), staff = bot("staff"), doc = { source: "document:memo" };
    const guide = (base: number, data: object): Op => ({ op: "update", key: "b.guide", base, set: { data } });
    await put(fact("merger.date", 30), fact("merger.price", 5), fact("a.open", 1));
    await put({ op: "create", kind: "article", key: "b.guide", title: "Guide", data: { body: "On {{merger.price}}." } });
    const named = await put(guide(1, { body: "Text.", depends_on: ["merger.date", "a.open"] }));
    await put({ op: "update", key: "merger.date", base: 1, set: { audience: "restricted" } }, { op: "update", key: "merger.price", base: 1, set: { audience: "restricted" } });
    const seen = async (k: Akb<any>, who: Actor) => { const a = k.as(who); return JSON.stringify([await k.get(who, "b.guide"), await k.get(who, "b.guide", { raw: true }), await k.history(who, "b.guide"), await k.trace(who, "b.guide"), await k.published(who), (await exportBundle(k, who, { name: "pack", version: "1.0.0" })).entries.filter((e) => e.key === "b.guide")]) + await a.read(["b.guide@1", "b.guide@2"]) + await a.read(["b.guide"], { why: true }) + (await a.ask("guide")).text; };
    // Read by a new process, straight from the database, and from memory.
    for (const k of [kb, await Akb.restore<any>(await make(), await kb.dump(), { clock: () => new Date("2026-12-02") })]) {
      for (const who of [staff, { ...staff, id: "ed", kind: "human", roles: ["editor"] } as Actor]) { const said = await seen(k, who); assert.doesNotMatch(said, /merger/); assert.match(said, /a\.open.*On \[unavailable b\.guide@1 #1\]\./s); }
      assert.match(await seen(k, owner), /merger\.date.*On \{\{merger\.price\}\}\./s);
      if (k !== kb) await k.close();
    }
    // Bringing back text whose fact is out of reach would put the mark into the text.
    assert.doesNotMatch((await fails("BROKEN_REFERENCE", kb.as(staff).write({ key: "b.guide@2", restore: 1 }, doc))).message, /merger/);
    // An edit that has nothing to do with it goes through and keeps it. Naming it, or showing the text to more people, does not.
    await kb.as(staff).write({ key: "b.guide@2", title: "Better guide" }, doc);
    assert.deepEqual((await kb.get(owner, "b.guide", { raw: true }))!.data.depends_on, ["merger.date", "a.open"]);
    // Nor does adding to the list, or writing it anew, drop a name the writer was never shown. Whoever sees it can.
    await kb.as(staff).write({ key: "b.guide@3", add: { depends_on: ["a.open"] }, data: { body: "More." } }, doc); const last = async () => { const [h] = await kb.history(owner, "b.guide"); return [h!.rev, [...h!.data.depends_on as string[]].sort()]; };
    await kb.submit(staff, { reason: "r", evidence: [{ type: "document", ref: "m" }], ops: [guide(4, { depends_on: ["a.open"] })] }); assert.deepEqual(await last(), [5, ["a.open", "merger.date"]]);
    await put(guide(5, { depends_on: ["a.open"] })); assert.deepEqual(await last(), [6, ["a.open"]]);
    const [hid, gone] = [await fails("BROKEN_REFERENCE", kb.as(staff).write({ key: "b.guide@6", data: { depends_on: ["merger.price"] } }, doc)), await fails("BROKEN_REFERENCE", kb.as(staff).write({ key: "b.guide@6", data: { depends_on: ["no.such"] } }, doc))];
    assert.equal(hid.message.replace("merger.price", "K"), gone.message.replace("no.such", "K"));
    assert.ok(named.id); assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("a refused schema lists only entries the caller may read, and links are kept on the first read", async () => {
    const memo = (required: string[]) => project({ version: required.length ? "1.1.0" : "1.0.0", kinds: { memo: { required, fields: { body: { type: "string" }, by: { type: "string" }, see: { "x-akb-relation": "link" } } } } });
    const d = await make(), kb = await Akb.open<any>(d, { schema: memo([]) }), note = (key: string, more: object) => ({ op: "create", kind: "memo", key, title: key.replaceAll(".", " "), data: { body: "b" }, ...more }) as Op;
    await kb.submit(owner, { reason: "r", ops: [fact("a.one", 1), note("merger.memo", { audience: "restricted" }), note("plain.memo", { data: { body: "b", see: ["a.one"] } })] });
    assert.deepEqual((await (await Akb.open<any>(d)).get(owner, "plain.memo"))!.data.see, ["a.one"]);
    const said = JSON.stringify((await fails("INVALID_SCHEMA", kb.setSchema(bot("b"), memo(["by"])))).detail); assert.match(said, /plain\.memo/); assert.doesNotMatch(said, /merger/);
    assert.match(JSON.stringify((await fails("INVALID_SCHEMA", kb.setSchema(owner, memo(["by"])))).detail), /merger/);
    await kb.close();
  });

  test("what something rests on cannot go away under it, whichever way", async t => {
    const { kb, put } = await setup(), rests = (key: string, on: string[], more: object = {}) => ({ op: "create", kind: "article", key, title: key.replaceAll(".", " "), data: { body: "Text", depends_on: on }, ...more }) as Op;
    const end = (key: string, base = 1, more: object = {}) => put({ op: "retire", key, base, ...more } as Op), refused = async (p: Promise<unknown>, about: RegExp) => assert.match((await fails("BROKEN_REFERENCE", p)).message, about);
    // Under the name of what it replaced.
    await put(fact("a.old", 30), rests("a.guide", ["a.old"])); await put({ ...fact("a.fresh", 31), op: "supersede", replaces: [{ key: "a.old", base: 1 }] } as Op);
    await refused(end("a.fresh"), /^a\.guide@1 still rests on a\.fresh; supersede it, or change that first$/);
    // A version that has not started, and one a temporary version hides for now.
    await put(fact("b.old", 30), rests("b.guide", [])); await put({ op: "update", key: "b.guide", base: 1, set: { data: { depends_on: ["b.old"] } }, valid: { from: "2027-01-01" } });
    await refused(end("b.old"), /^b\.guide@2 still rests/); await refused(end("b.old", 1, { from: "2027-06-01" }), /^b\.guide@2 still rests/);
    await put(fact("c.one", 30), rests("c.guide", ["c.one"])); await put({ op: "update", key: "c.guide", base: 1, set: { data: { body: "Holiday", depends_on: null } }, override: true, valid: { from: "2026-12-01", to: "2026-12-20" } });
    await refused(end("c.one"), /^c\.guide@1 still rests/);
    // Undo: of what made it, of the edit that let go of it, and of the replacement that still answers to its name.
    const made = await put(fact("d.old", 30)); await put(rests("d.guide", ["d.old"])); await refused(kb.undo(owner, made.id, "x"), /^d\.guide@1 still rests on d\.old/);
    const free = await put({ op: "update", key: "d.guide", base: 1, set: { data: { depends_on: null } } }); await end("d.old");
    await refused(kb.undo(owner, free.id, "x"), /^d\.guide rests on d\.old, which has nothing now; bring that back first, or submit the earlier text without it$/);
    await put(fact("e.old", 30, { valid: { to: "2026-12-05" } })); const heir = await put({ ...fact("e.fresh", 31, { valid: { from: "2026-12-05" } }), op: "supersede", replaces: [{ key: "e.old", base: 1 }] } as Op);
    await put(rests("e.guide", ["e.old"]));
    // The UNION of entries touched by undo can return the successor or predecessor first.
    const naming = Snapshot.prototype.naming;
    for (const first of ["e.fresh", "e.old"]) {
      const order = t.mock.method(Snapshot.prototype, "naming", function(this: Snapshot, ids: Set<string>) {
        return naming.call(this, ids).sort((a, b) => Number(b.on.key === first) - Number(a.on.key === first));
      });
      await refused(kb.undo(owner, heir.id, "x"), /^e\.guide@1 still rests on e\.old/);
      order.mock.restore();
    }
    // An end date: resting on what ends sooner, and staying longer than it does.
    await put(fact("f.old", 30, { valid: { to: "2026-12-20" } }));
    await refused(put(rests("f.guide", ["f.old"])), /^f\.guide rests on f\.old, which has nothing from 2026-12-20T00:00:00\.000Z; end it by then, or rest it on something that stays$/);
    await put(rests("f.guide", ["f.old"], { valid: { to: "2026-12-20" } })); await refused(put({ op: "update", key: "f.guide", base: 1, set: {}, valid: { to: "2026-12-25" } }), /nothing from 2026-12-20/);
    // Replaced and ended in one step: the name it had still counts.
    await put(fact("g.old", 30), rests("g.guide", ["g.old"]));
    await refused(put({ ...fact("g.fresh", 31), op: "supersede", replaces: [{ key: "g.old", base: 1 }] } as Op, { op: "retire", key: "g.fresh", base: 1, from: "2027-01-01" }), /^g\.guide@1 still rests on g\.old/);
    // The ways out: replace it, let go of it, or end both together.
    await put({ ...fact("a.last", 32), op: "supersede", replaces: [{ key: "a.fresh", base: 1 }] } as Op);
    await put({ op: "update", key: "a.guide", base: 1, set: { data: { depends_on: null } } }); await end("a.last");
    await put({ op: "retire", key: "c.one", base: 1 }, { op: "retire", key: "c.guide", base: 2 });
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("a gap that was there before stops nobody, erasing always works, and a refusal names nothing hidden", async () => {
    const { kb, put } = await setup(project({ kinds: { care: { spaces: ["user"], fields: { text: { type: "string" }, depends_on: { "x-akb-relation": "requires" } } } } })), staff = bot("staff"), evidence = [{ type: "document" as const, ref: "m" }];
    // A package may say that an entry rests on something it does not bring.
    await importBundle(kb, owner, { akb: "1.0", package: { name: "pack", version: "1.0.0", needs: ["not.here"] }, entries: [{ key: "p.guide", kind: "article", title: "Pack guide", data: { body: "b", depends_on: ["not.here"] } }] });
    await put({ op: "update", key: "p.guide", base: 1, set: { title: "Better" } }, { op: "update", key: "p.guide", base: 1, set: { data: { body: "c" } }, valid: { from: "2027-01-01" } });
    assert.equal((await kb.get(owner, "p.guide"))!.basis_missing, true);
    // Erasing one memory leaves the others standing. They say that something is missing, not what, and can still be edited.
    const mine = { space: "user:42" }, note = (key: string, more: object = {}): Op => ({ op: "create", ...mine, kind: "care", key, title: key.replaceAll(".", " "), data: { text: key, ...more } });
    await put(note("n.health"), note("n.plan", { depends_on: ["n.health"] }));
    await fails("BROKEN_REFERENCE", put({ op: "retire", ...mine, key: "n.health", base: 1 }));
    assert.deepEqual(await kb.forget(owner, "user:42", "n.health"), { erased: 1, still_in: ["n.plan"] });
    const left = (await kb.get(owner, "n.plan"))!; assert.deepEqual([left.basis_missing, left.data], [true, { text: "n.plan" }]);
    await put({ op: "update", ...mine, key: "n.plan", base: 1, set: { title: "Plan" } }); await put({ op: "retire", ...mine, key: "n.plan", base: 2 });
    // Someone who may not read the entry that is in the way hears only that there is one.
    await put(fact("x.one", 1), { op: "create", kind: "article", key: "merger.plan", title: "Merger", audience: "restricted", data: { body: "b", depends_on: ["x.one"] } });
    assert.doesNotMatch((await fails("DENIED", kb.submit(staff, { ops: [{ op: "retire", key: "x.one", base: 1 }], reason: "r", evidence }))).message, /merger/);
    // Nor what an entry rests on, when that was hidden since and ends before the edit would.
    await put(fact("merger.date", 1, { valid: { to: "2027-06-01" } }), { op: "create", kind: "article", key: "y.guide", title: "Y", valid: { to: "2027-06-01" }, data: { body: "b", depends_on: ["merger.date"] } });
    await put({ op: "update", key: "merger.date", base: 1, set: { audience: "restricted" } });
    const e = await fails("BROKEN_REFERENCE", kb.submit(staff, { ops: [{ op: "update", key: "y.guide", base: 1, set: { title: "Yy" }, valid: { to: "2027-07-01" } }], reason: "r", evidence })); assert.doesNotMatch(JSON.stringify([e.message, e.detail]), /merger/); assert.match(e.message, /^y\.guide rests on something that has nothing from 2027-06-01/);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("an import leaves nothing out unless the package says that it comes from elsewhere", async () => {
    const guide = (rests: string[], needs?: string[], version = "1.0.0") => ({ akb: "1.0" as const, package: { name: "pack", version, ...(needs ? { needs } : {}) }, entries: [{ key: "p.guide", kind: "article", title: "Pack guide", data: { body: "b", depends_on: rests } }] });
    const { kb, put } = await setup();
    // Refused in a dry run as well, with every way out.
    for (const dryRun of [true, false]) { const e = await fails("BROKEN_REFERENCE", importBundle(kb, owner, guide(["not.here"]), { dryRun })); assert.match(e.message, /^p\.guide names not\.here, which is neither in this package nor here; .*needs/); }
    assert.equal(await kb.get(owner, "p.guide"), null);
    // Declared, it is let in, and reported each time until it is there.
    const b = guide(["not.here"], ["not.here"]);
    for (const dryRun of [true, false, false]) assert.deepEqual((await importBundle(kb, owner, b, { dryRun })).plan.missing, ["not.here"]);
    assert.equal((await kb.get(owner, "p.guide"))!.basis_missing, true);
    await put(fact("not.here", 1)); assert.deepEqual((await importBundle(kb, owner, b)).plan.missing, []); assert.equal((await kb.get(owner, "p.guide"))!.basis_missing, undefined);
    // To say that it comes from elsewhere is no way to leave a gap once it is here: this one ends too soon.
    await put(fact("ends.soon", 2, { valid: { to: "2026-12-20" } }));
    await fails("BROKEN_REFERENCE", importBundle(kb, owner, guide(["ends.soon"], ["ends.soon"], "1.1.0")));
    // What this caller may not see reads the same as what is not there.
    await put(fact("secret.plan", 3, { audience: "restricted" }));
    const say = async (key: string) => (await fails("BROKEN_REFERENCE", importBundle(kb, { ...owner, audience: "internal" }, guide([key], undefined, "1.2.0")))).message.replaceAll(key, "it"); assert.equal(await say("secret.plan"), await say("no.such"));
    // The declaration is part of what the seal covers.
    assert.notEqual(bundleDigest(b), bundleDigest(guide(["not.here"]))); await fails("BAD_DIGEST", importBundle(kb, owner, { ...b, digest: bundleDigest(guide(["not.here"])) }));
    // An export says itself what it leaves out, under the name it has now, so it can be imported.
    await put(fact("x.old", 1), { op: "create", kind: "article", key: "x.guide", title: "X", data: { body: "b", depends_on: ["x.old", "not.here"] } }); await put({ ...fact("x.fresh", 2), op: "supersede", replaces: [{ key: "x.old", base: 1 }] } as Op);
    const out = await exportBundle(kb, owner, { name: "x-pack", version: "1.0.0", prefix: "x" }), clock = () => new Date("2026-12-02T00:00:00Z"), other = await Akb.open<any>(await make(), { clock }); assert.deepEqual(out.package.needs, ["not.here"]);
    assert.deepEqual((await importBundle(other, owner, out)).plan.missing, ["not.here"]); assert.deepEqual((await other.get(owner, "x.guide"))!.data.depends_on, ["x.fresh"]);
    // What a market has of its own is found there, also by someone with access to nothing else.
    await put(fact("eu.rate", 7, { space: "market:eu" })); const eu: Actor = { ...owner, spaces: ["market:eu"] }, market = { ...guide(["eu.rate"]), entries: [{ key: "eu.guide", space: "market:eu", kind: "article", title: "Guide", data: { body: "b", depends_on: ["eu.rate"] } }] };
    assert.deepEqual((await importBundle(kb, eu, market)).plan.missing, []); assert.equal((await exportBundle(kb, eu, { name: "eu", version: "1.0.0", spaces: ["market:eu"] })).package.needs, undefined);
    // Sets installed at startup report it too.
    const told: string[][] = []; await openAkb({ db: await make(), clock, sets: [out], onSet: (_, plan) => told.push(plan.missing) }); assert.deepEqual(told, [["not.here"]]);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close(); await other.close();
  });

  test("erasing says which entries still hold the name, as far as the caller may see", async () => {
    const mine = { space: "user:42" }, { kb, put } = await setup(project({ kinds: { care: { spaces: ["user"], fields: { text: { type: "string" }, aside: { type: "string", "x-akb-audience": "restricted" }, depends_on: { "x-akb-relation": "requires" } } } } }));
    const note = (key: string, data: object, more: object = {}): Op => ({ op: "create", ...mine, kind: "care", key, title: key.replaceAll(".", " "), data: { text: key, ...data }, ...more }) as Op;
    await put(note("ann.smith", {}), note("n.rests", { depends_on: ["ann.smith"] }), note("n.says", { text: "Ask about ann.smith." }), note("n.once", { text: "ann.smith@1" }), note("n.other", { text: "ann.smithson, ann.smith.jr and joann.smith" }),
      note("n.aside", { aside: "ann.smith" }), note("n.secret", { text: "ann.smith" }, { audience: "restricted" }), fact("m.main", 1));
    await put({ op: "update", ...mine, key: "n.once", base: 1, set: { data: { text: "nobody" } } });
    const helper: Actor = { ...owner, id: "hal", roles: ["editor"], audience: "internal" }, more = "Entries you may not see can hold it too.";
    // Someone who does not see everything always reads the same sentence, whether there is more or not.
    const copy = await kb.rehearse(); assert.deepEqual(await copy.forget(helper, "user:42", "ann.smith"), { erased: 1, still_in: ["n.once", "n.rests", "n.says"], note: more });
    assert.deepEqual(await copy.forget(helper, "user:42", "n.other"), { erased: 1, still_in: [], note: more }); await copy.close();
    // History counts: an edit does not take the name out of the version before it.
    const gone = await kb.forget(owner, "user:42", "ann.smith"); assert.deepEqual(gone, { erased: 1, still_in: ["n.aside", "n.once", "n.rests", "n.says", "n.secret"] });
    // Asked again it still says so, until those are erased as well. Then the name is nowhere in the space.
    assert.deepEqual(await kb.forget(owner, "user:42", "ann.smith"), { erased: 0, still_in: gone.still_in });
    for (const key of gone.still_in) await kb.forget(owner, "user:42", key);
    assert.deepEqual(await kb.forget(owner, "user:42", "ann.smith"), { erased: 0, still_in: [] }); assert.doesNotMatch(JSON.stringify(await kb.dump()), /(?<!jo)ann\.smith(?!son|\.jr)/);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("erasing also names proposals that hold the name", async () => {
    const mine = { space: "user:42" }, { kb } = await setup(project({ approval: { memory: { approvers: 1 } } })), helper = bot("helper", { spaces: ["user:42"] });
    const wish = (key: string, value: string, audience = "internal"): Op => ({ op: "create", ...mine, kind: "preference", key, title: key.replaceAll(".", " "), audience, data: { topic: key, value } });
    const { id } = await kb.submit(helper, { ops: [wish("ann.smith", "tea")], reason: "r", evidence: [{ type: "document", ref: "m" }] }); await kb.review(owner, id, "approve");
    const { id: no } = await kb.submit(helper, { ops: [wish("p.waits", "as ann.smith does")], reason: "r", evidence: [{ type: "document", ref: "m" }] }); await kb.review(owner, no, "reject", "no");
    assert.deepEqual(await kb.forget(owner, "user:42", "ann.smith"), { erased: 1, still_in: ["p.waits"] });
    await kb.forget(owner, "user:42", "p.waits"); assert.deepEqual(await kb.forget(owner, "user:42", "ann.smith"), { erased: 0, still_in: [] });
    // Why something was published, on what evidence, and what it was told apart from can hold it too.
    const { kb: open } = await setup(), memo = (key: string) => wish(key, key);
    await open.submit(owner, { reason: "As ann.smith said", ops: [memo("q.why")] }); await open.submit(owner, { reason: "r", evidence: [{ type: "conversation", ref: "c", quote: "I am ann.smith" }], ops: [memo("q.quote")] }); await open.submit(owner, { reason: "r", ops: [{ ...memo("q.apart"), distinct_from: ["ann.smith"] } as Op, memo("q.plain")] });
    assert.deepEqual((await open.forget(owner, "user:42", "ann.smith")).still_in, ["q.apart", "q.quote", "q.why"]); await kb.close(); await open.close();
  });

  test("who may read an entry today decides what of its past is read, and what names it", async () => {
    const { kb, put } = await setup(), staff = bot("staff"), ed: Actor = { id: "ed", kind: "human", roles: ["editor"], audience: "internal" };
    const link = (key: string, more: object): Op => ({ op: "create", kind: "article", key, title: key.replaceAll(".", " "), data: { body: "Text", ...more } }), hide = (key: string, base = 1): Op => ({ op: "update", key, base, set: { audience: "restricted" } });
    await put(fact("merger.date", 30), fact("a.open", 1)); await put(link("b.guide", { depends_on: ["merger.date", "a.open"], part_of: ["merger.date"] })); const then = await kb.head(), before = "2026-12-01T10:00:20.000Z";
    await put({ ...fact("c.one", 5), distinct_from: ["merger.date", "a.open"] } as Op); await kb.submit(owner, { reason: "r", evidence: [{ type: "entry", ref: "merger.date@1" }, { type: "entry", ref: "a.open@1" }, { type: "document", ref: "memo" }], ops: [fact("c.two", 6)] });
    await kb.warm(); await put(hide("merger.date"));
    const all = async () => JSON.stringify([await kb.get(staff, "b.guide", { known: then }), await kb.get(staff, "b.guide", { known: then, raw: true }), await kb.get(staff, "merger.date", { known: then }), await kb.get(staff, "merger.date", { at: before }), await kb.list(staff, { known: then }), await kb.list(staff, { at: before }), await kb.changes(staff, { since: then }), await kb.changes(staff, { since: 0 }), await kb.history(staff, "merger.date"),
      await kb.trace(staff, "c.two"), await kb.published(ed), (await kb._live(ed, ["main"])).map((r) => r.data), await kb.search(staff, "merger date", { at: before })]) + await kb.as(staff).changes(then) + await kb.as(staff).read(["c.two", "b.guide@1"], { why: true });
    const seen = await all(); assert.doesNotMatch(seen, /merger/); assert.match(seen, /"distinct_from":\["a\.open"\]/); assert.match(seen, /a\.open@1.*memo/);
    assert.match(JSON.stringify([await kb.published(owner), await kb.get(owner, "merger.date", { known: then }), await kb.changes(owner, { since: then })]), /distinct_from":\["merger\.date.*merger\.date@1.*"merger\.date"/);
    // Gone, it is judged by who could read it last.
    await put({ op: "update", key: "b.guide", base: 1, set: { data: { body: "Plain.", depends_on: ["a.open"] } } }); await put({ op: "retire", key: "merger.date", base: 2 });
    assert.doesNotMatch(await all(), /merger/); await fails("BROKEN_REFERENCE", exportBundle(kb, ed, { name: "p", version: "1.0.0" }).then(() => put(link("x.y", { depends_on: ["merger.date"] }))));
    // An old name leads nowhere for someone who could never read anything under it, not even to an open entry that replaced it.
    await put(fact("falcon.date", 30, { audience: "restricted" })); await put({ ...fact("wing.date", 31), op: "supersede", replaces: [{ key: "falcon.date", base: 1 }] } as Op);
    await put(link("d.guide", { body: "On {{falcon.date}}.", depends_on: ["falcon.date"] }));
    const d = JSON.stringify([await kb.get(staff, "d.guide"), await kb.get(staff, "d.guide", { raw: true }), await kb.history(staff, "d.guide"), (await exportBundle(kb, staff, { name: "p", version: "1.0.0", kinds: ["article", "fact"], prefix: "wing" })).entries]); assert.doesNotMatch(d, /falcon/); assert.match(d, /On \[unavailable d\.guide@1 #1\]/); assert.doesNotMatch(d, /depends_on|"citations":\["d\.guide@1","wing/);
    // Whoever could read it once finds what replaced it, under the name that has.
    await put(fact("crow.date", 30)); await put(hide("crow.date")); await put({ ...fact("nest.date", 32), op: "supersede", replaces: [{ key: "crow.date", base: 2 }] } as Op); await put(link("d.note", { body: "On {{crow.date}}.", depends_on: ["crow.date"] }));
    const n = JSON.stringify([await kb.get(staff, "d.note"), await kb.get(staff, "d.note", { raw: true }), await kb.history(staff, "d.note")]); assert.doesNotMatch(n, /crow/); assert.match(n, /On 32 days.*On \{\{nest\.date\}\}.*"depends_on":\["nest\.date"\]/);
    assert.deepEqual((await kb.get(owner, "d.guide", { raw: true }))!.data.depends_on, ["falcon.date"]);
    // A field that is not for a reader tells them nothing through what it names either.
    await put(fact("e.pub", 1, { audience: "public" }), { ...link("e.page", { depends_on: ["e.pub"] }), audience: "public" } as Op);
    assert.deepEqual([(await kb.trace(visitor, "e.pub"))!.used_by, (await kb.trace(staff, "e.pub"))!.used_by], [[], ["e.page@1"]]);
    await kb.close();
  });

  test("text with the old name of a hidden fact reads as it does for any hidden fact, and never points to what replaced it", async () => {
    const { kb, put } = await setup(), staff = bot("staff"), evidence = [{ type: "document" as const, ref: "m" }];
    await put(fact("falcon.date", 30, { audience: "restricted" }), fact("old.date", 20)); await put({ ...fact("wing.date", 31), op: "supersede", replaces: [{ key: "falcon.date", base: 1 }] } as Op, { ...fact("new.date", 21), op: "supersede", replaces: [{ key: "old.date", base: 1 }] } as Op);
    // The same page twice: one has the old name of what was hidden, the other of what was open.
    for (const [key, old] of [["p.shut", "falcon.date"], ["p.open", "old.date"]] as const) await put({ op: "create", kind: "article", key, title: `Zebra ${key}`, data: { body: `Due in {{${old}}}.`, depends_on: [old] } });
    for (const warm of [false, true]) {
      if (warm) await kb.warm();
      const page = (await kb.get(staff, "p.shut"))!; assert.deepEqual([page.data, page.citations, page.unresolved, page.basis_missing], [{ body: "Due in [unavailable]." }, ["p.shut@1"], true, true]);
      const open = (await kb.get(staff, "p.open"))!; assert.deepEqual([open.data.body, open.citations, open.unresolved, open.basis_missing], ["Due in 21 days.", ["p.open@1", "new.date@1"], undefined, undefined]);
    }
    for (const [key, hidden] of [["p.shut", true], ["p.open", false]] as const) for (const [what, said] of Object.entries({ read: await kb.as(staff).read([key]), search: JSON.stringify((await kb.search(staff, `zebra ${key}`)).filter((h) => h.key === key)), context: (await kb.context(staff, { query: `zebra ${key}` })).text.split("\n\n").find((x) => x.startsWith(`[${key}@`)) ?? "", ask: (await kb.as(staff).ask(key)).text.split(/\n(?=\S)/).filter((x) => x.includes(`Zebra ${key}`)).join("\n") })) {
      assert.match(said, hidden ? /\[unavailable\]/ : /21 days/, `${what}: ${said}`); if (hidden) assert.doesNotMatch(said, /falcon|wing|31/, `${what}: ${said}`);
    }
    // A citation of the old name, a guess at it in new text and an export answer as if it had never been.
    const gone = async (key: string) => JSON.stringify([await kb.check(staff, { citations: [`${key}@1`], reference: "r" }), await kb.get(staff, key), await kb.trace(staff, key), await fails("BROKEN_REFERENCE", kb.submit(staff, { reason: "r", evidence, ops: [{ op: "create", kind: "article", key: "n.page", title: "N", data: { body: `{{${key}}}` } }] })).then((e) => [e.message, e.detail])]).replaceAll(key, "it").replace(/"at":"[^"]*"/, "");
    assert.equal(await gone("falcon.date"), await gone("never.was"));
    assert.deepEqual((await kb.trace(staff, "wing.date"))!.shown_in, []); assert.deepEqual((await kb.trace(staff, "wing.date"))!.used_by, []); assert.deepEqual((await kb.trace(owner, "wing.date"))!.shown_in, ["p.shut@1"]);
    const e = await fails("BROKEN_REFERENCE", exportBundle(kb, staff, { name: "p", version: "1.0.0" })); assert.match(e.message, /^p\.shut@1 embeds a fact that is gone or not for you/);
    // A reviewer who may not know the name is not shown the change that has it, and an edit of the text around it keeps it.
    await kb.submit(staff, { reason: "r", evidence, ops: [{ op: "update", key: "p.shut", base: 1, set: { data: { body: "Now due in [unavailable p.shut@1 #1]." } } }] });
    assert.equal((await kb.get(owner, "p.shut", { raw: true }))!.data.body, "Now due in {{falcon.date}}."); assert.deepEqual((await kb.get(owner, "p.shut"))!.citations, ["p.shut@2", "wing.date@1"]);
    await kb.close();
  });

  test("the review screen names nothing its reader may not know, and a mark's number is no change", async () => {
    const { kb, put } = await setup(), ed: Actor = { id: "ed", kind: "human", roles: ["editor"], audience: "internal" }, see = async (who: Actor, path: string) => { const r = await akbReview(kb, { authenticate: () => who })(new Request(`https://x.test/api/${path}`)); assert.equal(r.status, 200); return r.text(); };
    await put(fact("falcon.date", 30, { audience: "restricted" }), fact("owl.date", 9)); await put({ ...fact("wing.date", 31), op: "supersede", replaces: [{ key: "falcon.date", base: 1 }] } as Op);
    await put({ op: "create", kind: "policy", key: "p.rule", title: "Rule", data: { statement: "By {{falcon.date}}, on {{owl.date}}.", depends_on: ["falcon.date"] } } as Op);
    await put({ op: "update", key: "p.rule", base: 1, set: { title: "Rules" } });
    await kb.submit(bot("bo"), { reason: "r", evidence: [{ type: "document", ref: "m" }], ops: [{ op: "update", key: "p.rule", base: 2, set: { title: "The rule" } }] });
    for (const path of ["pending", "published", "entry?key=p.rule"]) assert.doesNotMatch(await see(ed, path), /falcon|wing\.date.{0,40}p\.rule/, path);
    const { entry, past } = JSON.parse(await see(ed, "entry?key=p.rule")); assert.equal(entry.fields.find((f: any) => f.field === "statement").after, "By [unavailable], on 9 days."); assert.deepEqual(past[0].fields.map((f: any) => f.field), ["title"]);
    await kb.close();
  });

  test("a new store takes no schema that holds a mark", async () => {
    await fails("INVALID", setup(project({ kinds: { memo: { fields: { body: { type: "string", default: "See [unavailable a.one@1 #1]" } } } } })));
  });

  test("a tie that a writer cannot see outlives their edit, unless they take out its mark", async () => {
    const { kb, put } = await setup(), staff = bot("staff"), eu = bot("eu", { spaces: ["market:eu"] }), doc = { source: "document:m" }, evidence = [{ type: "document" as const, ref: "m" }];
    await put(fact("merger.date", 30), fact("a.open", 1)); await put({ op: "create", kind: "article", key: "b.guide", title: "Guide", data: { body: "b", depends_on: ["merger.date", "a.open"] } }); await put({ op: "update", key: "merger.date", base: 1, set: { audience: "restricted" } });
    await kb.as(staff).write({ key: "b.guide@1", data: { depends_on: null } }, doc); assert.deepEqual((await kb.get(owner, "b.guide"))!.data.depends_on, ["merger.date"]);
    // Someone with access to one market only reads a mark for a fact of main, and edits the text around it.
    await put(fact("secret.margin", 62), fact("eu.rate", 7, { space: "market:eu" })); await put({ op: "create", kind: "article", space: "market:eu", key: "eu.note", title: "Note", data: { body: "It is {{secret.margin}} here, or {{eu.rate}}, never {{secret.margin}} more.", summary: "Short" } });
    const at = { spaces: ["market:eu"] }, body = async (who: Actor) => (await kb.get(who, "eu.note", { ...at, raw: true }))!.data.body, stored = () => body(owner), mark = (rev: number, n = 1, key = "eu.note") => `[unavailable market:eu/${key}@${rev} #${n}]`, text = `It is ${mark(1)} here, or {{eu.rate}}, never ${mark(1, 3)} more.`;
    assert.equal(await body(eu), text); assert.doesNotMatch(JSON.stringify([await kb.history(eu, "eu.note", { space: "market:eu" }), await kb.published({ ...eu, kind: "human", roles: ["editor"] }), await kb.as(eu).read(["market:eu/eu.note"], { why: true })]), /secret/);
    await fails("BROKEN_REFERENCE", exportBundle(kb, eu, { name: "p", version: "1.0.0", spaces: ["market:eu"] })).then((e) => assert.doesNotMatch(JSON.stringify([e.message, e.detail]), /secret/));
    const set = (base: number, now: string) => kb.submit(eu, { reason: "r", evidence, ops: [{ op: "update", space: "market:eu", key: "eu.note", base, set: { data: { body: now } } }] });
    await set(1, `Today it is ${mark(1, 3)}, or {{eu.rate}}.`); assert.equal(await stored(), "Today it is {{secret.margin}}, or {{eu.rate}}.");
    // Written back as they read it, in words, the tie holds as it does for anyone else.
    await kb.as(eu).write({ key: "market:eu/eu.note@2", data: { body: "In the EU it is 62 days, or 7 days, always." } }, doc); assert.equal(await stored(), "In the EU it is {{secret.margin}}, or {{eu.rate}}, always.");
    await kb.as(eu).write({ key: "market:eu/eu.note@3", title: "Better" }, doc); assert.match(String(await stored()), /secret\.margin/);
    // A mark stands for nothing but a fact in a version of this entry that they may read. Nobody writes one anywhere else.
    const refused = async (p: Promise<unknown>) => assert.match((await fails("INVALID", p)).message, /^\[unavailable …\] works only in an edit of the entry it was read in/), m = mark(4), one = (op: object, more: object = {}) => kb.submit(eu, { reason: "r", evidence, ops: [{ space: "market:eu", key: "eu.note", base: 4, op: "update", set: {}, ...op } as Op], ...more });
    for (const no of [mark(4, 2), mark(4, 9), mark(9), mark(4, 1, "eu.other"), "[unavailable secret.margin@1 #1]", "[unavailable 1]", "[unavailable]"]) await refused(set(4, `It is ${no}.`));
    const made = { op: "create", kind: "article", key: "eu.new", title: "New", data: { body: `It is ${m}.` }, base: undefined, set: undefined };
    for (const op of [made, { ...made, op: "supersede", replaces: [{ space: "market:eu", key: "eu.note", base: 4 }] }, { set: { title: m } }, { set: { tags: [m] } }]) await refused(one(op));
    await refused(one({ set: { title: "T" } }, { reason: m })); await refused(one({ set: { title: "T" } }, { evidence: [{ type: "document", ref: "m", quote: m }] })); await refused(kb.signal(eu, { kind: "wrong", key: "eu.note", space: "market:eu", note: m }));
    for (const key of ["eu.note", "eu.new"]) await refused(importBundle(kb, owner, { akb: "1.0", package: { name: "p", version: "1.0.0" }, entries: [{ key, space: "market:eu", kind: "article", title: "Better", data: { body: m } }] }, { conflicts: "theirs" }));
    // A reviewer who may know the name reads the change with it.
    await kb.setSchema(owner, project({ approval: { knowledge: { approvers: 1 } } })); const { id } = await set(4, `Maybe ${mark(4)}.`), waits = async (who: Actor) => JSON.stringify((await kb.pending(who)).map((p) => p.ops));
    assert.match(await waits(owner), /Maybe \{\{secret\.margin\}\}/); assert.match(await waits(eu), /Maybe \[unavailable market:eu\/eu\.note@4 #1\]/); await kb.review(owner, id, "approve"); assert.equal(await stored(), "Maybe {{secret.margin}}.");
    // One who may not know it reads the mark, like the author.
    await set(5, `Perhaps ${mark(5)}.`); const near: Actor = { id: "ed", kind: "human", roles: ["editor"], audience: "internal", spaces: ["market:eu"] }; assert.match(await waits(near), /Perhaps \[unavailable market:eu\/eu\.note@5 #1\]/); assert.doesNotMatch(await waits(near), /secret/);
    await kb.review(owner, (await set(5, "Ask us.")).id, "approve"); assert.equal(await stored(), "Ask us."); assert.deepEqual((await kb.trace(owner, "secret.margin"))!.shown_in, []);
    // A mark stands for the fact of the version it was read in, whatever the edit builds on.
    await kb.setSchema(owner, project({ version: "1.0.1" })); await put(fact("secret.rate", 63), { op: "create", kind: "article", space: "market:eu", key: "eu.plan", title: "Plan", data: { body: "Now {{secret.margin}}." } });
    await put({ op: "update", space: "market:eu", key: "eu.plan", base: 1, valid: { from: "2027-06-01" }, set: { data: { body: "Then {{secret.rate}}." } } });
    const plan = (valid: object, now: string) => kb.submit(eu, { reason: "r", evidence, ops: [{ op: "update", space: "market:eu", key: "eu.plan", base: 2, valid, set: { data: { body: now } } }] }), said = async (day: string) => (await kb.get(owner, "eu.plan", { ...at, raw: true, at: day }))!.data.body;
    await plan({ from: "2027-01-01", to: "2027-02-01" }, `In January ${mark(1, 1, "eu.plan")}.`); assert.equal(await said("2027-01-10"), "In January {{secret.margin}}."); assert.equal(await said("2027-07-01"), "Then {{secret.rate}}.");
    await kb.close();
  });

  test("two edits meet by what is stored, and what a writer cannot see is never told", async () => {
    const eu = bot("eu", { spaces: ["market:eu"] }), at = { spaces: ["market:eu"], raw: true }, { kb, put } = await setup(), doc = { source: "document:m" }; await put(fact("s.a", 61), fact("s.b", 62), fact("s.c", 61));
    const note = (key: string, data: object): Op => ({ op: "create", kind: "article", space: "market:eu", key, title: key, data }) as Op, edit = (key: string, data: object, base = 1): Op => ({ op: "update", space: "market:eu", key, base, set: { data } }) as Op;
    const say = (key: string, data: Json) => kb.as(eu).write({ key: `market:eu/${key}@1`, data }, doc), stored = async (key: string) => (await kb.get(owner, key, at))!.data, mark = (key: string, n = 1, rev = 1) => `[unavailable market:eu/${key}@${rev} #${n}]`;
    // Someone put another hidden fact into the same text.
    await put(note("n.swap", { body: "A {{s.a}}" })); await put(edit("n.swap", { body: "A {{s.b}}" }));
    for (const body of [`Really ${mark("n.swap")}`, "Really 61 days"]) { const e = await fails("CONFLICT", say("n.swap", { body })); assert.match(e.message, /this part changed in a way you cannot see; read it again/); assert.doesNotMatch(e.message, /62|s\.b/); }
    assert.equal((await stored("n.swap")).body, "A {{s.b}}");
    // An edit elsewhere moves the numbers, and the mark still stands for what they read.
    await put(note("n.shift", { body: "A {{s.a}}", summary: "s" })); await put(edit("n.shift", { summary: "{{s.b}} sum" }));
    await say("n.shift", { body: `Really ${mark("n.shift")}` }); assert.deepEqual(await stored("n.shift"), { body: "Really {{s.a}}", summary: "{{s.b}} sum" });
    await put(note("n.part", { body: "A {{s.a}}", summary: "s" })); await put(edit("n.part", { body: "A {{s.b}}" })); assert.match((await say("n.part", { summary: "t" })).text, /Kept a change made since you read market:eu\/n\.part@1: a part you cannot see/);
    // Two that say the same: words are left as words, and nothing tells that two marks are one fact.
    await put(note("n.same", { body: "A {{s.a}} B {{s.c}}" })); await put(note("n.once", { body: "A {{s.a}} B {{s.a}}" }));
    const plain = async (key: string) => (await fails("CONFLICT", say(key, { body: "B 61 days first" }))).message.replaceAll(key, "it"); assert.match(await plain("n.same"), /body has \[unavailable market:eu\/it@1 #1\], a fact you cannot see, and yours has not/); assert.equal(await plain("n.same"), await plain("n.once"));
    await kb.as(eu).write({ key: "market:eu/n.same@1", data: { body: "B 61 days first" }, distinct_from: [mark("n.same", 1), mark("n.same", 2)] }, doc); assert.equal((await stored("n.same")).body, "B 61 days first");
    await put(note("n.twice", { body: "A {{s.a}} B {{s.a}}" }), note("n.two", { body: "A {{s.a}} B {{s.b}}" })); const other = async (key: string) => String((await kb.get(eu, key, at))!.data.body).replaceAll(key, ""); assert.equal(await other("n.twice"), await other("n.two"));
    // A mark of an earlier version stands for what it said then. If that is gone, the refusal does not name it.
    await put(note("n.gone", { body: "A {{s.d}}" }), fact("s.d", 5)); await put(edit("n.gone", { body: "Plain" })); await put({ op: "retire", key: "s.d", base: 1 });
    assert.doesNotMatch(JSON.stringify(await refusal(kb.submit(eu, { reason: "r", evidence: [{ type: "document", ref: "m" }], ops: [edit("n.gone", { body: mark("n.gone") }, 2)] })).then((e) => [e.message, e.detail])), /s\.d/);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("text from before marks were refused, which only looks like one, stays editable", async () => {
    const driver = await make(), first = await Akb.open<any>(driver); await first.submit(owner, { reason: "r", ops: [fact("s.a", 1), { op: "create", kind: "article", key: "a.old", title: "Old", data: { body: "Prints XX, {{s.a}}" } }] });
    await driver.write(async (db) => {
      const [r] = await db.all("SELECT * FROM akb_revision WHERE entry_id=(SELECT id FROM akb_entry WHERE key='a.old')"), row = { ...r!, id: "x", rev: 2, data: String(r!.data).replace("XX", "[unavailable] and [unavailable 1]") }, names = Object.keys(row);
      await db.all(`INSERT INTO akb_revision (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`, Object.values(row) as any[]);
      await db.all("UPDATE akb_publication SET retired_seq=1 WHERE entry_id=?", [String(r!.entry_id)]); await db.all("INSERT INTO akb_publication (id, entry_id, revision_id, layer, valid_from, valid_to, published_seq) SELECT 'y', entry_id, id, layer, valid_from, valid_to, 1 FROM akb_revision WHERE id='x'");
    });
    const kb = await Akb.open<any>(driver), put = (base: number, body: string) => kb.submit(owner, { reason: "r", ops: [{ op: "update", key: "a.old", base, set: { data: { body } } }] });
    await put(2, "Still prints [unavailable] and [unavailable 1], {{s.a}}"); await fails("INVALID", put(3, "Now [unavailable 2]"));
    await kb.submit(owner, { reason: "r", ops: [{ op: "update", key: "a.old", base: 3, set: { title: "New" } }] }); assert.equal((await kb.get(owner, "a.old", { raw: true }))!.data.body, "Still prints [unavailable] and [unavailable 1], {{s.a}}");
    await kb.close();
  });

  test("a new market entry that would cover a hidden one waits, and the answer does not say why", async () => {
    const { kb, put } = await setup(), staff = bot("staff", { spaces: ["main", "market:eu"] }), eu = bot("eu", { spaces: ["market:eu"] }), evidence = [{ type: "document" as const, ref: "m" }];
    await put(fact("secret.date", 1, { audience: "restricted" }), fact("other.date", 1, { audience: "restricted" }), fact("open.date", 1, { audience: "public" }));
    const make = (who: Actor, key: string) => kb.submit(who, { reason: "r", evidence, ops: [fact(key, 2, { space: "market:eu" })] });
    // The same for one main holds for everyone as for one it hides: only that it waits, for whoever could judge anything there.
    const { id, ...hidden } = await make(eu, "secret.date"), { id: _, ...open } = await make(eu, "open.date");
    assert.deepEqual(hidden, { status: "pending", seq: null, reviews_needed: 1, review_by: ["owner"], citations: [] }); assert.deepEqual(hidden, open);
    const log = (await kb.dump()).tables.akb_event.filter((e) => e.object_id === id); assert.deepEqual(log.map((e) => [e.action, e.actor_id]), [["changeset.submitted", "eu"]]);
    assert.equal((await kb.as(eu).write({ key: "market:eu/other.date", title: "Other date", data: { value: 3 } }, { source: "document:m" })).text, "Waiting for review by owner: market:eu/other.date. Readers see no change until then.");
    // A rule that forbids it for what is hidden would give that away.
    await kb.setSchema(owner, project({ version: "1.1.0", policy: [{ when: { op: ["update"], key: ["shut.*"], actor: ["agent"] }, then: { deny: true } }] })); await put(fact("shut.date", 1, { audience: "restricted" }));
    const { id: __, ...shut } = await make(staff, "shut.date"); assert.deepEqual(shut, hidden);
    await kb.close();
  });

  test("whoever may not read what they would cover waits, whatever the policy lets them edit", async () => {
    const evidence = [{ type: "document" as const, ref: "m" }], make = (kb: Akb, who: Actor, key: string) => kb.submit(who, { reason: "r", evidence, ops: [fact(key, 2, { space: "market:eu" })] });
    const eu = bot("eu", { spaces: ["market:eu"] }), staff = bot("staff", { spaces: ["main", "market:eu"] }), person: Actor = { id: "pat", kind: "human", audience: "restricted", roles: ["editor"], spaces: ["market:eu"] };
    const { kb, put } = await setup(); await put(fact("a.date", 1), fact("b.date", 1), fact("c.date", 1), fact("secret.date", 1, { audience: "restricted" }));
    // No sign of who may read the hidden one either.
    const { id: _, ...inside } = await make(kb, eu, "a.date"), { id: __, ...secret } = await make(kb, eu, "secret.date"); assert.equal(inside.status, "pending"); assert.deepEqual(inside, secret);
    assert.equal((await make(kb, person, "b.date")).status, "pending");
    assert.equal((await make(kb, staff, "c.date")).status, "published"); assert.equal((await make(kb, eu, "new.date")).status, "published");
    // An edit that reaches further than the entry did covers more, and is judged as that.
    assert.equal((await kb.submit(eu, { reason: "r", evidence, ops: [fact("late.date", 2, { space: "market:eu", valid: { from: "2090-01-01" } })] })).status, "published"); await put(fact("late.date", 1));
    assert.equal((await kb.submit(eu, { reason: "r", evidence, ops: [{ op: "update", space: "market:eu", key: "late.date", base: 1, set: { data: { value: 3 } }, valid: { from: "2080-01-01" } }] })).status, "pending");
    await kb.close();
    // Even where the policy lets agents edit everything, and where they may enter main but not read the entry.
    const free = await setup(project({ version: "1.0.0", policy: [{ when: { actor: ["agent"] }, then: { auto: true } }] })); await free.put(fact("a.date", 1), fact("secret.date", 1, { audience: "restricted" }));
    for (const [who, key] of [[eu, "a.date"], [eu, "secret.date"], [staff, "secret.date"]] as const) assert.equal((await make(free.kb, who, key)).status, "pending");
    assert.equal((await make(free.kb, staff, "a.date")).status, "published"); await free.kb.close();
    // Whoever may read the hidden one, and whatever is asked or forbidden of agents for each audience, the answer is one and the same.
    const audiences = ["public", "internal", "restricted", "board"], auto = { when: {}, then: { auto: true as const } }, agent = (audience: string) => ({ actor: ["agent" as const], audience: [audience], space: ["main"] });
    for (const policy of [undefined, [auto], ...audiences.flatMap((a) => [[{ when: agent(a), then: { deny: true as const } }, auto], [{ when: agent(a), then: { review: 2, by: ["owner"] } }, auto]])]) {
      const { kb, put } = await setup(project({ audiences: { board: {}, restricted: { includes: ["internal", "board"] } }, ...(policy ? { policy } : {}) }));
      await put(...audiences.map((audience) => fact(`in.${audience}`, 1, { audience })), { op: "create", kind: "decision", key: "in.ruling", title: "Ruling", data: { decision: "Yes", rationale: "why" } });
      for (const [who, hides] of [[eu, [...audiences, "ruling"]], [staff, ["restricted", "board"]]] as const) {
        const said = []; for (const a of hides) { const { id: _, ...answer } = await make(kb, who, `in.${a}`); said.push(answer); }
        assert.equal(said[0]!.status, "pending"); for (const s of said) assert.deepEqual(s, said[0]);
        await Promise.all((await kb.pending(who)).map((p) => kb.withdraw(who, p.id)));
      }
      await kb.close();
    }
  });

  test("a refusal over who reads a tie names what the caller reads there, and otherwise only the field", async () => {
    const { kb, put } = await setup(), staff = bot("staff"), evidence = [{ type: "document" as const, ref: "m" }], widen = (who: Actor, key: string) => kb.submit(who, { reason: "r", evidence, ops: [{ op: "update", key, base: 1, set: { audience: "public" } }] });
    await kb.setSchema(owner, project({ kinds: { memo: { fields: { body: { type: "string" }, see: { "x-akb-relation": "link" } } } } }));
    await put(fact("old.name", 1, { audience: "restricted" }), fact("shut.name", 1)); await put({ ...fact("new.name", 2), op: "supersede", replaces: [{ key: "old.name", base: 1 }] } as Op);
    await put(...["old.name", "shut.name"].map((see, i): Op => ({ op: "create", kind: "memo", key: `m.${i}`, title: "M", data: { body: "b", see: [see] } }))); await put({ op: "update", key: "shut.name", base: 1, set: { audience: "restricted" } });
    const e = await fails("AUDIENCE_LEAK", widen(staff, "m.0")); assert.equal(e.message, "see of m.0 names something its readers may not know of"); assert.deepEqual(e.detail, { entry: "m.0", field: "see" });
    await put(fact("once.name", 1)); await put({ op: "update", key: "once.name", base: 1, set: { audience: "restricted" } }); await put({ ...fact("next.name", 2), op: "supersede", replaces: [{ key: "once.name", base: 2 }] } as Op); await put({ op: "create", kind: "memo", key: "m.2", title: "M", data: { body: "b", see: ["once.name"] } });
    const g = await fails("AUDIENCE_LEAK", widen(staff, "m.2")); assert.equal(g.message, "m.2 names next.name, which is internal; its readers may not know of it"); assert.deepEqual(g.detail, { entry: "m.2", names: "next.name" });
    const f = await fails("AUDIENCE_LEAK", widen(staff, "m.1")); assert.equal(f.message, "see of m.1 names something its readers may not know of"); assert.deepEqual(f.detail, { entry: "m.1", field: "see" });
    await kb.close();
  });

  test("an import says nothing of a package's hidden entries, and never drops them unseen", async () => {
    const { kb, put } = await setup(), ed: Actor = { id: "ed", kind: "human", roles: ["editor"], audience: "internal" }, own: Actor = { ...owner, spaces: ["main", "market:eu"] }, item = (key: string, more: object = {}) => ({ key, kind: "fact", title: key, data: { value: 1 }, ...more });
    const pack = (version: string, ...entries: object[]) => ({ akb: "1.0", package: { name: "pack", version }, entries }) as any, live = async () => (await kb.list(own, { spaces: ["main", "market:eu"] })).map((e) => e.key).sort();
    await importBundle(kb, own, pack("1.0.0", item("p.gone"), item("p.later"), item("p.open"), item("p.shut", { audience: "restricted" }), item("p.eu", { space: "market:eu" }))); await put({ op: "update", key: "p.later", base: 1, set: { audience: "restricted" } });
    const next = pack("2.0.0", item("p.open", { data: { value: 2 } })); for (const o of [{}, { prune: true }, { conflicts: "theirs" as const }]) assert.deepEqual((await importBundle(kb, ed, next, { dryRun: true, ...o })).plan.dropped, ["main/p.gone"]);
    assert.equal((await fails("DENIED", importBundle(kb, ed, next, { prune: true }))).detail, undefined); assert.equal((await live()).length, 5);
    assert.deepEqual((await importBundle(kb, ed, next)).plan.dropped, ["main/p.gone"]);
    assert.equal((await live()).length, 5);
    // They are still the package's, for someone who may read them.
    const by = await importBundle(kb, own, next, { prune: true }); assert.deepEqual(by.plan.dropped.sort(), ["main/p.later", "main/p.shut", "market:eu/p.eu"]);
    assert.deepEqual(await live(), ["p.gone", "p.open"]);
    // A trial run refuses what the import would.
    const marked = pack("3.0.0", item("p.open", { title: "See [unavailable p.x@1 #1]" })); for (const dryRun of [true, false]) await fails("INVALID", importBundle(kb, own, marked, { dryRun }));
    await kb.close();
  });

  test("pruning an empty package retires current and scheduled entries in the caller's project alone", async () => {
    const { kb } = await setup(), space = "project:shop", who = { ...owner, spaces: [space] }, at = "2026-12-02";
    const item = (key: string, valid: { from?: string; to: string }) => ({ space, key, kind: "fact", title: key, valid, data: { value: 1 } });
    const empty = { akb: "1.0" as const, package: { name: "pack", version: "2", locked: true }, entries: [] };
    await kb.submit(who, { reason: "local", ops: [fact("local.only", 3, { space })] });
    await importBundle(kb, who, { ...empty, package: { ...empty.package, version: "1" }, entries: [item("p.now", { to: at }), item("p.later", { from: at, to: "2026-12-03" })] });
    assert.ok(await kb.get(who, "p.now"));
    assert.ok(await kb.get(who, "p.later", { at }));
    assert.equal((await importBundle(kb, who, empty, { prune: true })).result?.status, "published");
    assert.equal(await kb.get(who, "p.now"), null);
    assert.equal(await kb.get(who, "p.later", { at }), null);
    assert.ok(await kb.get(who, "local.only"));
    for (const key of ["p.now", "p.later"]) assert.deepEqual((await kb.history(who, key, { space })).map((r) => r.live), [false]);
    await kb.close();
  });

  test("a mark is refused wherever else a caller may write text", async () => {
    const { kb } = await setup(), mark = "x [unavailable a.one@1 #1]", ops = [fact("a.one", 1)]; const { id } = await kb.submit(owner, { reason: "r", run: "night", ops });
    for (const p of [() => kb.submit(owner, { reason: mark, ops: [fact("a.two", 1)] }), () => kb.submit(owner, { reason: "r", run: mark, ops: [fact("a.two", 1)] }), () => kb.submit(owner, { reason: "r", idempotency_key: mark, ops: [fact("a.two", 1)] }), () => kb.undo(owner, id, mark),
      () => kb.signal(owner, { kind: "gap", note: "n", key: mark }), () => kb.setSchema(owner, project({ kinds: { memo: { fields: { body: { type: "string", default: mark } } } } })), () => kb.setSchema(owner, project({ kinds: {} }), { reason: mark })]) await fails("INVALID", p());
    await kb.close();
  });

  test("a space no entry could use is refused, and a store that has one still opens", async () => {
    const driver = await make(), kb = await Akb.open<any>(driver), kinds = (space: string) => ({ memo: { fields: { body: { type: "string" } }, spaces: [space] } }), shop = (space: string, more: object = { kinds: kinds(space) }) => project({ version: "1.0.0", spaces: { [space]: {} }, ...more });
    for (const space of ["shop_a", "shop-a", "Shop", "market:eu", ""]) assert.match((await fails("INVALID_SCHEMA", kb.setSchema(owner, shop(space)))).message, /^space .*: no entry could use it; give it a name of lower-case letters only$/);
    assert.equal((await fails("INVALID_SCHEMA", kb.setSchema(owner, shop("shop", {})))).message, "space shop: no entry could use it; list it in `spaces` of a kind");
    await kb.setSchema(owner, shop("shop")); const all = { ...owner, spaces: ["shop:a"] };
    assert.equal((await kb.submit(all, { reason: "r", evidence: [], ops: [{ op: "create", space: "shop:a", kind: "memo", key: "m.one", title: "One", data: { body: "x" } }] })).status, "published");
    const loose = project({ version: "2.0.0", spaces: { shop: {}, shop_a: {}, spare: {} }, kinds: kinds("shop") }); await adoptedThen(driver, loose);
    for (const o of [{}, { schema: loose }]) assert.equal((await (await Akb.open<any>(driver, o)).get(all, "m.one"))!.data.body, "x");
    const old = await Akb.open<any>(driver);
    await old.setSchema(owner, project({ version: "2.1.0", spaces: { shop: {} }, kinds: kinds("shop") })); await kb.close();
  });

  test("what an entry needs is checked when the rules change, and only while the entry is what people read", async () => {
    const memo = (how: string, version: string) => project({ version, kinds: { memo: { fields: { body: { type: "string" }, see: { "x-akb-relation": how } } } } }), { kb, put } = await setup(memo("link", "1.0.0"));
    const write = (key: string, more: object = {}, op: object = {}): Op => ({ op: "create", kind: "memo", key, title: key, data: { body: key, ...more }, ...op }) as Op, end = (key: string, from?: string): Op => ({ op: "retire", key, base: 1, ...(from ? { from } : {}) });
    await put(fact("a.one", 1), fact("a.two", 2)); await put(write("m.one", { see: ["a.one"] }), write("m.two", { see: ["a.two"] })); await put(end("a.one"));
    const e = await fails("INVALID_SCHEMA", kb.setSchema(owner, memo("requires", "1.1.0"))); assert.deepEqual(e.detail, ["m.one rests on a.one, which has nothing now; end it by then, or rest it on something that stays"]);
    await put({ op: "update", key: "m.one", base: 1, set: { data: { see: null } } }); await kb.setSchema(owner, memo("requires", "1.1.0")); await fails("BROKEN_REFERENCE", put(end("a.two")));
    // Covered to its end by a temporary version that needs nothing, it holds nobody up. Seen again afterwards, it does.
    await put(fact("b.one", 1), fact("b.two", 2)); await put(write("n.one", { see: ["b.one"] }, { valid: { to: "2027-02-01" } }), write("n.two", { see: ["b.two"] }, { valid: { to: "2027-02-01" } }));
    const cover = (key: string, to: string): Op => ({ op: "update", key, base: 1, override: true, valid: { to }, set: { data: { see: null } } }); await put(cover("n.one", "2027-02-01"), cover("n.two", "2027-01-01"));
    await put(end("b.one")); assert.match((await fails("BROKEN_REFERENCE", put(end("b.two")))).message, /^n\.two@1 still rests on b\.two; supersede it, or change that first$/);
    // What was replaced already cannot be replaced again, so that is not the advice.
    await put(fact("c.old", 1)); await put(write("o.one", { see: ["c.old"] })); await put({ ...fact("c.new", 2), op: "supersede", valid: { from: "2027-01-01" }, replaces: [{ key: "c.old", base: 1 }] } as Op);
    assert.match((await fails("BROKEN_REFERENCE", put(end("c.old", "2026-12-25")))).message, /^o\.one@1 still rests on c\.old; change that first$/);
    await put({ op: "update", key: "o.one", base: 1, set: { data: { see: null } } }); await put(end("c.old", "2026-12-25"));
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });
});
