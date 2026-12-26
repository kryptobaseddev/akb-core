import assert from "node:assert/strict";
import { test } from "node:test";
import { Akb, type Actor } from "../src/index.ts";
import { Kernel } from "../src/kernel.ts";
import { DRIVERS } from "./drivers.ts";

const owner: Actor = { id: "owner", kind: "human", roles: ["owner"], audience: "restricted" };
const desk: Actor = { id: "desk", kind: "agent", audience: "internal" };
for (const [name, make] of Object.entries(DRIVERS)) test(name + " checks a saved index before looking up live rows", async t => {
  let ms = Date.parse("2026-04-02T00:00:00Z");
  const clock = () => new Date(ms), kb = await Akb.open(await make(), { clock });
  t.after(() => kb.close());
  await kb.submit(owner, { reason: "seed", ops: [
    { op: "create", key: "west.rate", kind: "fact", title: "Overnight express west", data: { value: 5 } },
    { op: "create", key: "east.rate", kind: "fact", title: "Overnight express east", data: { value: 9 } },
    { op: "create", key: "private.rate", kind: "fact", title: "Overnight voucher", audience: "restricted", data: { value: 3 } },
  ] });
  const index = await kb.searchIndex(desk);
  assert.ok(index);
  assert.doesNotMatch(index.content, /private\.rate/);
  assert.ok(!Buffer.from(JSON.parse(index.content).data, "base64").includes("voucher"));
  const load = t.mock.method(Kernel.prototype, "loadSearch");
  for (const query of ["overnight", "overnigt", "east", "voucher", "nothing"]) {
    assert.deepEqual(await kb.as(desk).search(query, { index, limit: 1 }), await kb.search(desk, query, { limit: 1 }));
  }
  assert.equal(load.mock.callCount(), 5);
  assert.ok(load.mock.calls.every(call => call.result === true));
  for (const damaged of [{ ...index, content: index.content.slice(1) }, { ...index, digest: "" }, await kb.searchIndex(owner)]) {
    assert.deepEqual(await kb.search(desk, "overnight", { index: damaged }), await kb.search(desk, "overnight"));
  }
  assert.deepEqual(await kb.search(owner, "voucher", { index }), await kb.search(owner, "voucher"));
  assert.deepEqual(await kb.search(desk, "east", { index, kind: "rule" }), []);
  ms -= 1000;
  assert.deepEqual(await kb.search(desk, "east", { index }), await kb.search(desk, "east"));
  ms += 2000;
  await kb.submit(owner, { reason: "edit", ops: [{ op: "update", key: "east.rate", base: 1, set: { title: "Morning delivery" } }] });
  assert.equal((await kb.search(desk, "morning", { index }))[0]?.citation, "east.rate@2");
  assert.equal(load.mock.callCount(), 5);
  await kb.submit(owner, { reason: "schedule", ops: [{ op: "create", kind: "fact", key: "future.rate", title: "Holiday", valid: { from: "2027-01-01" }, data: { value: 10 } }] });
  ms += 86400000;
  assert.equal(await kb.searchIndex(desk), null);
});
