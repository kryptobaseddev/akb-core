import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { Akb, AkbError, sqlite, type Actor, type Submission } from "../src/index.ts";
import { BRIEF } from "../src/limits.ts";
import { DRIVERS, tmp } from "./drivers.ts";

const owner: Actor = { id: "editor", kind: "human", roles: ["owner"], audience: "restricted" };
const desk: Actor = { id: "desk", kind: "agent", audience: "internal" };

for (const [name, open] of Object.entries(DRIVERS)) {
  test(`a retry names the original revisions after another writer publishes on ${name}`, async () => {
    const kb = await Akb.open(await open());
    try {
      const first: Submission = { idempotency_key: "postage", reason: "postage", evidence: [{ type: "document", ref: "letter" }],
        ops: ["shop.fee", "shop.postage"].map(key => ({ op: "create", key, kind: "fact", title: key, data: { value: 2 } })) };
      const receipt = await kb.submit(owner, first);
      assert.deepEqual(receipt.citations, ["shop.fee@1", "shop.postage@1"]);
      await kb.submit({ ...owner, id: "second" }, { reason: "update", ops: [
        { op: "update", key: "shop.fee", base: 1, set: { data: { value: 4 } } },
      ] });
      const head = await kb.head(), retry = await kb.submit(owner, first);
      assert.equal(retry.repeated, true);
      assert.equal(retry.seq, receipt.seq);
      assert.deepEqual(retry.citations, receipt.citations);
      assert.equal(await kb.head(), head);
      const original = await kb.trace(owner, "shop.fee", { known: retry.seq! });
      assert.equal(original?.citation, "shop.fee@1");
      assert.equal(original?.sources?.[0]?.ref, "letter");
      assert.equal((await kb.get(owner, "shop.fee"))?.citation, "shop.fee@2");
      assert.deepEqual((await kb.submit({ ...owner, audience: "public" }, first)).citations, []);
    } finally { await kb.close(); }
  });
  test(`byte-bounded context requires visible pins and pages omitted matches on ${name}`, async () => {
    const kb = await Akb.open(await open());
    try {
      const matches = [..."abcdefghijklmnopqrst"].flatMap(s => ["parcel.x" + s, "parcel.y" + s]);
      const keys = ["parcel.secret", "parcel.first", "parcel.next", ...matches];
      await kb.submit(owner, { reason: "seed", ops: keys.map((key, i) => ({
        op: "create", kind: "fact", key, pinned: i < 3, audience: i === 0 ? "restricted" : "internal",
        title: "Parcel " + key, data: { value: "紙📦" + key },
      })) });
      const read = (maxBytes: number, omissionOffset?: number) => kb.as(desk).context("parcel", { maxBytes, omissionOffset });
      const overflow = (e: unknown) => {
        assert.ok(e instanceof AkbError && e.code === "PINNED_OVERFLOW");
        assert.equal(e.detail, undefined);
        assert.doesNotMatch(e.message, /parcel|\d/);
        return true;
      };
      await assert.rejects(read(0), overflow);
      const hidden = await kb.context({ ...desk, audience: "public" }, { query: "parcel", maxBytes: 0 });
      assert.equal(hidden.omitted_count, 0);
      assert.deepEqual(hidden.left_out, []);
      const all = await read(10000);
      assert.doesNotMatch(JSON.stringify(all), /secret/);
      assert.equal(all.citations.length, keys.length - 1);
      assert.equal(all.omitted_count, 0);
      const firstTwo = all.text.split("\n\n").slice(0, 2).join("\n\n"), size = Buffer.byteLength(firstTwo);
      await assert.rejects(read(size - 1), overflow);
      await assert.rejects(kb.context(desk, { maxBytes: size, budget: 1 }), overflow);
      const first = await read(size), last = await read(size, first.next_omission);
      for (const page of [first, last]) {
        assert.equal(page.text, firstTwo);
        assert.deepEqual(page.citations, ["parcel.first@1", "parcel.next@1"]);
        assert.equal(page.omitted_count, matches.length);
      }
      assert.equal(first.next_omission, BRIEF.omissions);
      assert.equal(first.left_out.length, BRIEF.omissions);
      assert.equal(last.next_omission, undefined);
      assert.deepEqual([...first.left_out, ...last.left_out], all.citations.slice(2));
      assert.deepEqual((await read(size, matches.length)).left_out, []);
      const legacy = await kb.context(desk, { query: "parcel", budget: 1 });
      assert.equal(legacy.more, true);
      assert.equal(legacy.text, "");
      assert.equal(legacy.omitted_count, undefined);
      for (const bad of [-1, 0.5, NaN, Infinity]) {
        await assert.rejects(read(bad), { code: "INVALID" });
        await assert.rejects(read(size, bad), { code: "INVALID" });
      }
    } finally { await kb.close(); }
  });
}

test("one published edit refreshes a 5000-entry reader without copying the whole store", async () => {
  const path = join(tmp(), "shop.db"), kb = await Akb.open(sqlite(path));
  const keys = Array.from({ length: 5000 }, (_, i) => "stock." + String(i).replace(/\d/g, d => "abcdefghij"[Number(d)]!) + "x");
  const read = async () => new Map(await Promise.all(keys.map(async key => [key, await kb.get(desk, key)] as const)));
  try {
    for (let i = 0; i < keys.length; i += 500) await kb.submit(owner, { reason: "seed", ops: keys.slice(i, i + 500).map(key =>
      ({ op: "create", key, title: key, kind: "fact", data: { value: 1 } })) });
    const since = await kb.head(), snapshot = await read(), writer = await Akb.open(sqlite(path));
    try {
      const receipt = await writer.submit(owner, { reason: "new price", ops: [
        { op: "update", key: "stock.ax", base: 1, set: { data: { value: 2 } } },
      ] });
      const diff = await kb.changes(desk, { since });
      assert.equal(diff.more, false);
      assert.equal(diff.total, 1);
      assert.equal(diff.changes[0]?.after?.citation, receipt.citations[0]);
      for (const change of diff.changes) snapshot.set(change.key, change.after);
      assert.deepEqual(snapshot, await read());
    } finally { await writer.close(); }
  } finally { await kb.close(); }
});
