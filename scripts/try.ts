// Installs the packed file into an empty project and times it from nothing to a checked answer. Usage: npm pack && npm run try
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"; import { createRequire } from "node:module"; import { tmpdir } from "node:os"; import { dirname, join, resolve } from "node:path";
const pack = resolve("cleocode-akb-core-" + JSON.parse(readFileSync("package.json", "utf8")).version + ".tgz");
if (!existsSync(pack)) throw new Error("run npm pack first");
const dir = mkdtempSync(join(tmpdir(), "akb-try-")), alone = mkdtempSync(join(tmpdir(), "akb-alone-")), host = mkdtempSync(join(tmpdir(), "akb-host-"));
const run = (cmd: string, args: string[], cwd = dir) => execFileSync(cmd, args, { cwd, encoding: "utf8", shell: process.platform === "win32" });
const app = `import { openAkb, type Actor } from "@cleocode/akb-core";
const kb = await openAkb();
const me: Actor = { id: "support", kind: "agent", audience: "internal" };
await kb.as(me).learn({ key: "returns.window", value: 30, unit: "days", source: "returns memo" });
const { text, citations } = await kb.as(me).context("can I return this?");
if (!text.includes("30") || !(await kb.as(me).check(citations, "message-1")).ok) throw new Error(text);
await kb.close();
`;
const reference = `import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { AkbError, buildReference, writeReference } from "@cleocode/akb-core";
import * as builder from "@cleocode/akb-core/build-reference";
import { buildGitDocs, buildGitReference, checkGitIndex, gitSource, openGitDocs } from "@cleocode/akb-core/git";
for (const fn of [buildGitReference, checkGitIndex, gitSource]) assert.equal(typeof fn, "function");
const text = "Verify staging.\\r\\n";
let source = hash("sha256", text);
const file = buildReference([{ id: "publish", text }], source);
assert.deepEqual(builder.buildReference([{ id: "publish", text }], source), file);
// The bundled builder has its own AkbError. The main package must keep one.
assert.throws(() => buildReference([], source), AkbError);
assert.throws(() => builder.buildReference([], source), { name: "AkbError", code: "INVALID" });
const bytes = readFileSync(await builder.writeReference(".", file));
assert.deepEqual(readFileSync(await writeReference(".", file)), bytes);
const require = createRequire(import.meta.url);
const readerPath = require.resolve("@cleocode/akb-core/reference");
const sync = require(readerPath).openReference(bytes, file.digest, () => source);
assert.equal(sync.get("publish").text, text);
const readerModule = await import("@cleocode/akb-core/reference"), { openReference } = readerModule;
assert.deepEqual(Object.keys(readerModule), ["openReference"]);
const reader = openReference(bytes, file.digest, () => source);
assert.deepEqual(sync.get("publish"), reader.get("publish"));
assert.deepEqual(reader.ids, ["publish"]);
assert.equal(reader.get("publish").text, text);
source = hash("sha256", "new revision");
assert.throws(() => sync.get("publish"), { code: "STALE_BASE" });
assert.throws(() => reader.get("publish"), { code: "STALE_BASE" });
const root = resolve("checkout"), path = "guide.md", projectId = "fixture", space = "project:orchard";
mkdirSync(root);
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.toUpperCase().startsWith("GIT_")) delete env[key];
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 10000,
  env: { ...env, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: resolve(root, "no-config") } }).trim();
git("init", "--quiet");
git("config", "core.autocrlf", "false");
writeFileSync(resolve(root, path), text);
git("add", path);
git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "review");
const config = { root, projectId, space, audience: "public",
  files: [{ key: "publish", documentId: "guide", path, rev: 1, sha256: hash("sha256", text) }] };
const actor = { id: "reader", projectId, kind: "human", audience: "public", spaces: [space] };
const docs = buildGitDocs(config, git("rev-parse", "HEAD"));
let pin = docs.digest;
const view = openGitDocs(config, actor, docs.content, docs.digest, () => pin);
assert.equal(view.get("publish").text, text);
assert.equal(view.read(space + "/publish@1").status, "current");
assert.equal(view.get("missing"), null);
assert.equal(view.read(space + "/missing@1"), null);
pin = hash("sha256", "changed pin");
assert.throws(() => view.get("missing"), { code: "STALE_BASE" });
assert.throws(() => view.read(space + "/publish@1"), { code: "STALE_BASE" });
`;
const engine = (from: string) => `import { Akb, defineSchema, importRecords, sqlite } from "${from}";
const [path, write] = process.argv.slice(2);
const fields = { compound: { type: "string" }, purity: { type: "number", minimum: 0, maximum: 100 } };
const schema = defineSchema({ name: "lab", version: "1.0.0", extends: "akb-core", kinds: { assay: { identity: ["compound"], required: ["compound"], fields } } });
const owner = { id: "operator", kind: "human", audience: "restricted", roles: ["owner"] };
const kb = await Akb.open(sqlite(path), { schema });
if (write) {
  const records = [{ id: "legacy/1", date: "2024-01-01", sources: [{ type: "document", ref: "Lab book" }],
    entry: { key: "assay.cobalt", kind: "assay", title: "Cobalt salt", data: { compound: "Cobalt salt", purity: 99.1 } } }];
  const { digest } = await importRecords(kb, owner, "first", records);
  await importRecords(kb, owner, "first", records, { apply: digest });
}
const entry = await kb.get(owner, "assay.cobalt"), problems = await kb.verifyIntegrity();
if (entry?.citation !== "assay.cobalt@1" || problems.length) throw new Error(JSON.stringify({ entry, problems }));
console.log(JSON.stringify([entry, await kb.dump()]));
await kb.close();
`;
/** The Zod of a host whose own version does not fit the package's. */
const OLDER_ZOD = "4.3.6";
const typed = `import { z } from "zod";
import { Akb, defineSchema, importRecords, sqlite, type Actor, type CoreKinds, type MigrationRecord } from "./engine-file.mjs";
const Assay = z.strictObject({ compound: z.string(), purity: z.number() });
type Kinds = CoreKinds & { assay: z.infer<typeof Assay> };
const { properties: fields, required = [] } = JSON.parse(JSON.stringify(z.toJSONSchema(Assay, { io: "input" })));
const schema = defineSchema({ name: "lab", version: "1.0.0", extends: "akb-core", kinds: { assay: { identity: ["compound"], fields, required } } });
const owner: Actor = { id: "operator", kind: "human", audience: "restricted", roles: ["owner"] };
const records: MigrationRecord<Kinds>[] = [{ id: "legacy/1", date: "2024-01-01", sources: [{ type: "document", ref: "Lab book" }],
  entry: { key: "assay.cobalt", kind: "assay", title: "Cobalt salt", data: { compound: "Cobalt salt", purity: 99.1 } } }];
const kb = await Akb.open<Kinds>(sqlite("typed.db"), { schema });
const { digest } = await importRecords(kb, owner, "first", records);
await importRecords(kb, owner, "first", records, { apply: digest });
const found = (await kb.get(owner, "assay.cobalt", { kind: "assay" }))?.data.purity;
if (found !== 99.1) throw new Error("the vendored engine lost an entry");
await kb.close();
// An expected error that does not come is one itself, so the declarations cannot quietly become any.
// @ts-expect-error purity is a number
export const wrong: string | undefined = found;
// @ts-expect-error a version is text
export const odd = () => defineSchema({ name: "lab", version: 1 });
// @ts-expect-error a record needs its sources
export const bare = () => importRecords(kb, owner, "second", [{ id: "legacy/2", date: "2024-01-01", entry: records[0]!.entry }]);
`;
try {
  writeFileSync(join(dir, "package.json"), '{"type":"module"}'); writeFileSync(join(dir, "app.ts"), app);
  let t = performance.now(); run("npm", ["install", "--no-audit", "--no-fund", pack]);
  const install = performance.now() - t; t = performance.now(); run(process.execPath, ["--no-warnings", "app.ts"]);
  console.log(`one install (${(install / 1000).toFixed(1)} s), ${app.trim().split("\n").length} lines, no configuration, no service: first checked answer after ${Math.round(performance.now() - t)} ms`);
  writeFileSync(join(dir, "reference.mjs"), reference);
  run(process.execPath, ["--no-warnings", "reference.mjs"]);
  console.log("Installed Git exports, standalone builder, synchronous and ESM reference reads and stale rejection passed.");

  // A host vendors the file: nothing else is installed beside it.
  const file = createRequire(join(dir, "app.ts")).resolve("@cleocode/akb-core/engine-file");
  copyFileSync(file, join(alone, "engine-file.mjs"));
  writeFileSync(join(alone, "engine.mjs"), engine("./engine-file.mjs")); writeFileSync(join(dir, "engine.mjs"), engine("@cleocode/akb-core"));
  for (const [writer, reader] of [[alone, dir], [dir, alone]] as const) {
    const store = join(writer, "engine.db"), use = (cwd: string, ...more: string[]) => run(process.execPath, ["--no-warnings", "engine.mjs", store, ...more], cwd);
    if (use(writer, "write") !== use(reader)) throw new Error("the engine file and the main package read one store differently");
  }
  const mib = (bytes: number) => (bytes / 2 ** 20).toFixed(2) + " MiB";
  const installed = readdirSync(join(dir, "node_modules"), { recursive: true, withFileTypes: true }).filter(f => f.isFile()).reduce((sum, f) => sum + statSync(join(f.parentPath, f.name)).size, 0);
  console.log(`Vendored engine file shares its stores with the main package. One file of ${mib(statSync(file).size)}, against ${mib(installed)} installed.`);

  // A host with an older Zod of its own, first with only the file. The compiler is this repository's, but it finds modules from the host's folder.
  const tsc = () => {
    try { return run(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "-p", "."], host); }
    catch (e) { if (e instanceof Error && "stdout" in e && e.stdout) return String(e.stdout); throw e; }
  };
  const zodFor = (from: string): string => JSON.parse(readFileSync(join(dirname(createRequire(from).resolve("zod")), "package.json"), "utf8")).version;
  t = performance.now();
  writeFileSync(join(host, "package.json"), JSON.stringify({ type: "module", dependencies: { zod: OLDER_ZOD } }));
  writeFileSync(join(host, "tsconfig.json"), JSON.stringify({ compilerOptions: { module: "nodenext", target: "es2024", strict: true, skipLibCheck: false, noEmit: true, types: [] }, files: ["app.ts"] }));
  copyFileSync(file, join(host, "engine-file.mjs")); writeFileSync(join(host, "app.ts"), typed);
  run("npm", ["install", "--no-audit", "--no-fund", "--prefer-offline"], host);
  run(process.execPath, ["--no-warnings", "app.ts"], host);
  const untyped = tsc();
  if (!untyped.includes("TS7016")) throw new Error("expected the vendored file alone to have no types:\n" + untyped);
  // Then with the package for its types only.
  run("npm", ["install", "--save-dev", "--no-audit", "--no-fund", "--prefer-offline", pack], host);
  writeFileSync(join(host, "engine-file.d.mts"), 'export * from "@cleocode/akb-core/engine-file";\n');
  const entry = join(host, "app.ts"), own = zodFor(entry), theirs = zodFor(createRequire(entry).resolve("@cleocode/akb-core/engine-file"));
  if (own !== OLDER_ZOD || theirs === own) throw new Error(`the host has zod ${own} and the package ${theirs}`);
  const problems = tsc();
  if (problems) throw new Error("the declarations do not compile in a host with its own Zod:\n" + problems);
  console.log(`A host with zod ${own} runs the vendored file, which alone has no types (TS7016), and compiles against the package's declarations with zod ${theirs} beside it, skipLibCheck off (${((performance.now() - t) / 1000).toFixed(1)} s).`);
} finally { for (const d of [dir, alone, host]) rmSync(d, { recursive: true, force: true }); }
