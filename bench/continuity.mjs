// After npm run build, run node --no-warnings bench/continuity.mjs 3.
// Or copy both continuity files to a folder with @cleocode/akb-core@0.14.0 installed.
// Synthetic SQLite and one host-authorized reference. No model, replication or live migration.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Akb, sqlite } from "@cleocode/akb-core/engine-file";
import { openReference } from "@cleocode/akb-core/reference";
import fixture from "./continuity.json" with { type: "json" };

const { expected, sections, permit, replacement } = fixture;
assert.equal(fixture.version, 1);
const owner = { id: "owner", kind: "human", roles: ["owner"], audience: "restricted", spaces: ["project:east", "project:west"] };
const worker = space => ({ id: "worker", kind: "agent", audience: "internal", spaces: [space] });
const east = worker("project:east"), west = worker("project:west");
const decision = e => [e.citation, e.data.decision, e.data.rationale];
const source = () => hash("sha256", readFileSync("approved.json"));
const reference = () => openReference(readFileSync("reference.json"), expected.artifact, source);
const evidence = [{ type: "document", ref: sections[0].id + "@" + hash("sha256", JSON.stringify(sections[0])) }];
const submit = { ops: [replacement], evidence, reason: "Apply signing hold", idempotency_key: "signing-hold" };
const open = () => Akb.open(sqlite("memory.db"), {
  checkEvidence: async e => e.type === "document" && e.ref === reference().get(sections[0].id).citation,
});

async function write(elapsed) {
  const kb = await open();
  const create = op => kb.submit(owner, { reason: "Record plan", ops: [op] });
  const first = await create(fixture.east), coldWrite = elapsed();
  const second = await create(fixture.west), warmWrite = elapsed() - coldWrite;
  assert.equal(first.status, "published");
  assert.equal(second.status, "published");
  await create(permit);
  assert.equal((await kb.get(east, permit.key)).data.value, "Guest");
  const prior = await kb.get(east, "release.plan");
  const edit = data => ({ reason: "Revise plan", ops: [
    { op: "update", space: prior.space, key: prior.key, base: prior.rev, read: prior.valid, set: { data } },
  ] });
  const other = await open();
  try {
    await other.submit({ ...owner, id: "reviewer" }, edit(fixture.winner));
    await assert.rejects(kb.submit(owner, edit(fixture.loser)), { code: expected.conflict });
  } finally { await other.close(); }
  await kb.submit(owner, { reason: "Withdraw access", ops: [
    { op: "update", space: permit.space, key: permit.key, base: 1, set: { audience: "restricted" } },
  ] });
  assert.equal(await kb.get(east, permit.key), expected.revoked);
  const { buildReference } = await import("@cleocode/akb-core/build-reference");
  writeFileSync("approved.json", JSON.stringify(sections), { flag: "wx" });
  const artifact = buildReference(sections, source());
  assert.equal(artifact.digest, expected.artifact);
  writeFileSync("reference.json", artifact.content, { flag: "wx" });
  assert.equal((await kb.submit(owner, submit)).status, "published");
  // Simulate loss of the receipt after publication, before a clean close.
  writeSync(1, JSON.stringify({ coldWrite, warmWrite }));
  process.kill(process.pid, "SIGKILL");
}

async function recover(elapsed) {
  const kb = await open();
  try {
    const current = await kb.get(east, "release.plan"), trace = await kb.trace(east, "release.plan");
    const reader = reference(), rule = reader.get("release.hold"), recovery = elapsed();
    assert.deepEqual(decision(current), expected.east);
    assert.equal(current.redirected_from, "release.plan");
    assert.equal(trace.citation, current.citation);
    assert.equal(trace.author, "owner");
    assert.deepEqual(trace.sources, [{ type: "document", ref: expected.evidence }]);
    assert.equal(rule.source, expected.source);
    assert.equal(rule.citation, expected.evidence);
    assert.equal(rule.text, current.data.decision);
    assert.deepEqual(decision(await kb.get(west, "release.plan")), expected.west);
    assert.equal(await kb.get(west, replacement.key), null);
    const history = await kb.history(east, "release.plan", { space: "project:east" });
    assert.deepEqual(history.map(e => [e.citation, e.data.decision]), expected.history);
    assert.equal((await kb.get(owner, permit.key)).audience, "restricted");
    for (const key of [permit.key, "missing.permit"]) {
      assert.equal(await kb.get(east, key), null);
      assert.equal(await kb.trace(east, key), null);
      assert.deepEqual(await kb.history(east, key, { space: "project:east" }), []);
    }
    assert.deepEqual(await kb.search(east, "Lavender"), []);
    const mark = await kb.checkpoint(), retry = await kb.submit(owner, submit);
    assert.ok(retry.repeated);
    assert.deepEqual(retry.citations, [current.citation]);
    assert.deepEqual(await kb.checkpoint(), mark);
    assert.deepEqual(await kb.verifyIntegrity(), []);
    assert.deepEqual(await kb.verifyChanges(), []);
    // The host pins the artifact independently and checks its authority on every use.
    for (const available of [true, false]) {
      if (available) writeFileSync("approved.json", "[]");
      else rmSync("approved.json");
      for (const read of [reference, () => reader.get(rule.id), () => reader.search("signing")])
        assert.throws(read, { code: expected.unavailable });
    }
    return { recovery };
  } finally { await kb.close(); }
}

const [, , mode, stamp] = process.argv;
if (stamp) {
  // Reject a direct invocation of a child mode in a real project directory.
  assert.equal(dirname(process.cwd()), realpathSync(tmpdir()));
  assert.match(basename(process.cwd()), /^akb-continuity-[a-zA-Z0-9]{6}$/);
  const elapsed = () => Number(process.hrtime.bigint() - BigInt(stamp)) / 1e6;
  if (mode === "--write") await write(elapsed);
  else {
    assert.equal(mode, "--recover");
    console.log(JSON.stringify(await recover(elapsed)));
  }
} else {
  const samples = Number(mode ?? 3), runs = [];
  assert.ok(Number.isSafeInteger(samples) && samples > 0);
  for (let i = 0; i < samples; i++) {
    const cwd = mkdtempSync(join(tmpdir(), "akb-continuity-"));
    const run = stage => {
      const child = spawnSync(process.execPath, ["--no-warnings", import.meta.filename, stage, String(process.hrtime.bigint())],
        { cwd, encoding: "utf8", timeout: 30000 });
      assert.ifError(child.error);
      if (stage === "--recover") assert.equal(child.status, 0, child.stderr);
      else if (process.platform === "win32") assert.notEqual(child.status, 0, child.stderr);
      else assert.equal(child.signal, "SIGKILL", child.stderr);
      return JSON.parse(child.stdout);
    };
    try { runs.push({ ...run("--write"), ...run("--recover") }); }
    finally { rmSync(cwd, { recursive: true, force: true }); }
  }
  // Warm filesystem. Cold write includes spawn, imports, a new store and its first decision.
  // Warm write adds another decision. Recovery includes spawn through reading the hold and its evidence.
  const median = key => {
    const a = runs.map(r => r[key]).sort((a, b) => a - b);
    return (a[Math.floor((samples - 1) / 2)] + a[Math.floor(samples / 2)]) / 2;
  };
  console.log(JSON.stringify({ fixture: fixture.version, status: "passed", node: process.version, platform: process.platform,
    runs_ms: runs, median_ms: Object.fromEntries(Object.keys(runs[0]).map(k => [k, median(k)])) }));
}
