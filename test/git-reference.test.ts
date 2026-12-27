import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildGitDocs, buildGitReference, checkGitIndex, gitSource, openGitDocs, type GitDocs } from "../src/git.ts";
import { Akb, sqlite, type Actor } from "../src/index.ts";
import { openReference } from "../src/reference.ts";
import { DRIVERS, tmp } from "./drivers.ts";

const owner: Actor = { id: "publisher", kind: "human", roles: ["owner"], audience: "restricted", spaces: ["project:*", "main"] };
const worker = (project: string): Actor => ({ id: "worker", kind: "agent", audience: "internal", spaces: ["project:" + project, "main"] });

function checkout() {
  const root = tmp();
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toUpperCase().startsWith("GIT_")) delete env[key];
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8",
    env: { ...env, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "no-config") } }).trim();
  git("init", "--quiet", "-b", "stable");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "core.autocrlf", "false");
  const commit = (all = true) => {
    if (all) git("add", "-A");
    git("commit", "--quiet", "-m", "review");
    return git("rev-parse", "HEAD");
  };
  return { root, git, commit, env };
}

test("Git reads approved blobs, checks the scope, stops across checkouts and refuses tracked stores", () => {
  const { root, git, commit, env } = checkout();
  const path = "release guide.md", config = { root, scope: "orchard/project/docs", files: [{ id: "publish", path }] };
  const save = (text: string) => writeFileSync(join(root, path), text);
  save("Use staging first.\n");
  writeFileSync(join(root, "second.txt"), "📝\r\nNext line");
  const first = commit(), file = buildGitReference(config, first);
  const reader = openReference(file.content, file.digest, () => gitSource(config));
  const multi = buildGitReference({ ...config, files: [{ id: "second", path: "second.txt" }, ...config.files] }, first);
  const both = openReference(multi.content, multi.digest, () => multi.source);
  assert.equal(both.get("second").text, "📝\r\nNext line");
  assert.equal(both.get("publish").text, "Use staging first.\n");
  const child = join(root, "nested");
  mkdirSync(join(child, ".git"), { recursive: true });
  assert.throws(() => gitSource({ ...config, root: child }), { code: "INVALID" });
  rmdirSync(join(child, ".git"));
  rmdirSync(child);
  save("unreviewed draft");
  git("add", path);
  assert.deepEqual(buildGitReference(config, first), file);
  assert.equal(reader.get("publish").text, "Use staging first.\n");
  for (const scope of ["orchard/global/docs", "orchard/project/decisions", "quarry/project/docs"])
    assert.throws(() => openReference(file.content, file.digest, () => gitSource({ ...config, scope })), { code: "STALE_BASE" });
  assert.throws(() => buildGitReference({ ...config, files: [{ id: "publish", path: "../private.md" }] }, first), { code: "NOT_FOUND" });
  git("checkout", "-qb", "next");
  save("Verify reviews before publishing.");
  const next = commit(), updated = buildGitReference(config, next);
  assert.throws(() => buildGitReference(config, first), { code: "STALE_BASE" });
  assert.throws(() => reader.get("publish"), { code: "STALE_BASE" });
  const latest = openReference(updated.content, updated.digest, () => gitSource(config));
  assert.match(latest.get("publish").text, /reviews/);
  git("checkout", "-q", "stable");
  assert.throws(() => latest.search("reviews"), { code: "STALE_BASE" });
  assert.match(reader.get("publish").text, /staging/);
  git("rm", "-q", path);
  const retired = commit();
  assert.throws(() => reader.get("publish"), { code: "STALE_BASE" });
  assert.throws(() => buildGitReference(config, retired), { code: "NOT_FOUND" });
  assert.throws(() => git("merge", "--no-edit", "--no-commit", "next"));
  assert.throws(() => gitSource(config), { code: "CONFLICT" });
  git("merge", "--abort");
  const target = git("rev-parse", "HEAD:second.txt");
  git("update-index", "--add", "--cacheinfo", "120000," + target + "," + path);
  const link = commit(false);
  assert.throws(() => buildGitReference(config, link), { code: "NOT_FOUND" });
  git("rm", "-q", "--cached", path);
  for (const content of ["", "SQLite format 3\0binary", Buffer.from([255])]) {
    writeFileSync(join(root, path), content);
    const damaged = commit();
    assert.throws(() => buildGitReference(config, damaged), { code: "INVALID" });
  }
  save("Use staging.");
  mkdirSync(join(root, ".cleo"));
  writeFileSync(join(root, ".gitignore"), "*.db\n*.sqlite3-*\n");
  const previous = process.env.GIT_INDEX_FILE;
  try {
    const index = join(root, ".git", "partial-index");
    process.env.GIT_INDEX_FILE = index;
    env.GIT_INDEX_FILE = index;
    git("update-index", "--add", "--cacheinfo", "100644," + target + ",hidden.sqlite");
    assert.throws(() => checkGitIndex(root), { code: "DENIED" });
    delete process.env.GIT_INDEX_FILE;
    delete env.GIT_INDEX_FILE;
    checkGitIndex(root);
  } finally {
    if (previous === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = previous;
  }
  for (const p of [".cleo/cleo.db", "data.sqlite3-wal", "data.sqlite-shm", "store.DB-journal"]) {
    writeFileSync(join(root, p), "fake store");
    git("add", "-f", p);
    assert.throws(() => checkGitIndex(root), { code: "DENIED" });
    git("rm", "--cached", "-q", p);
  }
  const unsafe = commit();
  assert.throws(() => buildGitReference(config, unsafe), { code: "DENIED" });
});

test("public Git docs bind the portable project, space, approved bytes and current revision", () => {
  const { root, commit } = checkout(), key = "publish", path = "guide.md", text = "📝 Staging first.\r\n";
  const save = (value: string) => { writeFileSync(join(root, path), value); return commit(); };
  const first = save(text), space = "project:orchard", projectId = "orchard-id";
  const doc = { key, path, title: "Publish procedure", rev: 3, documentId: "doc-17", sha256: hash("sha256", text) };
  const config: GitDocs = { root, space, projectId, audience: "public", files: [doc] };
  const actor = { ...worker("orchard"), projectId, audience: "public", spaces: [space] };
  const file = buildGitDocs(config, first);
  const view = openGitDocs(config, actor, file.content, file.digest);
  let pin: string | null = file.digest;
  const pinned = openGitDocs(config, actor, file.content, file.digest, () => pin);
  assert.equal(pinned.search("staging")[0]?.key, key);
  pin = hash("sha256", "rotated");
  assert.throws(() => pinned.get(key), { code: "STALE_BASE" });
  pin = null;
  assert.throws(() => pinned.read("project:orchard/publish@3"), { code: "STALE_BASE" });
  writeFileSync(join(root, path), "private draft");
  assert.equal(view.get(key)?.text, text);
  writeFileSync(join(root, path), text);
  const [hit] = view.search("staging");
  assert.ok(hit && hit.key === key && hit.projectId === projectId && hit.space === space);
  assert.equal(hit.citation, "project:orchard/publish@3");
  assert.deepEqual(hit.citations, [hit.citation]);
  assert.equal(hit.snippet, text);
  assert.equal("text" in hit, false);
  assert.deepEqual(hit.provenance, { documentId: doc.documentId, path, commit: first, digest: doc.sha256, algorithm: "sha256" });
  assert.equal(view.get(key)?.text, text);
  assert.equal(view.get("main/publish"), null);
  assert.equal(view.read(hit.citation)?.status, "current");
  const prior = view.read("project:orchard/publish@1");
  assert.equal(prior?.status, "changed");
  assert.equal(prior?.requestedCitation, "project:orchard/publish@1");
  assert.equal(prior?.citation, hit.citation);
  assert.equal(prior?.text, text);
  for (const bad of ["publish@3", "main/publish@3", "project:quarry/publish@3", "project:orchard/missing@1",
    "project:orchard/publish@0", "project:orchard/publish@03", "project:orchard/publish@4"])
    assert.equal(view.read(bad), null);
  for (const override of [{ projectId: "other" }, { roles: ["owner"] }, { audience: "internal" }, { spaces: ["main"] },
    { spaces: ["project:quarry"] }, { spaces: ["project:*"] }, { spaces: [space, "main"] }])
    assert.throws(() => openGitDocs(config, { ...actor, ...override }, file.content, file.digest), { code: "DENIED" });
  for (const override of [{ audience: "restricted" }, { space: "main" }, { projectId: "other" }, { rev: 0 }, { redirect: "hidden" }])
    assert.throws(() => buildGitDocs({ ...config, files: [{ ...doc, ...override }] }, first), { code: "INVALID" });
  assert.throws(() => buildGitDocs({ ...config, space: "main" }, first), { code: "INVALID" });
  assert.throws(() => buildGitDocs({ ...config, audience: "restricted" } as never, first), { code: "INVALID" });
  assert.throws(() => buildGitDocs({ ...config, files: [{ ...doc, sha256: hash("sha256", text.trim()) }] }, first), { code: "BAD_DIGEST" });
  assert.throws(() => openGitDocs(config, actor, file.content + " ", file.digest), { code: "BAD_DIGEST" });
  const forged = file.content.replace("Staging first", "Skip staging");
  assert.throws(() => openGitDocs(config, actor, forged, hash("sha256", forged)), { code: "STALE_BASE" });
  const other = { ...config, projectId: "other" };
  assert.notEqual(buildGitDocs(other, first).source, file.source);
  assert.throws(() => openGitDocs(other, { ...actor, projectId: "other" }, file.content, file.digest), { code: "STALE_BASE" });
  for (const override of [{ rev: 4 }, { documentId: "other" }, { title: "Hidden" }])
    assert.throws(() => openGitDocs({ ...config, files: [{ ...doc, ...override }] }, actor, file.content, file.digest), { code: "STALE_BASE" });
  renameSync(join(root, ".git"), join(root, "offline"));
  try {
    assert.throws(() => view.get("missing"), { code: "STALE_BASE" });
    assert.throws(() => view.search("staging"), { code: "STALE_BASE" });
  } finally { renameSync(join(root, "offline"), join(root, ".git")); }
  writeFileSync(join(root, "another.md"), "Unrelated change");
  const newer = buildGitDocs(config, commit());
  assert.notEqual(newer.digest, file.digest);
  assert.throws(() => openGitDocs(config, actor, file.content, newer.digest), { code: "BAD_DIGEST" });
  assert.throws(() => openGitDocs(config, actor, file.content, file.digest), { code: "STALE_BASE" });
  assert.throws(() => view.get(hit.key), { code: "STALE_BASE" });
  const fresh = openGitDocs(config, actor, newer.content, newer.digest);
  assert.equal(fresh.search("staging")[0]?.key, key);
  const change = save("Replacement");
  assert.throws(() => fresh.get(key), { code: "STALE_BASE" });
  assert.throws(() => fresh.search("staging"), { code: "STALE_BASE" });
  assert.throws(() => fresh.read(hit.citation), { code: "STALE_BASE" });
  assert.throws(() => buildGitDocs(config, change), { code: "BAD_DIGEST" });
});

test("a live WAL makes immutable delivery unsafe, a bare copy can be older, a verified restore is current", async () => {
  const root = tmp(), path = join(root, "source.db"), partial = join(root, "missing-wal.db");
  const db = sqlite(path), kb = await Akb.open(db);
  try {
    await kb.submit(owner, { reason: "seed", ops: [{ op: "create", key: "release.stage", kind: "fact", title: "Stage", data: { value: "old" } }] });
    assert.equal(await db.scrub?.(), true);
    await kb.submit(owner, { reason: "change", ops: [{ op: "update", key: "release.stage", base: 1, set: { data: { value: "current" } } }] });
    const head = await kb.checkpoint();
    assert.ok(head && existsSync(path + "-wal"));
    assert.throws(() => sqlite(path, { shipped: true }), { code: "BUSY" });
    // Deliberately reproduce the broken backup on this synthetic file only.
    copyFileSync(path, partial);
    const old = await Akb.open(sqlite(partial, { readOnly: true }));
    try { assert.equal(await old.compare(head), "older"); } finally { await old.close(); }
    const restored = await Akb.restore(sqlite(":memory:"), await kb.dump());
    try {
      assert.equal(await restored.compare(head), "held");
      assert.deepEqual(await restored.verifyIntegrity(), []);
      assert.equal((await restored.get(owner, "release.stage"))?.data.value, "current");
    } finally { await restored.close(); }
    assert.deepEqual(await kb.checkpoint(), head);
  } finally { await kb.close(); }
});

for (const [name, driver] of Object.entries(DRIVERS)) test(name + " shared procedure, same decision id across projects, historical sources and isolation", async () => {
  const kb = await Akb.open(await driver()), a = worker("orchard"), b = worker("quarry");
  try {
    const key = "game.mode", space = "project:orchard";
    const decision = (space: string, value: string) => ({ op: "create" as const, key, space, kind: "decision" as const,
      title: "Default mode", data: { decision: value, rationale: "Playtest", decided_by: "Owner" } });
    await kb.submit(owner, { reason: "process", ops: [{ op: "create", kind: "procedure", key: "studio.publish",
      title: "Publish procedure", data: { steps: ["Verify on staging"] } }] });
    await kb.submit(owner, { reason: "first", ops: [decision(space, "Old meadow")], evidence: [{ type: "document", ref: "orchard@first" }] });
    await kb.submit(owner, { reason: "other", ops: [decision("project:quarry", "Secretmine")], evidence: [{ type: "document", ref: "quarry@next" }] });
    const edit = (value: string) => kb.submit(owner, { reason: "playtest", ops: [{ op: "update", space, key, base: 1,
      set: { data: { decision: value } } }], evidence: [{ type: "document", ref: "orchard@next" }] });
    const changes = await Promise.allSettled([edit("Daylight"), edit("Moonrise")]);
    assert.equal(changes.filter(change => change.status === "fulfilled").length, 1);
    const current = await kb.get(a, key);
    assert.equal(current?.rev, 2);
    assert.ok(["Daylight", "Moonrise"].includes(String(current?.data.decision)));
    assert.equal((await kb.get(b, key))?.data.decision, "Secretmine");
    assert.deepEqual(await kb.search(a, "secretmine"), []);
    assert.equal((await kb.search(a, "publish procedure"))[0]?.key, "studio.publish");
    const history = await kb.history(a, key, { space });
    assert.equal(history.length, 2);
    assert.equal(history.find(e => e.rev === 1)?.data.decision, "Old meadow");
    assert.doesNotMatch(JSON.stringify([history, await kb.trace(a, key), await kb.as(a).ask("Default mode")]), /Secretmine|quarry/);
    assert.match(JSON.stringify(await kb.trace(owner, key, { spaces: [space] })), /orchard@next/);
    assert.deepEqual(await kb.verifyIntegrity(), []);
  } finally { await kb.close(); }
});
