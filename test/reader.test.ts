import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { readerBundle } from "../scripts/build-read.ts";
import { Akb, sqlite, type Actor } from "../src/index.ts";

test("one file reads the live WAL with the host's permissions and never creates a store", async t => {
  const dir = mkdtempSync(join(tmpdir(), "akb-reader-")), path = join(dir, "kb.db"), file = join(dir, "read.mjs");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(file, readerBundle);
  const reader: typeof import("../src/read.ts") = await import(pathToFileURL(file).href);
  assert.deepEqual(Object.keys(reader).sort(), ["get", "read", "search"]);
  const owner: Actor = { id: "owner", kind: "human", roles: ["owner"], audience: "restricted" };
  const desk: Actor = { id: "desk", kind: "agent", audience: "internal" };
  await assert.rejects(reader.get(path, desk, "parcel.fee"));
  assert.equal(existsSync(path), false);
  const kb = await Akb.open(sqlite(path));
  try {
    await kb.submit(owner, { reason: "initial", ops: [
      { op: "create", kind: "fact", key: "parcel.fee", title: "Overnight fee", data: { value: 9 } },
      { op: "create", kind: "fact", key: "staff.rate", title: "Restricted overtime", audience: "restricted", data: { value: 73 } },
    ] });
    assert.ok(existsSync(path + "-wal"));
    assert.deepEqual(await reader.get(path, desk, "parcel.fee"), await kb.get(desk, "parcel.fee"));
    assert.equal(await reader.get(path, desk, "staff.rate"), null);
    assert.ok(await reader.get(path, owner, "staff.rate"));
    assert.doesNotMatch(await reader.read(path, desk, "staff.rate@1"), /73|overtime/);
    assert.deepEqual(await reader.search(path, desk, "overtime"), []);
    const index = await kb.searchIndex(desk);
    assert.ok(index);
    assert.deepEqual(await reader.search(path, desk, "overnight", index), await kb.search(desk, "overnight"));
    await kb.submit(owner, { reason: "new price", ops: [{ op: "update", key: "parcel.fee", base: 1, set: { data: { value: 12 } } }] });
    const before = await kb.checkpoint();
    assert.equal((await reader.get(path, desk, "parcel.fee"))?.rev, 2);
    assert.equal((await reader.search(path, desk, "overnight", index))[0]?.citation, "parcel.fee@2");
    assert.equal(await reader.read(path, desk, "parcel.fee@1"), await kb.as(desk).read(["parcel.fee@1"]));
    assert.deepEqual(await reader.search(path, desk, "overnight"), await kb.search(desk, "overnight"));
    await assert.rejects(reader.get(path, { ...desk, id: "" }, "parcel.fee"), { code: "DENIED" });
    assert.deepEqual(await kb.checkpoint(), before);
  } finally { await kb.close(); }
});
