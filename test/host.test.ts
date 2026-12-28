import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { Akb, AkbError, sqlite, type Actor, type Submission } from "../src/index.ts";
import { BRIEF } from "../src/limits.ts";
import type { Driver, Sql } from "../src/driver.ts";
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
  test(`a retry of one entry reads only its versions, and of many asks once, on ${name}`, async () => {
    const boss: Actor = { ...owner, spaces: ["main", "market:eu"] }, inner = await open(), asked: { sql: string; params: Parameters<Sql["all"]>[1]; rows: number }[] = [];
    const spy = (s: Sql): Sql => ({ all: async (sql, params) => { const rows = await s.all(sql, params); asked.push({ sql, params, rows: rows.length }); return rows; }, script: (sql) => s.script(sql) });
    const driver: Driver = { ...inner, write: (fn) => inner.write((s) => fn(spy(s))), read: (fn) => inner.read((s) => fn(spy(s))) };
    const kb = await Akb.open(driver);
    const send = async (sub: Submission, by = boss) => { asked.length = 0; const got = await kb.submit(by, sub); return { got, all: asked.length, last: asked.filter((q) => q.sql.includes("MAX(x.rev)")).map((q) => q.rows), looks: asked.filter((q) => q.sql.includes("akb_revision r") && q.sql.includes("r.changeset_id=?")) }; };
    const letters = (i: number) => String(i).replace(/\d/g, (d) => "abcdefghij"[Number(d)]!);
    const fact = (key: string, value: number, more = {}) => ({ op: "create" as const, kind: "fact" as const, key, title: "Item " + key, data: { value }, ...more });
    try {
      const one: Submission = { idempotency_key: "one", reason: "one", ops: [fact("shop.fee", 1)] };
      const many: Submission = { idempotency_key: "many", reason: "many", ops: Array.from({ length: 200 }, (_, i) => fact("stock.x" + letters(i), i)) };
      const two: Submission = { idempotency_key: "two", reason: "two", ops: [fact("stock.first", 1), fact("stock.second", 2)] };
      // One name in two spaces, and one entry written twice: its usual text and what holds for a while.
      const spaces: Submission = { idempotency_key: "spaces", reason: "spaces", ops: [fact("shop.tax", 2, { space: "market:eu" }), fact("shop.tax", 1)] };
      const twice: Submission = { idempotency_key: "twice", reason: "twice", ops: [
        { op: "update", key: "shop.fee", base: 1, set: { data: { value: 2 } } },
        { op: "update", key: "shop.fee", base: 1, override: true, valid: { from: "2020-01-01", to: "2020-02-01" }, set: { data: { value: 3 } } },
      ] };
      const mixed: Submission = { idempotency_key: "mixed", reason: "mixed", ops: [{ op: "verify", key: "stock.second", base: 1 }, { op: "retire", key: "stock.first", base: 1 }, fact("stock.third", 3)] };
      const checks: Submission = { idempotency_key: "checks", reason: "checks", ops: [{ op: "verify", key: "stock.second", base: 1 }] };
      const sent = [one, many, two, spaces, twice, mixed, checks], first = [];
      for (const s of sent) first.push((await send(s)).got);
      assert.deepEqual(first[3]!.citations, ["market:eu/shop.tax@1", "shop.tax@1"]);
      assert.deepEqual(first[4]!.citations, ["shop.fee@2", "shop.fee@3"]);
      const same = async () => { for (const [i, s] of sent.entries()) { const { got } = await send(s); assert.equal(got.repeated, true); assert.deepEqual([got.id, got.seq, got.citations], [first[i]!.id, first[i]!.seq, first[i]!.citations]); } };
      await same();
      // Two hundred entries are asked about in parts and not one by one, and so is who may see them. A change that wrote nothing asks for no versions.
      const wide = await send(many), narrow = await send(two), single = await send(one);
      assert.ok(narrow.all <= 6, `${narrow.all} questions for two entries`);
      assert.ok(wide.all <= narrow.all + 2, `${wide.all} questions for 200 entries, ${narrow.all} for two`);
      assert.deepEqual([wide, narrow, single, await send(checks)].map((x) => x.looks.length), [1, 1, 1, 0]);
      // The versions of one entry are reached by an index, not by reading them all.
      const { sql, params } = single.looks[0]!;
      const plan = JSON.stringify(await inner.read(async (s) => {
        if (inner.dialect === "sqlite") return s.all("EXPLAIN QUERY PLAN " + sql, params);
        await s.all("SET LOCAL enable_seqscan=off");
        return s.all("EXPLAIN " + sql, params);
      }));
      assert.doesNotMatch(plan, /SCAN [re]\b|Seq Scan/);
      for (const found of inner.dialect === "sqlite" ? [/e USING.*\(space=\? AND key=\?\)/, /r USING.*\(entry_id=\?/] : [/Index Cond: [^"]*space = [^"]*key = /, /Index Cond: [^"]*entry_id = /]) assert.match(plan, found);
      // Later edits, an undo and a closing change what stands now, not what was written then.
      await kb.submit({ ...boss, id: "second" }, { reason: "later", ops: [{ op: "update", key: "stock.third", base: 1, set: { data: { value: 9 } } }] });
      await kb.undo(boss, first[4]!.id, "undo it");
      await same();
      const mine: Actor = { ...boss, audience: "internal" };
      await kb.submit(boss, { reason: "close", ops: [{ op: "update", key: "stock.xa", base: 1, set: { audience: "restricted" } }] });
      assert.deepEqual((await send(many, mine)).got.citations, []);
      assert.deepEqual((await send(two, mine)).got.citations, first[2]!.citations);
      // Once an entry is closed its last audience decides, and only that version is read, however many there were.
      // Who could not read it as it was first written stays outside, whatever came later.
      const ended = async (name: string, first: "restricted" | "internal", between: "restricted" | "internal", then: "restricted" | "internal") => {
        const keys = ["a", "b", "c"].map((x) => name + "." + x), made: Submission = { idempotency_key: name, reason: name, ops: keys.map((key, i) => fact(key, i, { audience: first })) };
        const { got } = await send(made);
        for (const base of [1, 2, 3, 4]) await kb.submit(boss, { reason: "edit", ops: keys.map((key) => ({ op: "update" as const, key, base, set: { data: { value: base * 10 }, audience: base < 4 ? between : then } })) });
        await kb.submit(boss, { reason: "end", ops: keys.map((key) => ({ op: "retire" as const, key, base: 5 })) });
        const again = await send(made, mine);
        assert.deepEqual(again.last, [3]);
        assert.equal(got.citations.length, 3);
        assert.deepEqual(again.got.citations, first === "internal" && then === "internal" ? got.citations : []);
        assert.deepEqual((await send(made)).got.citations, got.citations);
      };
      await ended("shut", "internal", "internal", "restricted");
      await ended("opened", "internal", "restricted", "internal");
      await ended("begun", "restricted", "restricted", "internal");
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
