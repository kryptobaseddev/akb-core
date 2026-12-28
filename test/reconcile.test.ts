import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Akb, reconcile, type Actor, type Op } from "../src/index.ts";
import { DRIVERS } from "./drivers.ts";

const owner: Actor = { kind: "human", id: "owner", roles: ["owner"], audience: "restricted" };
const traveller = { ...owner, id: "traveller" };
const fact = (key: string, value: number): Op => ({ op: "create", key, kind: "fact", title: key, data: { value } });
const edit = (key: string, value: number): Op => ({ op: "update", key, base: 1, set: { data: { value } } });
const record = (kb: Akb, actor: Actor, reason: string, ...ops: Op[]) =>
  kb.submit(actor, { ops, reason, evidence: [{ type: "document", ref: reason }] });

for (const [name, open] of Object.entries(DRIVERS)) describe(`offline reconciliation on ${name}`, () => {
  test("replay a published edit with the dependency its author could not see", async () => {
    const target = await Akb.open(await open());
    await record(target, owner, "rates", fact("private.rate", 30), fact("local.rate", 5));
    await record(target, owner, "guide", { op: "create", kind: "article", key: "desk.guide", title: "Guide",
      data: { body: "Desk", depends_on: ["private.rate", "local.rate"] } });
    await record(target, owner, "restrict", { op: "update", key: "private.rate", base: 1, set: { audience: "restricted" } });
    const base = await target.checkpoint(), incoming = await target.rehearse();
    try {
      const staff: Actor = { id: "desk", kind: "agent", audience: "internal" };
      await incoming.as(staff).write({ key: "desk.guide@1", data: { depends_on: null } }, { source: "document:manual" });
      const expected = (await incoming.get(owner, "desk.guide"))!.data;
      assert.deepEqual(expected.depends_on, ["private.rate"]);
      const { plan } = await reconcile(target, incoming, owner, base);
      assert.equal(plan.ready.length, 1);
      await reconcile(target, incoming, owner, base, { apply: plan.digest });
      assert.deepEqual((await target.get(owner, "desk.guide"))!.data, expected);
      assert.doesNotMatch(JSON.stringify(await target.get(staff, "desk.guide")), /private\.rate/);
    } finally { await incoming.close(); await target.close(); }
  });

  test("replay edits that name the period their author read, and an end between them", async () => {
    let now = "2026-03-01T09:00:00.000Z"; const july = "2026-07-01T00:00:00.000Z", key = "delivery.fee";
    const target = await Akb.open(await open(), { clock: () => new Date(now) }); await record(target, owner, "seed", fact(key, 1));
    const base = await target.checkpoint(), incoming = await target.rehearse();
    try {
      const at = (hour: number) => { now = `2026-03-01T${hour}:00:00.000Z`; }, valid = async (then?: string) => (await incoming.get(owner, key, then ? { at: then } : {}))!.valid;
      const send = (n: number, read: object) => record(incoming, traveller, `edit ${n}`, { op: "update", key, base: n - 1, valid: { to: july }, read, set: { data: { value: n } } } as Op);
      at(10); await record(incoming, traveller, "edit 2", edit(key, 2));
      at(11); await send(3, await valid());
      at(12); await record(incoming, traveller, "end", { op: "retire", key, base: 3 });
      at(13); await send(4, await valid("2026-03-01T11:30:00.000Z"));
      at(14); const { plan } = await reconcile(target, incoming, owner, base);
      assert.deepEqual(plan.ready.map((p) => p.reason), ["edit 2", "edit 3", "end", "edit 4"]); assert.doesNotMatch(JSON.stringify(plan), /"read"/);
      const { results } = await reconcile(target, incoming, owner, base, { apply: plan.digest }); assert.deepEqual(results.map((r) => r.status), Array(4).fill("published"));
      const got = (await target.get(owner, key))!; assert.deepEqual([got.data.value, got.valid.to], [4, july]); assert.equal(await target.get(owner, key, { at: "2026-08-01" }), null);
    } finally { await incoming.close(); await target.close(); }
  });

  test("a patch still depends on references and relations it inherited", async () => {
    const target = await Akb.open(await open());
    await record(target, owner, "rates", fact("local.rate", 10));
    await record(target, owner, "guides",
      { op: "create", kind: "article", key: "desk.guide", title: "Guide", data: { body: "Charge 10", depends_on: ["local.rate"] } },
      { op: "create", kind: "article", key: "desk.cost", title: "Fees", data: { body: "Charge {{local.rate}}" } });
    const base = await target.checkpoint(), incoming = await target.rehearse();
    try {
      await record(target, owner, "new rate", edit("local.rate", 20));
      const ops: Op[] = [
        { op: "update", key: "desk.guide", base: 1, set: { data: { body: "Collect 10" } } },
        { op: "update", key: "desk.cost", base: 1, set: { title: "Counter fees" } },
      ];
      for (const op of ops) await record(incoming, traveller, "manual", op);
      const before = await target.checkpoint(), { plan } = await reconcile(target, incoming, owner, base);
      assert.deepEqual(plan.ready, []);
      assert.deepEqual(plan.conflicts.map(c => c.incoming?.ops[0]), ops);
      assert.ok(plan.conflicts.every(c => c.local[0]?.reason === "new rate"));
      await reconcile(target, incoming, owner, base, { apply: plan.digest });
      assert.deepEqual(await target.checkpoint(), before);
    } finally { await incoming.close(); await target.close(); }
  });

  test("each change stays whole, conflicts retain both sources and a second pass adds nothing", async () => {
    const target = await Akb.open(await open());
    await record(target, owner, "seed", fact("delivery.fee", 5), fact("returns.days", 10));
    const base = (await target.checkpoint())!, incoming = await target.rehearse();
    try {
      await record(target, owner, "local rates", edit("delivery.fee", 7));
      await record(target, owner, "local stock", fact("store.capacity", 55));
      await record(incoming, traveller, "remote rates", edit("delivery.fee", 9), fact("coupons.value", 2));
      await record(incoming, traveller, "manual", { op: "create", key: "delivery.manual", kind: "article", title: "Charges", data: { body: "Pay {{delivery.fee}}" } });
      await record(incoming, traveller, "remote stock", fact("warehouse.size", 88));
      await record(incoming, traveller, "terms", edit("returns.days", 20));
      const before = await target.checkpoint(), remote = await incoming.checkpoint();
      const { plan, results } = await reconcile(target, incoming, owner, base);
      assert.deepEqual(results, []);
      assert.deepEqual(await target.checkpoint(), before);
      assert.deepEqual(plan.ready.map(p => p.reason), ["remote stock", "terms"]);
      assert.equal(plan.ready[0]?.author, traveller.id);
      assert.equal(plan.conflicts.length, 2);
      const [conflict, dependent] = plan.conflicts;
      assert.deepEqual(conflict!.incoming?.ops, [edit("delivery.fee", 9), fact("coupons.value", 2)]);
      assert.deepEqual(conflict!.local[0]!.ops, [edit("delivery.fee", 7)]);
      assert.equal(conflict!.incoming?.evidence[0]!.ref, "remote rates");
      assert.equal(dependent!.local[0]!.evidence[0]!.ref, "local rates");
      await assert.rejects(reconcile(target, incoming, owner, base, { apply: "not reviewed" }), { code: "CONFLICT" });
      const apply = { apply: plan.digest }, done = await reconcile(target, incoming, owner, base, apply);
      assert.deepEqual(done.results.map(r => r.status), ["published", "published"]);
      assert.equal((await target.get(owner, "store.capacity"))?.data.value, 55);
      assert.equal((await target.get(owner, "warehouse.size"))?.data.value, 88);
      assert.equal((await target.get(owner, "returns.days"))?.data.value, 20);
      assert.equal((await target.get(owner, "returns.days"))?.trust, "machine");
      assert.equal((await target.trace(owner, "returns.days"))?.sources?.[0]?.ref, "terms");
      assert.equal((await target.trace(owner, "returns.days"))?.author, owner.id);
      assert.equal((await target.get(owner, "delivery.fee"))?.data.value, 7);
      assert.equal(await target.get(owner, "coupons.value"), null);
      assert.equal(await target.get(owner, "delivery.manual"), null);
      assert.deepEqual(await incoming.checkpoint(), remote);
      await assert.rejects(reconcile(target, incoming, owner, base, apply), { code: "CONFLICT" });
      const after = await target.checkpoint(), again = await reconcile(target, incoming, owner, base);
      assert.deepEqual(again.plan.conflicts, plan.conflicts);
      assert.equal(again.plan.already.length, 2);
      assert.deepEqual((await reconcile(target, incoming, owner, base, { apply: again.plan.digest })).results, []);
      assert.deepEqual(await target.checkpoint(), after);
      await record(incoming, traveller, "stock check", edit("warehouse.size", 91));
      const next = await reconcile(target, incoming, owner, base);
      assert.deepEqual(next.plan.ready.map(p => p.reason), ["stock check"]);
      await reconcile(target, incoming, owner, base, { apply: next.plan.digest });
      assert.equal((await target.get(owner, "warehouse.size"))?.data.value, 91);
      assert.deepEqual(await target.verifyIntegrity(), []);
    } finally { await incoming.close(); await target.close(); }
  });

  test("losing the checkpoint leaves every difference on either side for manual review", async () => {
    const target = await Akb.open(await open());
    await record(target, owner, "shared", fact("delivery.fee", 5), fact("loan.days", 2));
    const incoming = await target.rehearse();
    try {
      assert.deepEqual((await reconcile(target, incoming, owner)).plan.conflicts, []);
      await record(target, owner, "our rates", edit("delivery.fee", 9));
      await record(target, owner, "local only", fact("stock.level", 18));
      await record(incoming, traveller, "their rates", edit("delivery.fee", 7));
      await record(incoming, traveller, "their terms", edit("loan.days", 6));
      await record(incoming, traveller, "remote only", fact("packing.cost", 1));
      const before = await target.checkpoint(), { plan } = await reconcile(target, incoming, owner, null);
      assert.deepEqual(plan.ready, []);
      assert.ok(plan.conflicts.every(c => c.reason === "no-base"));
      assert.deepEqual(plan.conflicts.map(c => [c.incoming?.evidence[0]?.ref, c.local[0]?.evidence[0]?.ref]),
        [["their rates", "our rates"], ["their terms", "shared"], ["remote only", undefined], [undefined, "local only"]]);
      await assert.rejects(reconcile(target, incoming, owner, null, { apply: plan.digest }), { code: "CONFLICT" });
      assert.deepEqual(await target.checkpoint(), before);
    } finally { await incoming.close(); await target.close(); }
  });

  test("the host identity and current policy decide, even after a successful preview", async () => {
    let race = false;
    const target = await Akb.open(await open(), { checkEvidence: async () => {
      if (race) { race = false; await record(target, owner, "concurrent change", fact("stock.count", 100)); }
      return true;
    } });
    await record(target, owner, "seed", fact("loan.days", 12));
    const base = (await target.checkpoint())!, incoming = await target.rehearse();
    try {
      await record(incoming, traveller, "supply", fact("packing.cost", 18));
      await record(incoming, traveller, "checked elsewhere", { op: "verify", key: "loan.days", base: 1 });
      const desk: Actor = { ...owner, id: "desk", roles: [] };
      const { plan } = await reconcile(target, incoming, desk, base);
      assert.equal(plan.conflicts[0]?.reason, "confirmation");
      await assert.rejects(reconcile(target, incoming, owner, base, { apply: plan.digest }), { code: "CONFLICT" });
      race = true;
      await assert.rejects(reconcile(target, incoming, desk, base, { apply: plan.digest }), { code: "CONFLICT" });
      assert.equal((await target.pending(owner)).length, 0);
      const current = await reconcile(target, incoming, desk, base);
      const done = await reconcile(target, incoming, desk, base, { apply: current.plan.digest });
      assert.equal(done.results[0]?.status, "pending");
      assert.deepEqual((await target.trace(owner, "loan.days"))?.confirmed, []);
      assert.equal(await target.get(owner, "packing.cost"), null);
      assert.equal((await reconcile(target, incoming, desk, base)).plan.already[0]?.status, "pending");
      assert.equal((await target.pending(owner)).length, 1);
    } finally { await incoming.close(); await target.close(); }
  });

  test("a wrong ancestor, hidden changes, undo, schema drift or erasure cannot silently merge", async () => {
    const target = await Akb.open(await open());
    await record(target, owner, "seed", fact("loan.days", 12));
    const base = (await target.checkpoint())!, incoming = await target.rehearse(), all = { ...owner, spaces: ["main", "user:42"] };
    try {
      await assert.rejects(reconcile(target, incoming, owner, { ...base, hash: "unrelated" }), { code: "CONFLICT" });
      const pref: Op = { op: "create", space: "user:42", kind: "preference", key: "private.note", title: "Private note", data: { topic: "tea", value: "green" } };
      const saved = await record(incoming, all, "hidden source", pref);
      for (const who of [owner, { ...all, audience: "internal" }, { ...all, kind: "agent" as const }]) {
        await assert.rejects(reconcile(target, incoming, who, base), { code: "DENIED", message: /^(?!.*private|.*hidden)/ });
      }
      await incoming.undo(all, saved.id, "reverse");
      await assert.rejects(reconcile(target, incoming, all, base), { code: "CONFLICT" });
      await record(target, all, "private note", pref);
      await target.forget(all, "user:42");
      await assert.rejects(reconcile(target, target, all, base), { code: "CONFLICT" });
      const mark = (await target.checkpoint())!;
      await target.setSchema(owner, { akb: "1.0", name: "shop", version: "1.0.0", extends: "akb-core" });
      await assert.rejects(reconcile(target, target, all, mark), { code: "CONFLICT" });
    } finally { await incoming.close(); await target.close(); }
  });
});
