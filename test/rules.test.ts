// Naming, competing knowledge, approval, and the copy in memory. Every rule runs on every database.
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import { Akb, AkbError, Schema, exportBundle, importBundle, sqlite, type Actor, type Op, type SchemaFile } from "../src/index.ts";
import { DRIVERS, tmp } from "./drivers.ts";

const person = (id: string, ...roles: string[]): Actor => ({ id, kind: "human", roles, audience: "restricted", spaces: ["main", "user:*", "agent:*", "project:*"] });
const olivia = person("olivia", "owner"), omar = person("omar", "owner"), ona = person("ona", "owner"), ed: Actor = { ...person("ed", "editor"), audience: "internal" };
const bot: Actor = { id: "bot", kind: "agent", audience: "internal", spaces: ["agent:bot", "user:42", "main"] };
const doc = [{ type: "document" as const, ref: "memo" }];
const fact = (key: string, value: unknown, more: object = {}) => ({ op: "create", key, kind: "fact", title: key.replace(/[._-]/g, " "), data: { value }, ...more }) as Op;
const fails = (code: string, p: Promise<unknown>) => assert.rejects(p, (e) => { assert.ok(e instanceof AkbError, String(e)); assert.equal(e.code, code, e.message); return true; });
const project = (more: object = {}): SchemaFile => ({ akb: "1.0", name: "shop", version: "1.0.0", extends: "akb-core", ...more });

for (const [name, make] of Object.entries(DRIVERS)) describe(name, () => {
  const open = async (schema?: SchemaFile) => Akb.open<any>(await make(), schema ? { schema } : {});
  const as = (kb: Akb<any>, who: Actor) => (...ops: Op[]) => kb.submit(who, { ops, reason: "test", evidence: doc });

  test("a name never carries a version or a date", async () => {
    const kb = await open(), put = as(kb, olivia), agent = as(kb, bot);
    for (const bad of ["returns.window.v2", "returns-v2", "returns.version-2", "returns.rev3", "returns.2026", "api.1.2", "returns.window-final"]) await fails("VERSIONED_NAME", agent(fact(bad, 1)));
    await fails("VERSIONED_NAME", put(fact("a.b", 1, { title: "Window v2" })));
    await fails("VERSIONED_NAME", put(fact("a.b", 1, { tags: ["v2"] })));
    await fails("VERSIONED_NAME", put(fact("a.b", 1, { data: { value: 1, subject: "returns v2", attribute: "window" } })));
    await fails("VERSIONED_NAME", put({ op: "create", space: "project:site-v2", key: "a.b", kind: "fact", title: "x", data: { value: 1 } }));
    await put(fact("returns.window", "30 days, v2 of the memo"), fact("net.ipv4", 1), fact("login.oauth2", 1));
    await fails("VERSIONED_NAME", put({ op: "update", key: "returns.window", base: 1, set: { title: "Return window (new)" } }));
    // Memory that expires describes a moment, so a date is fine there. A version still is not.
    const note = (title: string) => agent({ op: "create", space: "user:42", key: "call.a", kind: "episode", title, data: { summary: "s" } });
    await fails("VERSIONED_NAME", note("Call v2"));
    assert.equal((await note("Call on 2026-12-03")).status, "published");
    await fails("VERSIONED_NAME", exportBundle(kb, olivia, { name: "shop-v2", version: "2.0.0" }));
    await fails("VERSIONED_NAME", importBundle(kb, olivia, { akb: "1.0", package: { name: "shop.2026", version: "1.0.0" }, entries: [] }));
    await kb.close();
    for (const kinds of [{ price_v2: { fields: {} } }, { price: { fields: { amount_v2: { type: "number" } } } }]) assert.throws(() => new Schema(project({ kinds })), /is a version/);
    const loose = await open(project({ names: { dates: "allow", allow: ["V8"] } }));
    await as(loose, olivia)(fact("tax.2026", 1), fact("engine.v8", 1, { title: "V8 engine" }));
    await fails("VERSIONED_NAME", as(loose, olivia)(fact("engine.v9", 1)));
    await loose.close();
  });

  test("one topic has one home, however its key is spelled", async () => {
    const kb = await open(), put = as(kb, olivia), agent = as(kb, bot);
    await put(fact("returns.window", 30));
    await fails("DUPLICATE", put(fact("return-windows", 31)));
    // The same subject and attribute, said outright, under an unrelated key.
    await fails("DUPLICATE", put(fact("rma.days", 31, { title: "RMA", data: { value: 31, subject: "Returns", attribute: "window" } })));
    await fails("DUPLICATE", put({ op: "create", key: "returns_window".replace("_", "-"), kind: "article", title: "x", data: { body: "b" } }));
    // Another space may answer the same question differently.
    await kb.submit(olivia, { ops: [fact("returns.window", 14, { space: "project:eu" })], reason: "x" });
    // Symbols count: C and C++ are two terms.
    const term = (key: string, t: string): Op => ({ op: "create", key, kind: "term", title: key, data: { term: t, definition: "d" } });
    await put(term("lang.c", "C"), term("lang.cpp", "C++"), term("lang.csharp", "C#"));
    await fails("DUPLICATE", put(term("lang.cplusplus", "c++")));
    // Ending one frees the topic; taking it over is allowed in one step.
    await put({ op: "supersede", key: "return.windows", kind: "fact", title: "Return window", data: { value: 45 }, replaces: [{ key: "returns.window", base: 1 }] });
    assert.equal((await kb.get(bot, "returns.window"))!.data.value, 45);
    await agent(fact("ups.cutoff", "3pm"));
    await kb.close();
  });

  test("an agent cannot add a lookalike without saying what sets it apart", async () => {
    const kb = await open(), put = as(kb, olivia), agent = as(kb, bot);
    await put(fact("ups.pickup-cutoff", "3pm", { title: "UPS pickup cutoff" }), fact("margin.target-floor", 0.4, { audience: "restricted" }), fact("parcel.weight-limit", 30));
    const near = fact("ups.cutoff-pickup-time", "4pm", { title: "UPS pickup cutoff time" });
    await assert.rejects(agent(near), (e: any) => { assert.equal(e.code, "COMPETING"); assert.equal(e.detail.existing[0].existing, "ups.pickup-cutoff@1"); return true; });
    // Agreeing on the value as well lowers the bar.
    await fails("COMPETING", agent(fact("ups.last-pickup", "3pm", { title: "Last UPS pickup" })));
    // Two new entries that compete with each other.
    await fails("COMPETING", agent(fact("fedex.ground-cutoff", 1, { title: "FedEx ground cutoff" }), fact("fedex.cutoff-ground-time", 2, { title: "FedEx ground cutoff time" })));
    // What the agent cannot read is not named to it.
    assert.equal((await agent(fact("margin.target-floor-price", 1))).status, "published");
    // Siblings are not rivals.
    assert.equal((await agent(fact("fedex.window.berlin", 1), fact("fedex.window.madrid", 2))).status, "published");
    assert.equal((await agent({ ...near, distinct_from: ["ups.pickup-cutoff"] } as Op)).status, "published");
    // People are told, not stopped, and the worklist keeps showing the pair.
    const mine = await put(fact("ups.pickup-cutoff-saturday-time", "1pm", { title: "UPS pickup cutoff time" }));
    assert.equal(mine.status, "published"); assert.ok(mine.may_compete!.length);
    assert.ok((await kb.worklist(bot)).may_compete.some((p) => p.entries.includes("ups.pickup-cutoff@1")));
    assert.ok(!JSON.stringify((await kb.worklist(bot)).may_compete).includes("margin.target-floor@"));
    await kb.close();
    for (const [competing, status] of [["review", "pending"], ["refuse", null]] as const) {
      const k = await open(project({ competing }));
      await as(k, olivia)(fact("ups.pickup-cutoff", "3pm"));
      const p = as(k, bot)(fact("ups.pickup-cutoff-time", "4pm", { distinct_from: ["ups.pickup-cutoff"] }));
      if (status) assert.equal((await p).status, status); else await fails("COMPETING", p);
      await k.close();
    }
  });

  test("solo: one owner acts alone; agents publish internal facts and propose the rest", async () => {
    const kb = await open(), rule = (key: string): Op => ({ op: "create", key, kind: "policy", title: key, data: { statement: "s" } });
    assert.equal((await as(kb, olivia)(rule("refund.rule"))).status, "published");
    assert.equal((await as(kb, bot)(fact("ups.cutoff", "3pm"))).status, "published");
    assert.equal((await as(kb, bot)(rule("shipping.rule"))).status, "pending");
    const next = project({ version: "1.1.0", kinds: { product: { fields: { sku: { type: "string" } } } } });
    // An agent may propose a schema. Only an owner's approval adopts it.
    const p = await kb.setSchema(bot, next, { reason: "we sell things" });
    assert.deepEqual([p.status, p.review_by], ["pending", ["owner"]]);
    assert.equal((await kb.setSchema(bot, next)).id, p.id, "asking twice files one proposal");
    await fails("NOT_FOUND", kb.review(ed, p.id, "approve"));
    await fails("DENIED", kb.review(bot, p.id, "approve"));
    assert.equal((await kb.review(olivia, p.id, "approve")).status, "published");
    assert.ok((await kb.get(bot, "ups.cutoff")) && kb.schema.kinds.has("product"));
    assert.equal((await kb.setSchema(ed, project({ version: "1.2.0" }))).status, "pending", "an editor is not enough");
    assert.equal((await kb.setSchema(olivia, project({ version: "1.3.0" }))).status, "published");
    await fails("DENIED", kb.undo(olivia, p.id, "x"));
    assert.deepEqual(await kb.verifyIntegrity(), []);
    await kb.close();
  });

  test("a host may let agents publish everything, and only widening an audience still needs a person", async () => {
    const kb = await open(project({ policy: [{ when: { actor: ["agent"] }, then: { auto: true } }] })), go = async (...ops: Op[]) => (await as(kb, bot)(...ops)).status;
    assert.equal(await go({ op: "create", key: "refund.rule", kind: "policy", title: "R", data: { statement: "s" } }, { op: "create", key: "use.sqlite", kind: "decision", title: "D", data: { decision: "d", rationale: "r" } }, fact("ship.fee", 5, { audience: "public" })), "published");
    assert.equal(await go({ op: "update", key: "refund.rule", base: 1, set: { data: { statement: "t" } } }, { op: "verify", key: "use.sqlite", base: 1 }), "published");
    assert.equal(await go({ op: "supersede", key: "money.rule", kind: "policy", title: "M", data: { statement: "u" }, replaces: [{ key: "refund.rule", base: 2 }] }, { op: "retire", key: "use.sqlite", base: 1 }), "published");
    await go(fact("ups.cutoff", "3pm"));
    assert.equal(await go({ op: "update", key: "ups.cutoff", base: 1, set: { audience: "public" } }), "pending");
    await kb.close();
  });

  test("team: policies and the rules themselves need several owners, and nobody can switch that off alone", async () => {
    const d = await make(), team = project({ approval: "team" }), kb = await Akb.open<any>(d, { schema: team });
    const p = await as(kb, olivia)({ op: "create", key: "refund.rule", kind: "policy", title: "Refunds", data: { statement: "Full refund" } });
    assert.deepEqual([p.status, p.reviews_needed, p.review_by], ["pending", 2, ["owner"]]);
    await fails("DENIED", kb.review(olivia, p.id, "approve"));
    assert.deepEqual(await kb.review(omar, p.id, "approve"), { status: "pending", approvals: 1, needed: 2, seq: null });
    await fails("EXISTS", kb.review(omar, p.id, "approve"));
    assert.deepEqual((await kb.pending(olivia))[0]!.approved_by, ["omar"]);
    assert.equal((await kb.review(ona, p.id, "approve")).status, "published");
    // Facts are not policies, so they are not slowed down.
    assert.equal((await as(kb, bot)(fact("ups.cutoff", "3pm"))).status, "published");
    // Going around it: loosening the setting, importing, starting the app with a looser schema.
    const solo = project({ version: "2.0.0", approval: "solo" });
    const s = await kb.setSchema(olivia, solo);
    assert.deepEqual([s.status, s.reviews_needed], ["pending", 2]);
    await fails("SCHEMA_DRIFT", Akb.open(d, { schema: solo, migrate: true }));
    const pack = { akb: "1.0" as const, package: { name: "rules", version: "1.0.0" }, entries: [{ key: "gift.rule", kind: "policy", title: "Gifts", data: { statement: "None" } }] };
    assert.equal((await importBundle(kb, olivia, pack)).result!.status, "pending");
    assert.equal(kb.schema.approval.policy.approvers, 2);
    await kb.review(omar, s.id, "approve"); await kb.review(ona, s.id, "approve");
    assert.equal(kb.schema.approval.policy.approvers, 0);
    await kb.close();
  });

  test("approval can be set for shared knowledge and for memory as well", async () => {
    const kb = await open(project({ approval: { knowledge: { approvers: 1, by: ["owner", "editor"] }, memory: { approvers: 1, by: ["owner"] } } }));
    const f = await as(kb, bot)(fact("ups.cutoff", "3pm"));
    assert.deepEqual([f.status, f.review_by], ["pending", ["owner", "editor"]]);
    assert.equal((await kb.as(bot).remember({ topic: "contact", value: "text" }, { space: "user:42" })).status, "pending");
    assert.equal((await as(kb, olivia)({ op: "create", key: "r", kind: "policy", title: "r", data: { statement: "s" } })).status, "published");
    await kb.close();
  });

  test("a proposal overtaken by events goes stale and says why", async () => {
    const kb = await open(), q = (key: string, audience: string): Op => ({ op: "create", key, kind: "qa", title: key, audience, data: { question: "Do you ship abroad?", answer: "Yes" } });
    const p = await as(kb, bot)(q("ship.abroad", "public"));
    await as(kb, olivia)(q("shipping.international", "public"));
    const r = await kb.review(olivia, p.id, "approve");
    assert.equal(r.status, "stale"); assert.match(r.why!, /says the same thing/);
    assert.match((await kb.worklist(bot)).stale_changes[0]!.why!, /DUPLICATE/);
    await kb.close();
  });

  test("a reviewer sees and approves only what they may read", async () => {
    const kb = await open(project({ approval: { policy: { approvers: 1, by: ["owner", "editor"] } } }));
    const p = await as(kb, olivia)({ op: "create", key: "layoffs.plan", kind: "decision", title: "Plan", audience: "restricted", data: { decision: "d", rationale: "r" } });
    assert.equal((await kb.pending(ed)).length, 0);
    await fails("NOT_FOUND", kb.review(ed, p.id, "approve"));
    assert.equal((await kb.pending(omar)).length, 1);
    await kb.close();
  });

  test("the copy in memory follows every change, whoever makes it", async () => {
    const d = await make(), a = await Akb.open<any>(d), b = await Akb.open<any>(d);
    await as(a, olivia)(fact("ups.cutoff", "3pm"), fact("fedex.cutoff", "5pm"));
    await a.warm(); await b.warm();
    const both = async () => { const v = []; for (const kb of [a, b, await Akb.open<any>(d)]) v.push(JSON.stringify([await kb.head(), await kb.list(olivia), await kb.get(olivia, "ups.cutoff"), await kb.search(olivia, "cutoff dhl"), await kb.context(olivia, { query: "ups" }), (await kb.worklist(olivia)).public_but_not_human_checked])); assert.equal(v[0], v[2]); assert.equal(v[1], v[2]); };
    await both();
    const s = await as(b, olivia)({ op: "supersede", key: "ups.last-pickup", kind: "fact", title: "UPS", pinned: true, data: { value: "4pm" }, replaces: [{ key: "ups.cutoff", base: 1 }] } as Op); await both();
    await a.undo(olivia, s.id, "wrong"); await both();
    await b.setSchema(olivia, project({ kinds: { product: { fields: { sku: { type: "string" } } } } })); await both();
    await as(a, olivia)({ op: "create", key: "p.one", kind: "product", title: "One", data: { sku: "a" } } as Op); await both();
    await a.submit(bot, { ops: [{ op: "create", space: "user:42", key: "n", kind: "observation", title: "n", data: { text: "zebrafish" } } as Op], reason: "x" });
    assert.equal((await b.search(bot, "zebrafish")).length, 1);
    await a.forget({ ...olivia, spaces: ["user:42"] }, "user:42");
    assert.equal((await b.search(bot, "zebrafish")).length, 0); await both();
    // An answer handed out is the caller's to change.
    const e = (await a.get(olivia, "fedex.cutoff"))!; e.data.value = "never"; e.tags.push("x"); await both();
    await d.close();
  });

  test("reads and writes at the same time each see a whole state", async () => {
    const kb = await open();
    await as(kb, olivia)(fact("left.side", 0), fact("right.side", 0));
    let done = false;
    const reader = async () => { while (!done) { const c = await kb.context(olivia, { query: "side" }); const v = [...c.text.matchAll(/"value":(\d+)/g)].map((m) => m[1]); assert.equal(v[0], v[1], c.text); await new Promise((r) => setImmediate(r)); } };
    const readers = [reader(), reader(), reader()];
    try {
      for (let i = 1; i <= 25; i++) { await as(kb, olivia)(...["left.side", "right.side"].map((key) => ({ op: "update", key, base: i, set: { data: { value: i } } }) as Op)); assert.equal((await kb.get(olivia, "left.side"))!.data.value, i, "a caller sees its own write"); }
    } finally { done = true; }
    await Promise.all(readers); await kb.close();
  });

  test("an agent learns, confirms, remembers, recalls and promotes", async () => {
    const kb = await open(), me = kb.as(bot);
    const one = await me.learn({ key: "ups.cutoff", value: "3pm", source: "ops memo" });
    assert.deepEqual([one.status, one.previous, one.unchanged], ["published", null, false]);
    assert.equal((await me.get("ups.cutoff"))!.title, "Ups cutoff");
    const same = await me.learn({ key: "ups.cutoff", value: "3pm", source: "carrier site" });
    assert.deepEqual([same.unchanged, (await me.get("ups.cutoff"))!.rev], [true, 1]);
    const two = await me.learn({ key: "ups.cutoff", value: "4pm", source: "new memo" });
    assert.deepEqual([two.previous!.data.value, two.citations], ["3pm", ["ups.cutoff@2"]]);
    await fails("EVIDENCE_REQUIRED", me.learn({ key: "ups.days", value: 5 }));
    await fails("EVIDENCE_REQUIRED", me.learn({ key: "ups.days", value: 5, source: { type: "conversation", ref: "c1" } }));
    await fails("EXISTS", me.learn({ key: "ups.cutoff", kind: "article", data: { body: "b" }, source: "x" }));
    // An entry that was ended can be learned again under its own key.
    await as(kb, olivia)({ op: "retire", key: "ups.cutoff", base: 2 });
    assert.equal(await me.get("ups.cutoff"), null);
    assert.equal((await me.learn({ key: "ups.cutoff", value: "5pm", source: "memo" })).status, "published");
    assert.equal((await me.get("ups.cutoff"))!.data.value, "5pm");

    const note = await me.remember("The v2 label printer jams on glossy paper");
    assert.equal(note.space, "agent:bot");
    await me.remember({ when: "a label jams", do: "switch to matte stock", because: "glossy sticks" });
    await me.remember({ topic: "contact", value: "email" }, { space: "user:42" });
    await me.remember({ topic: "Contact", value: "text" }, { space: "user:42" });
    assert.deepEqual((await me.recall("contact")).map((e) => (e.data as any).value), ["text"]);
    assert.equal((await me.recall("jams printer")).length, 2);
    assert.deepEqual(await kb.as({ ...bot, id: "other", spaces: ["agent:other", "main"] }).recall("printer"), []);
    await fails("INVALID", kb.as({ ...bot, spaces: ["main"] }).remember("x"));
    // A memory alone does not make shared knowledge.
    await fails("EVIDENCE_REQUIRED", me.promote(note.key, { key: "printer.paper", value: "matte only" }));
    assert.equal((await me.promote(note.key, { key: "printer.paper", value: "matte only", source: "printer manual" })).status, "published");
    await kb.close();
  });

  test("meaning search reaches other readers of the same database", async () => {
    const embedder = { model: "toy", embed: async (t: string[]) => t.map((s) => [/refund|money back/i.test(s) ? 1 : 0, 0.01]) };
    const d = await make(), a = await Akb.open<any>(d, { embedder }), b = await Akb.open<any>(d, { embedder });
    await as(a, olivia)(fact("refund.days", 5), fact("parcel.size", 9)); await b.warm();
    assert.equal(await a.embedPending(1), 2); assert.equal(await a.embedPending(), 0);
    for (const kb of [a, b]) assert.equal((await kb.search(olivia, "money back"))[0]!.key, "refund.days");
    await d.close();
  });
});

test("after many random changes, the copy in memory equals one loaded fresh", async () => {
  const path = join(tmp(), "kb.db"), kb = await Akb.open<any>(sqlite(path));
  let seed = 11; const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const words = ["parcel", "refund", "carton", "label", "pallet", "voucher", "invoice"], done: string[] = [];
  for (let i = 0; i < 250; i++) {
    const key = `${words[rnd(7)]}.${words[rnd(7)]}`, h = await kb.history(olivia, key), base = h[0]?.rev as number;
    const title = `${words[rnd(7)]} ${words[rnd(7)]}`, valid = rnd(3) ? undefined : { from: `2027-0${1 + rnd(9)}-01` };
    const op = !h.length ? fact(key, i, { title, valid, pinned: rnd(9) === 0 }) : rnd(6) === 0 ? { op: "retire", key, base } : { op: "update", key, base, valid, set: { title, data: { value: i } } };
    try { if (rnd(8) === 0 && done.length) await kb.undo(olivia, done.pop()!, "r"); else done.push((await kb.submit(olivia, { ops: [op as Op], reason: "r" })).id); } catch (e) { if (!(e instanceof AkbError)) throw e; }
    if (i % 5 === 0) await kb.search(olivia, "parcel");
  }
  const fresh = await Akb.open<any>(sqlite(path));
  assert.ok((await kb.list(olivia)).length > 10);
  for (const at of [undefined, "2027-04-01", "2028-01-01"]) {
    assert.deepEqual(await kb.list(olivia, { at }), await fresh.list(olivia, { at }));
    // Scores agree; entries that tie may come in either order.
    for (const q of [...words, "parcl refnd", "label pallet"]) { const s = async (k: Akb<any>) => (await k.search(olivia, q, { at, limit: 50 })).map((x) => [x.score.toFixed(4), x.citation].join()).sort(); assert.deepEqual(await s(kb), await s(fresh), q); }
  }
  await kb.close(); await fresh.close();
});
