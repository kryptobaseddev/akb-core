import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Akb, akbTools, type Actor, type Op } from "../src/index.ts";
import { akbReview } from "../src/review.ts";
import { DRIVERS } from "./drivers.ts";

const SPACES = ["user:42", "main"], evidence = [{ type: "document" as const, ref: "m" }];
const ann: Actor = { id: "ann", kind: "human", roles: ["owner"], audience: "restricted", spaces: SPACES }, ed: Actor = { id: "ed", kind: "human", roles: ["editor"], audience: "internal", spaces: ["main"] };
const bot: Actor = { id: "bot", kind: "agent", audience: "internal", spaces: SPACES }, far: Actor = { ...bot, id: "far", spaces: ["main"] }, eve: Actor = { ...ed, id: "eve", spaces: SPACES }, site: Actor = { ...far, id: "site", audience: "public" };
/** With a kind for a person's own space that names other entries. */
const SCHEMA = { akb: "1.0" as const, name: "home", version: "1.0.0", extends: "akb-core" as const, kinds: { memo: { spaces: ["user"], fields: { body: { type: "string" }, see: { "x-akb-relation": "link" } } } } };
const fact = (key: string, value: number, more: object = {}): Op => ({ op: "create", kind: "fact", key, title: key.replace(".", " "), data: { value }, ...more });
const page = (key: string, data: object): Op => ({ op: "create", kind: "article", key, title: key.replace(".", " "), data: { body: "x", ...data } });
const own = (key: string, value: string, more: object = {}): Op => ({ op: "create", space: "user:42", kind: "preference", key, title: key.replace(".", " "), data: { topic: key, value }, ...more });

for (const [name, open] of Object.entries(DRIVERS)) describe(`where two features meet, on ${name}`, () => {
  /** A store whose clock goes on by a second each time it is asked. */
  const store = async () => {
    let t = Date.parse("2026-12-01T10:00:00Z");
    const kb = await Akb.open(await open(), { clock: () => new Date(t += 1000), schema: SCHEMA }), put = (who: Actor, ...ops: Op[]) => kb.submit(who, { reason: "r", evidence, ops });
    const sound = async () => assert.deepEqual([await kb.verifyIntegrity(), await kb.verifyChanges()], [[], []]);
    return { kb, put, sound, wait: (days: number) => { t += days * 864e5; } };
  };

  test("after an erasure everything still answers, and nothing names what was erased", async () => {
    const { kb, put, sound } = await store();
    await put(bot, own("tea.kind", "green"), own("cup.size", "big"), fact("a.count", 1), fact("a.other", 1));
    await put(bot, { op: "update", space: "user:42", key: "tea.kind", base: 1, set: { data: { value: "black" } } }, { op: "update", key: "a.count", base: 1, set: { data: { value: 2 } } });
    await put(ann, own("shut.plan", "secret", { audience: "restricted" }));
    // Three that say the name of the hidden one: what replaced it, what is said to be another topic, and what rests on it.
    await put(ann, { ...own("open.plan", "known"), op: "supersede", replaces: [{ space: "user:42", key: "shut.plan", base: 1 }] } as Op, own("lone.plan", "other", { distinct_from: ["shut.plan"] }));
    await put(ann, { op: "create", space: "user:42", kind: "memo", key: "rest.plan", title: "rest plan", data: { body: "early", see: ["shut.plan"] } });
    const seen = async (who: Actor) => {
      const web = async (path: string) => { const r = await akbReview(kb, { authenticate: () => who })(new Request(`http://x/api/${path}`)); assert.ok(r.status < 500, path); return r.text(); }, a = kb.as(who), keys = ["a.count", "a.other", ...(who.spaces?.includes("user:42") ? ["cup.size", "open.plan", "lone.plan", "rest.plan"] : [])];
      return JSON.stringify([await kb.published(who), await kb.pending(who), await kb.worklist(who), await kb.changes(who, { since: 0 }), await kb.list(who), await a.changes(0), await a.todo(), await a.read(keys, { why: true }), await a.read(keys, { known: 3 }),
        await Promise.all(keys.flatMap((k) => [kb.trace(who, k), kb.history(who, k), kb.get(who, k, { raw: true })])), await Promise.all(["published", "pending", "attention", ...keys.map((k) => `entry?key=${k.startsWith("a.") ? k : `user:42/${k}`}`)].map(web))]);
    };
    for (const who of [bot, far, ed, eve]) assert.doesNotMatch(await seen(who), /shut\.plan/, `${who.id}, before`);
    for (const key of ["tea.kind", "shut.plan"]) {
      await kb.forget(ann, "user:42", key);
      for (const who of [ann, bot, far, ed, eve, site]) { const all = await seen(who); if (who !== ann) assert.doesNotMatch(all, /shut\.plan/, `${who.id}, after ${key}`); if (who.spaces?.length === 1) assert.doesNotMatch(all, /tea\.kind/, who.id); }
      await sound();
    }
    const [edit] = (await kb.published(ann)).filter((c) => c.ops.some((o) => o.op === "update"));
    assert.deepEqual(edit!.ops[0], { op: "update", space: "user:42", key: "[erased]" }, "an erased part reads as erased"); assert.equal(edit!.ops.length, 2);
    await kb.close();
  });

  test("a call sent again after part of it was erased stores nothing anew, and names nothing of it to others", async () => {
    const { kb, put, sound } = await store(), again = { source: "document:m", why: "w", idempotency_key: "k-1" }, a = kb.as(ann);
    await put(ann, own("tea.kind", "green")); const call = [{ key: "user:42/tea.sort", kind: "preference", data: { topic: "tea", value: "black" }, replaces: ["user:42/tea.kind@1"] }, { key: "a.count", value: 1 }];
    await a.write(call, again); await kb.forget(ann, "user:42", "tea.kind"); const before = await kb.dump(), head = await kb.head();
    const said = await a.write(call, again); assert.doesNotMatch(said.text, /tea\.kind/); assert.equal(await kb.head(), head); assert.deepEqual((await kb.dump()).tables.akb_changeset, before.tables.akb_changeset);
    const [first] = await kb.published(ann, { limit: 1 }); await assert.rejects(kb.undo(ann, first!.id, "back"), { code: "UNDO_CONFLICT" }); await sound(); await kb.close();
  });

  test("the review screen says what was erased to those who could read it, and nothing of it to others", async () => {
    const { kb, put } = await store(), shut = { audience: "restricted" };
    await put(ann, own("tea.kind", "green"), fact("a.count", 1)); await put(ann, own("shut.plan", "secret", shut), fact("a.other", 1));
    await put(ann, { ...own("new.kind", "red"), op: "supersede", replaces: [{ space: "user:42", key: "tea.kind", base: 1 }] } as Op);
    for (const key of ["tea.kind", "shut.plan"]) await kb.forget(ann, "user:42", key);
    const all = async (who: Actor) => { const r = await akbReview(kb, { authenticate: () => who })(new Request("http://x/api/published")); return ((await r.json()) as { changes: { id: string; erased: boolean; entries: { key: string; notes: string[] }[] }[] }).changes; }, cards = async (who: Actor) => (await all(who)).map((c) => c.entries.map((e) => [e.key, ...e.notes]));
    const gone = ["[erased]", "The text was erased."], fresh = [["new.kind", "What this replaced was erased."]], tea = [gone, ["a.count"]];
    assert.deepEqual(await cards(ann), [fresh, [gone, ["a.other"]], tea]); assert.deepEqual(await cards(eve), [fresh, tea]); assert.deepEqual(await cards(ed), []);
    // No undo is offered where it is always refused, also when only what was replaced is gone.
    await put(ann, fact("a.last", 1)); const now = await all(ann); assert.deepEqual(now.map((c) => c.erased), [false, true, true, true]);
    for (const c of now) { const undo = kb.undo(ann, c.id, "back"); if (c.erased) await assert.rejects(undo, { code: "UNDO_CONFLICT", message: /was erased/ }); else await undo; }
    await kb.close();
  });

  test("a change that did nothing to what was erased cannot be undone either, and the store stays sound", async () => {
    const { kb, put, sound } = await store(); await put(ann, own("tea.kind", "green", { valid: { to: "2026-12-10" } }));
    const late = await put(ann, { op: "retire", space: "user:42", key: "tea.kind", base: 1, from: "2026-12-20" }); await kb.forget(ann, "user:42", "tea.kind");
    await assert.rejects(kb.undo(ann, late.id, "back"), { code: "UNDO_CONFLICT" }); await sound(); await (await Akb.restore(await open(), await kb.dump())).close(); await kb.close();
  });

  test("an entry and what rests on it change in one call, whoever asks", async () => {
    for (const who of [ann, ed, bot]) for (const by of ["submit", "write", "tool"]) {
      const { kb, put, sound } = await store(); await put(ann, fact("a.b", 1), fact("a.c", 1), page("g.one", { depends_on: ["a.b"] }));
      const data = { body: "y", depends_on: ["a.b", "a.c"] }, changes = [{ key: "a.b@1", value: 2 }, { key: "g.one@1", data }];
      if (by === "submit") await put(who, { op: "update", key: "a.b", base: 1, set: { data: { value: 2 } } }, { op: "update", key: "g.one", base: 1, set: { data } });
      else if (by === "write") await kb.as(who).write(changes, { source: "document:m", why: "w" });
      else assert.equal((await akbTools(kb, who).find((t) => t.name === "akb_write")!.execute({ changes, source: ["document:m"] })).ok, true);
      const e = await kb.get(who, "g.one"); assert.deepEqual([e!.rev, e!.data.depends_on, (await kb.get(who, "a.b"))!.rev], [2, data.depends_on, 2], `${who.id}, ${by}`);
      await sound(); await kb.close();
    }
    // An entry made to rest on one that already rests on it.
    for (const who of [ann, ed, bot]) {
      const { kb, put, sound } = await store(); await put(ann, page("g.base", {}), page("g.top", { depends_on: ["g.base"] }));
      await put(who, { op: "update", key: "g.base", base: 1, set: { data: { body: "z", depends_on: ["g.top"] } } }, { op: "update", key: "g.top", base: 1, set: { data: { body: "z" } } }).catch((e) => assert.equal(e.name, "AkbError", String(e)));
      await sound(); await kb.close();
    }
  });

  test("undoing the fix that settled a report makes the report count again", async () => {
    for (const by of ["write", "submit", "learn", "run"]) {
      const { kb, put, sound } = await store(), a = kb.as(bot), marks = async () => (await kb.get(bot, "ship.cutoff"))!.marks ?? [], todo = async () => (await kb.worklist(bot)).signals.map((s) => s.note);
      await put(ann, fact("ship.cutoff", 4)); const old = await kb.signal(far, { kind: "unclear", key: "ship.cutoff", note: "settled before" }); await kb.closeSignal(ann, old);
      const id = await kb.signal(bot, { kind: "wrong", key: "ship.cutoff", note: "It is 3" }), filed = async () => { const { status, ...rest } = (await kb.dump()).tables.akb_signal!.find((s) => s.id === id)!; return rest; }, was = await filed(), told = await marks();
      const set = by === "submit" ? await put(bot, { op: "update", key: "ship.cutoff", base: 1, set: { data: { value: 9 } } })
        : by === "learn" ? await a.learn({ key: "ship.cutoff", value: 9, source: evidence, reason: "r" }) : (await a.write({ key: "ship.cutoff@1", value: 9 }, { source: "document:m", why: "w", ...(by === "run" ? { run: "night" } : {}) })).result!;
      if (by !== "write" && by !== "run") for (const s of (await kb.worklist(ann)).signals) await kb.closeSignal(ann, s.id);
      assert.deepEqual([await marks(), await todo()], [[], []], by); const fixed = await kb.head();
      if (by === "run") assert.equal((await kb.undoRun(ann, "night", "no")).undone.length, 1); else await kb.undo(ann, set.id!, "no");
      assert.deepEqual([await marks(), await todo(), await filed()], [told, ["It is 3"], was], by); assert.equal(told.length, 1);
      assert.match(await a.changes(fixed), /ship\.cutoff/, by); await sound();
      const copy = await Akb.restore(await open(), await kb.dump()); assert.deepEqual([(await copy.worklist(bot)).signals.length, await copy.verifyIntegrity()], [1, []]); await copy.close();
      await kb.closeSignal(ann, id); assert.deepEqual([await marks(), await todo()], [[], []]); await sound(); await kb.close();
    }
  });

  test("reading a name that ended says when, to those who could read it", async () => {
    const { kb, put, wait } = await store(); await put(ann, fact("ship.cutoff", 4), fact("shut.cutoff", 4, { audience: "restricted" }), fact("next.cutoff", 4, { valid: { from: "2027-06-01" } }), fact("two.cutoff", 1));
    await put(ann, { op: "update", key: "two.cutoff", base: 1, set: { audience: "restricted" } });
    wait(3); await put(ann, ...["ship.cutoff", "shut.cutoff"].map((key): Op => ({ op: "retire", key, base: 1 })), { op: "retire", key: "two.cutoff", base: 2 }); wait(2);
    const read = (who: Actor, key: string) => kb.as(who).read([key]);
    for (const who of [ann, bot, far]) assert.match(await read(who, "ship.cutoff"), /^ship\.cutoff ended on 2026-12-04/, who.id);
    assert.match(await read(bot, "ship.cutoff@1"), /^ship\.cutoff@1 no longer applies since 2026-12-04/); assert.match(await read(ann, "shut.cutoff"), /ended on 2026-12-04/);
    const none = (key: string) => new RegExp(`^${key.replace(".", "\\.")}: nothing by that name\\.`);
    for (const key of ["shut.cutoff", "two.cutoff", "no.such"]) assert.match(await read(bot, key), none(key)); assert.equal(await read(bot, "next.cutoff"), "next.cutoff: nothing applies today.\nFrom 2027-06-01 next.cutoff@1: 4"); assert.match(await read(site, "ship.cutoff"), none("ship.cutoff"));
    await kb.close();
  });
});
