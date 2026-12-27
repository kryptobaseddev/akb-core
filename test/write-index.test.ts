import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Akb, sqlite, writeSearchIndex, type Actor } from "../src/index.ts";
import { Kernel } from "../src/kernel.ts";

const owner: Actor = { id: "owner", kind: "human", roles: ["owner"], audience: "restricted" };
const desk: Actor = { id: "desk", kind: "agent", audience: "internal" };
const clock = () => new Date("2026-04-02T00:00:00Z");

if (process.argv[2] === "--build-index") {
  const dir = process.argv[3]!, kb = await Akb.open(sqlite(join(dir, "kb.db"), { readOnly: true }), { clock });
  const index = await kb.searchIndex(desk);
  await kb.close();
  assert.ok(index);
  // Hold real writers after flushing and closing their files, before publishing.
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    process.send?.(to);
    await once(process, "message");
    await rename(from, to);
  };
  syncBuiltinESMExports();
  await writeSearchIndex(dir, index);
} else test("concurrent builders and an interrupted publication preserve the previous search index", async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), "akb-index-"));
  const kb = await Akb.open(sqlite(join(dir, "kb.db")), { clock });
  t.after(async () => { await kb.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await kb.submit(owner, { reason: "seed", ops: [
    { op: "create", key: "parcel.rate", kind: "fact", title: "Overnight express", data: { value: 9 } },
    { op: "create", key: "private.rate", kind: "fact", title: "Restricted", audience: "restricted", data: { value: 3 } },
  ] });
  const old = await kb.searchIndex(owner), next = await kb.searchIndex(desk);
  assert.ok(old && next);
  const previous = await writeSearchIndex(dir, old);
  assert.equal(dirname(previous), dir);
  await assert.rejects(writeSearchIndex(dir, { ...old, digest: "../escape" }), { code: "BAD_DIGEST" });
  assert.notEqual(await writeSearchIndex(dir, { ...old, content: "damaged" }), previous);

  const build = () => {
    const child = fork(import.meta.filename, ["--build-index", dir], { execArgv: ["--no-warnings"], timeout: 30000 });
    const exit = once(child, "exit");
    const ready = Promise.race([once(child, "message").then(([path]) => String(path)), exit.then(() => assert.fail("missed rename"))]);
    return { child, exit, ready };
  };
  const killed = build(), a = build(), b = build();
  const [path, first, second] = await Promise.all([killed.ready, a.ready, b.ready]);
  assert.equal(path, first);
  assert.equal(path, second);
  killed.child.kill("SIGKILL");
  await killed.exit;
  await assert.rejects(fs.stat(path), { code: "ENOENT" });
  a.child.send("publish");
  b.child.send("publish");
  assert.deepEqual(await Promise.all([a.exit, b.exit]), [[0, null], [0, null]]);
  assert.equal(await fs.readFile(path, "utf8"), next.content);
  if (process.platform !== "win32") assert.equal((await fs.stat(path)).mode & 0o077, 0);
  const index = { digest: old.digest, content: await fs.readFile(previous, "utf8") };
  assert.deepEqual(index, old);
  const load = t.mock.method(Kernel.prototype, "loadSearch");
  assert.equal((await kb.search(owner, "overnight", { index }))[0]?.citation, "parcel.rate@1");
  assert.equal(load.mock.calls[0]?.result, true);
});

if (process.argv[2] !== "--build-index") test("a refused rename accepts only an identical private publication", async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), "akb-collision-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const index = { digest: "a".repeat(64), content: "café\n" }, path = await writeSearchIndex(dir, index);
  const rename = fs.rename, publish = () => writeSearchIndex(dir, index);
  const collision = Object.assign(new Error("rename refused"), { code: "EPERM" });
  fs.rename = async () => { throw collision; };
  syncBuiltinESMExports();
  try {
    assert.equal(await publish(), path);
    collision.code = "EEXIST";
    assert.equal(await publish(), path);
    collision.code = "EIO";
    const refused = () => assert.rejects(publish(), e => e === collision);
    await refused();
    collision.code = "EPERM";
    await fs.writeFile(path, "cafè\n");
    await refused();
    assert.equal(await fs.readFile(path, "utf8"), "cafè\n");
    await fs.rm(path);
    await refused();
    if (process.platform !== "win32") {
      await fs.writeFile(path, index.content, { mode: 0o600 });
      await fs.chmod(path, 0o644);
      await refused();
      await fs.chmod(path, 0o600);
      const other = join(dir, "other");
      await fs.link(path, other);
      await refused();
      await fs.rm(path);
      await fs.symlink(other, path);
      await refused();
      await fs.rm(path);
      await fs.rm(other);
    }
    assert.deepEqual(await fs.readdir(dir), []);
  } finally { fs.rename = rename; syncBuiltinESMExports(); }
});
