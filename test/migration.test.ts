import assert from "node:assert/strict";
import { test } from "node:test";
import { Akb, type Actor } from "../src/index.ts";
import { importRecords, type MigrationRecord } from "../src/migration.ts";
import { DRIVERS } from "./drivers.ts";

const owner: Actor = { id: "operator", kind: "human", audience: "restricted", roles: ["owner"] };
const first: MigrationRecord = {
  id: "legacy/1", date: "2024-01-01", sources: [{ type: "document", ref: "Handbook" }],
  entry: { key: "returns.period", kind: "fact", title: "Return period", data: { value: 10, unit: "days" } },
};
const next: MigrationRecord = {
  id: "legacy/2", date: "2025-01-01T12:00:00+01:00", sources: [{ type: "document", ref: "Revised terms", quote: "Two weeks" }],
  entry: { key: "refunds.window", kind: "fact", title: "Refund window", data: { value: 14, unit: "days" } }, replaces: [first.id],
};

for (const [name, make] of Object.entries(DRIVERS)) test(`${name} imports source records once, with reversible links and individual sources`, async () => {
  const kb = await Akb.open(await make());
  const migrate = (apply?: string) => importRecords(kb, owner, "initial", [first, next], { apply });
  try {
    const before = await kb.head(), draft = await migrate();
    assert.equal(draft.results, null);
    assert.equal(await kb.head(), before);
    const receipt = await migrate(draft.digest);
    assert.deepEqual(receipt.results?.map(r => r.status), ["published", "published"]);
    const head = await kb.head();
    const old = { at: "2024-06-01" };
    assert.equal((await kb.get(owner, first.entry.key, { ...old, kind: "fact" }))?.data.value, 10);
    assert.deepEqual((await kb.trace(owner, first.entry.key, old))?.sources, first.sources);
    const found = await kb.get(owner, first.entry.key);
    assert.equal(found?.key, next.entry.key);
    assert.equal(found?.trust, "machine");
    assert.equal(found?.valid.from, "2025-01-01T11:00:00.000Z");
    const trace = await kb.trace(owner, next.entry.key);
    assert.deepEqual(trace?.sources, next.sources);
    assert.deepEqual(JSON.parse(trace!.reason!), { id: next.id, date: next.date, replaces: [first.id] });
    assert.ok((await migrate(draft.digest)).results?.every(r => r.repeated));
    await assert.rejects(importRecords(kb, owner, "initial", [first]), { code: "IDEMPOTENCY_CONFLICT" });
    assert.equal(await kb.head(), head);
    const rollback = await kb.undoRun(owner, receipt.run, "revert import");
    assert.deepEqual(rollback.undone, receipt.results!.map(r => r.id).reverse());
    const after = await kb.head();
    assert.ok((await migrate(draft.digest)).results?.every(r => r.undone));
    assert.equal(await kb.head(), after);
    assert.equal(await kb.get(owner, first.entry.key), null);
    assert.equal(await kb.get(owner, next.entry.key), null);
    assert.deepEqual(await kb.verifyIntegrity(), []);
  } finally { await kb.close(); }
});

for (const [name, make] of Object.entries(DRIVERS)) test(name + " hides import citations after access changes", async t => {
  const kb = await Akb.open(await make()), author = { ...owner, audience: "internal" };
  t.after(() => kb.close());
  const send = (apply?: string) => importRecords(kb, author, "first", [first], { apply });
  const { digest } = await send();
  assert.deepEqual((await send(digest)).results?.[0]?.citations, ["returns.period@1"]);
  await kb.submit(owner, { reason: "limit access", ops: [{ op: "update", key: first.entry.key, base: 1, set: { audience: "restricted" } }] });
  assert.equal(await kb.get(author, first.entry.key), null);
  const head = await kb.head();
  for (const retry of [await send(), await send(digest)]) {
    assert.equal(retry.results?.[0]?.repeated, true);
    assert.deepEqual(retry.results?.[0]?.citations, []);
  }
  assert.equal(await kb.head(), head);
});

test("invalid, stale and conflicting imports never partially apply", async () => {
  const kb = await Akb.open(await DRIVERS.sqlite!());
  try {
    const load = (records: MigrationRecord[], apply?: string) => importRecords(kb, owner, "sample", records, { apply });
    await assert.rejects(load([next]), { code: "INVALID" });
    await assert.rejects(load([first, first]), { code: "INVALID" });
    await assert.rejects(load([{ ...first, sources: [] }]), { code: "INVALID" });
    await assert.rejects(load([first, { ...next, entry: { ...next.entry, space: "market:north" } }]), { code: "INVALID" });
    await assert.rejects(load([{ ...first, entry: { ...first.entry, audience: "restricted" } }, next]), { code: "AUDIENCE_LEAK" });
    await assert.rejects(importRecords(kb, { ...owner, kind: "agent" }, "sample", [first]), { code: "DENIED" });
    const draft = await load([first, next]);
    await kb.submit(owner, { ops: [{ ...next.entry, op: "create" }], reason: "another writer" });
    const head = await kb.head();
    await assert.rejects(load([first, next], draft.digest), { code: "CONFLICT" });
    await assert.rejects(load([first, next]), { code: "EXISTS" });
    assert.equal(await kb.head(), head);
    assert.equal(await kb.get(owner, first.entry.key), null);
    assert.deepEqual(await kb.verifyIntegrity(), []);
  } finally { await kb.close(); }
});

test("review, evidence validation and later edits also apply to imports", async () => {
  const kb = await Akb.open(await DRIVERS.sqlite!(), { checkEvidence: async e => e.ref === "Handbook" });
  try {
    const author = { ...owner, roles: [] };
    const run = (apply?: string) => importRecords(kb, author, "first", [first], { apply });
    await assert.rejects(importRecords(kb, owner, "unverified", [first, next]), { code: "EVIDENCE_REQUIRED" });
    const pending = await run((await run()).digest);
    assert.equal(pending.results?.[0]?.status, "pending");
    assert.equal(await kb.get(owner, first.entry.key), null);
    await kb.withdraw(author, pending.results![0]!.id);
    assert.equal((await run()).results?.[0]?.status, "withdrawn");
    assert.deepEqual(await kb.pending(owner), []);
    const draft = await importRecords(kb, owner, "another", [first]);
    const applied = await importRecords(kb, owner, "another", [first], { apply: draft.digest });
    await kb.submit(owner, { ops: [{ op: "update", key: first.entry.key, base: 1, set: { data: { value: 17 } } }], reason: "local edit" });
    const head = await kb.head();
    const retry = await importRecords(kb, owner, "another", [first], { apply: draft.digest });
    assert.equal(retry.results?.[0]?.id, applied.results?.[0]?.id);
    assert.equal(await kb.head(), head);
    assert.equal((await kb.get(owner, first.entry.key, { kind: "fact" }))?.data.value, 17);
    assert.deepEqual(await kb.verifyIntegrity(), []);
  } finally { await kb.close(); }
});
