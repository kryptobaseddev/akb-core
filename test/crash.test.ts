import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Akb, sqlite, type Actor, type Op } from "../src/index.ts";

const owner: Actor = { id: "owner", kind: "human", roles: ["owner"], audience: "restricted" };
const fact = (key: string, value: number): Op => ({ op: "create", key, kind: "fact", title: key, data: { value } });
const file = "knowledge.db";

if (process.argv[2] === "--kill-test-writer") {
  const [, , , job, stage] = process.argv;
  const driver = sqlite(file), table = job === "schema" ? "akb_schema" : "akb_revision";
  let armed = false, inserted = false;
  const kill = () => {
    writeSync(1, "reached");
    process.kill(process.pid, "SIGKILL");
  };
  // Intercept the first changed row inside the real transaction or the return from
  // COMMIT before the engine can acknowledge it. No timing race with the parent.
  const kb = await Akb.open({ ...driver, write: async fn => {
    const result = await driver.write(sql => fn({ ...sql, all: async (q, p) => {
      const rows = await sql.all(q, p);
      if (armed && q.startsWith("INSERT INTO " + table + " ")) {
        inserted = true;
        if (stage === "inside") kill();
      }
      return rows;
    } }));
    if (inserted) kill();
    return result;
  } });
  const ack = await kb.submit(owner, { reason: "first", ops: [fact("parcel.fee", 8)] });
  assert.equal(ack.status, "published");
  writeSync(1, String(ack.seq) + " ");
  armed = true;
  if (job === "schema") await kb.setSchema(owner, { akb: "1.0", name: "shop", version: "1.0.0", extends: "akb-core",
    kinds: { shipment: { fields: { tracking: { type: "string" } } } } });
  else await kb.submit(owner, { reason: "next", ops: job === "write" ? [fact("returns.days", 30)]
    : [fact("returns.days", 30), fact("rental.deposit", 100)] });
  assert.fail("writer missed the crash point");
} else {
  for (const job of ["write", "batch", "schema"]) for (const stage of ["inside", "committed"]) {
    test(`SQLite survives termination during ${job} (${stage})`, async t => {
      const dir = mkdtempSync(join(tmpdir(), "akb-crash-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const child = spawnSync(process.execPath, ["--no-warnings", import.meta.filename, "--kill-test-writer", job, stage],
        { cwd: dir, encoding: "utf8", timeout: 30000 });
      assert.ifError(child.error);
      assert.match(child.stdout, /^\d+ reached$/, child.stderr);
      if (process.platform !== "win32") assert.equal(child.signal, "SIGKILL");
      else assert.notEqual(child.status, 0);
      const committed = stage === "committed", ack = parseInt(child.stdout, 10);
      const kb = await Akb.open(sqlite(join(dir, file)));
      try {
        const value = async (key: string) => (await kb.get(owner, key, { kind: "fact" }))?.data.value;
        assert.equal(await value("parcel.fee"), 8);
        assert.equal(await value("returns.days"), committed && job !== "schema" ? 30 : undefined);
        assert.equal(await value("rental.deposit"), committed && job === "batch" ? 100 : undefined);
        assert.equal(kb.schema.kinds.has("shipment"), committed && job === "schema");
        // A schema change advances the event log, not the content head.
        const checkpoint = await kb.checkpoint();
        assert.ok(checkpoint && (committed ? checkpoint.seq > ack : checkpoint.seq === ack));
        assert.deepEqual(await kb.pending(owner), []);
        assert.deepEqual(await kb.verifyIntegrity(), []);
        // A host may keep its own write transaction open on a different file.
        const host = new DatabaseSync(join(dir, "host.db"));
        try {
          host.exec("BEGIN IMMEDIATE");
          assert.equal((await kb.submit(owner, { reason: "recovered", ops: [fact("support.hours", 4)] })).status, "published");
          host.exec("COMMIT");
        } finally { host.close(); }
      } finally { await kb.close(); }
    });
  }
}
