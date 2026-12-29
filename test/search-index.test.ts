import assert from "node:assert/strict";
import { test } from "node:test";
import { Akb, sqlite, type Actor } from "../src/index.ts";
import { Kernel } from "../src/kernel.ts";
import { DRIVERS } from "./drivers.ts";

const owner: Actor = { id: "owner", kind: "human", roles: ["owner"], audience: "restricted" };
const desk: Actor = { id: "desk", kind: "agent", audience: "internal" };
for (const [name, make] of Object.entries(DRIVERS)) test(name + " checks a saved index before looking up live rows", async t => {
  let ms = Date.parse("2026-04-02T00:00:00Z");
  const clock = () => new Date(ms), kb = await Akb.open(await make(), { clock });
  t.after(() => kb.close());
  const personal = { ...desk, spaces: ["user:sample"] };
  await kb.submit({ ...owner, spaces: ["main", ...personal.spaces] }, { reason: "seed", ops: [
    { op: "create", key: "west.rate", kind: "fact", title: "Overnight express west", data: { value: 5 } },
    { op: "create", key: "east.rate", kind: "fact", title: "Overnight express east", data: { value: 9 } },
    { op: "create", key: "private.rate", kind: "fact", title: "Overnight voucher", audience: "restricted", data: { value: 3 } },
    { op: "create", space: "user:sample", key: "sample.taste", kind: "preference", title: "Flavor", data: { topic: "taste", value: "tea" } },
  ] });
  const index = await kb.searchIndex(desk);
  assert.ok(index);
  assert.doesNotMatch(index.content, /private\.rate/);
  assert.ok(!Buffer.from(JSON.parse(index.content).data, "base64").includes("voucher"));
  const check = async (query: string, opts: Parameters<typeof kb.search>[2], status: string, actor: Actor = desk) => {
    const calls: string[][] = [];
    const hits = await kb.search(actor, query, opts, (...args) => { calls.push(args); });
    assert.deepEqual(calls, [[status]]);
    assert.deepEqual(hits, await kb.search(actor, query, { ...opts, index: null }));
    return hits;
  };
  await check("overnight", { index }, "used");
  for (const query of ["voucher", "nothing"]) assert.deepEqual(await check(query, { index }, "used"), []);
  await check("east", {}, "bypassed");
  await check("east", { index: null }, "bypassed");
  await check("east", { index: { digest: "", content: "" } }, "rejected");
  assert.equal(await kb.searchIndex(personal), null);
  assert.equal((await check("flavor", { index }, "bypassed", personal))[0]?.key, "sample.taste");
  assert.deepEqual(await check("flavor", { index }, "used"), []);
  const other = await Akb.open(sqlite(":memory:"), { clock });
  t.after(() => other.close());
  await other.submit(owner, { reason: "another store", ops: [
    { op: "create", key: "east.rate", kind: "fact", title: "Voucher", data: { value: 6 } },
  ] });
  const foreign = await other.searchIndex(desk);
  assert.ok(foreign);
  assert.equal((await other.search(desk, "voucher", { index: foreign }))[0]?.key, "east.rate");
  assert.deepEqual(await check("voucher", { index: foreign }, "rejected"), []);
  const load = t.mock.method(Kernel.prototype, "loadSearch");
  assert.deepEqual(await kb.search(desk, "east", { index }, async () => { throw new Error("offline"); }), await kb.search(desk, "east"));
  for (const query of ["overnight", "overnigt", "east", "voucher", "nothing"]) {
    assert.deepEqual(await kb.as(desk).search(query, { index: { ...index }, limit: 1 }), await kb.search(desk, query, { limit: 1 }));
  }
  assert.deepEqual(load.mock.calls.map(call => call.result), [true]);
  for (const change of [{ content: index.content.slice(1) }, { digest: "" }]) {
    const mutable = { ...index };
    await check("overnight", { index: mutable }, "used");
    Object.assign(mutable, change);
    await check("overnight", { index: mutable }, "rejected");
  }
  await check("overnight", { index: await kb.searchIndex(owner) }, "rejected");
  const reader = { ...desk };
  await check("overnight", { index }, "used", reader);
  reader.id = "another";
  await check("overnight", { index }, "rejected", reader);
  await check("voucher", { index }, "rejected", owner);
  assert.deepEqual(await check("east", { index, kind: "rule" }, "bypassed"), []);
  await check("east", { index }, "used");
  ms -= 1000;
  await check("east", { index }, "rejected");
  ms += 2000;
  await check("east", { index }, "used");
  load.mock.resetCalls();
  await kb.submit(owner, { reason: "edit", ops: [{ op: "update", key: "east.rate", base: 1, set: { title: "Morning delivery" } }] });
  assert.equal((await check("morning", { index }, "rejected"))[0]?.citation, "east.rate@2");
  assert.equal(load.mock.callCount(), 0);
  await kb.submit(owner, { reason: "schedule", ops: [{ op: "create", kind: "fact", key: "future.rate", title: "Holiday", valid: { from: "2027-01-01", to: "2027-02-01" }, data: { value: 10 } }] });
  ms += 86400000;
  const scheduled = await kb.searchIndex(desk), head = await kb.head();
  assert.ok(scheduled);
  assert.deepEqual(await kb.search(desk, "holiday", { index: scheduled }), []);
  assert.equal(load.mock.callCount(), 1);
  ms = Date.parse("2027-01-01T00:00:00Z");
  assert.equal((await check("holiday", { index: scheduled }, "rejected"))[0]?.key, "future.rate");
  assert.equal(load.mock.callCount(), 1);
  const active = await kb.searchIndex(desk);
  assert.ok(active);
  assert.deepEqual(await kb.search(desk, "holiday", { index: active }), await kb.search(desk, "holiday"));
  ms = Date.parse("2027-02-01T00:00:00Z");
  assert.deepEqual(await check("holiday", { index: active }, "rejected"), []);
  assert.equal(load.mock.callCount(), 2);
  assert.equal(await kb.head(), head);
});

for (const [name, make] of Object.entries(DRIVERS)) test(name + " expires the saved index one minute after an ordinary edit without another event", async t => {
  let ms = Date.parse("2026-04-02T00:00:00Z");
  const kb = await Akb.open(await make(), { clock: () => new Date(ms) });
  t.after(() => kb.close());
  const key = "east.rate";
  await kb.submit(owner, { reason: "seed", ops: [{ op: "create", key, kind: "fact", title: "Overnight express", data: { value: 9 } }] });
  ms += 1000;
  await kb.submit(owner, { reason: "edit", ops: [{ op: "update", key, base: 1, set: { title: "Morning delivery" } }] });
  const index = await kb.searchIndex(desk), checkpoint = await kb.checkpoint();
  assert.ok(index);
  const load = t.mock.method(Kernel.prototype, "loadSearch");
  ms += 59_999;
  assert.deepEqual(await kb.search(desk, "morning", { index }), await kb.search(desk, "morning"));
  assert.deepEqual(load.mock.calls.map(call => call.result), [true]);
  ms++;
  const fresh = await kb.search(desk, "morning");
  assert.equal(fresh[0]?.citation, "east.rate@2");
  assert.deepEqual(await kb.search(desk, "morning", { index }), fresh);
  assert.equal(load.mock.callCount(), 1);
  const rebuilt = await kb.searchIndex(desk);
  assert.ok(rebuilt);
  assert.deepEqual(await kb.search(desk, "morning", { index: rebuilt }), fresh);
  assert.deepEqual(load.mock.calls.map(call => call.result), [true, true]);
  assert.deepEqual(await kb.checkpoint(), checkpoint);
});

for (const [name, make] of Object.entries(DRIVERS)) test(name + " keeps ties independent of index insertion order", async t => {
  const kb = await Akb.open(await make());
  t.after(() => kb.close());
  const ops = [..."abcdefghijklmnopqrstuvwyz"].reverse().map(k => ({
    op: "create" as const, key: "test." + k, kind: "fact", title: "parcel" + k + " express", data: { value: k },
  }));
  await kb.submit(owner, { reason: "rates", ops });
  const index = await kb.searchIndex(desk);
  assert.ok(index);
  const load = t.mock.method(Kernel.prototype, "loadSearch");
  for (const [query, limit] of [["parcelx", 10], ["express", 1]] as const) {
    const live = await kb.search(desk, query, { limit });
    assert.ok(live.length);
    assert.deepEqual(await kb.search(desk, query, { index, limit }), live);
  }
  assert.equal(load.mock.callCount(), 1);
});

for (const [name, make] of Object.entries(DRIVERS)) test(name + " keeps formerly readable words out of a saved index", async t => {
  let ms = Date.parse("2026-04-02T00:00:00Z");
  const kb = await Akb.open(await make(), { clock: () => new Date(ms) });
  t.after(() => kb.close());
  const key = "west.price";
  await kb.submit(owner, { reason: "rate", ops: [{ op: "create", key, kind: "fact", title: "Overnight", data: { value: 5 } }] });
  ms += 1000;
  await kb.submit(owner, { reason: "limit access", ops: [{ op: "update", key, base: 1, set: { audience: "restricted" } }] });
  assert.deepEqual(await kb.history(desk, key), []);
  assert.equal(await kb.searchIndex(desk), null);
  assert.ok(await kb.searchIndex(owner));
});

for (const [name, make] of Object.entries(DRIVERS)) test(name + " puts a project before shared hits without counting another project", async t => {
  const kb = await Akb.open(await make()), local = "project:shop", other = "project:depot";
  t.after(() => kb.close());
  const staff = { ...owner, spaces: [local, other, "main"] }, caller = { ...desk, spaces: [local, "main"] };
  const shared = [..."abcdefghijklmnopqrstuvwxyz"].map(k => ({ op: "create" as const, kind: "fact" as const,
    key: "parcel." + k, title: "Parcel express", data: { value: 1 } }));
  await kb.submit(staff, { reason: "rates", ops: [
    ...shared,
    { op: "create", key: "shop.fee", space: local, kind: "fact", title: "Parcel overrides", data: { value: 2 } },
    { op: "create", key: "depot.only", space: other, kind: "fact", title: "Parcel express", data: { value: 3 }, pinned: true },
  ] });
  const index = await kb.searchIndex(caller);
  assert.ok(index);
  assert.doesNotMatch(index.content, /depot/);
  const query = "parcel express", opts = { spaceFirst: true };
  assert.equal((await kb.search(caller, query, { limit: 1 }))[0]?.space, "main");
  const hits = await kb.search(caller, query, opts);
  assert.equal(hits[0]?.space, local);
  assert.ok(hits.slice(1).every(h => h.space === "main"));
  assert.deepEqual(await kb.search(caller, query, { ...opts, index }), hits);
  assert.deepEqual(await kb.search(caller, query, { ...opts, index, limit: 1 }), hits.slice(0, 1));
  const context = await kb.as(caller).context(query, { ...opts, maxBytes: 0 });
  assert.equal(context.omitted_count, shared.length + 1);
  assert.equal(context.left_out[0], hits[0]?.citation);
  assert.doesNotMatch(JSON.stringify(context), /depot/);
  const reports: string[] = [];
  await assert.rejects(kb.search(caller, query, { index, spaces: [other] }, status => reports.push(status)), { code: "DENIED" });
  assert.deepEqual(reports, []);
  await kb.submit(staff, { reason: "fix", ops: [
    { op: "update", key: "shop.fee", space: local, base: 1, correct: true, set: { title: "Parcel correction" } },
  ] });
  assert.equal((await kb.search(caller, "correction", { ...opts, index }))[0]?.citation, local + "/shop.fee@2");
  const corrected = await kb.searchIndex(caller);
  assert.ok(corrected);
  assert.deepEqual(await kb.search(caller, "overrides", { index: corrected }), await kb.search(caller, "overrides"));
  assert.equal((await kb.history(caller, "shop.fee", { space: local }))[1]?.title, "Parcel overrides");
  await kb.submit(staff, { reason: "replace", ops: [
    { op: "supersede", key: "shop.price", kind: "fact", space: local, title: "Parcel charge",
      data: { value: 7 }, replaces: [{ key: "shop.fee", space: local, base: 2 }] },
  ] });
  const replaced = await kb.searchIndex(caller);
  assert.ok(replaced);
  const load = t.mock.method(Kernel.prototype, "loadSearch");
  for (const query of ["correction", "parcel", "charge", "overrides", "parcel correction"]) {
    const actual = await kb.search(caller, query, { ...opts, index: replaced });
    assert.deepEqual(actual, await kb.search(caller, query, opts));
    assert.ok(actual.every(h => h.key !== "shop.fee"));
    if (query === "correction") assert.equal(actual[0]?.key, "shop.price");
  }
  assert.equal(load.mock.callCount(), 1);
  assert.equal((await kb.history(caller, "shop.fee", { space: local }))[0]?.title, "Parcel correction");
});
