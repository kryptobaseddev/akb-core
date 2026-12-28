import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { engineBundle } from "../scripts/build-read.ts";
import * as main from "../src/index.ts";
import { tmp } from "./drivers.ts";

type Engine = Pick<typeof main, "Akb" | "sqlite" | "defineSchema" | "importRecords">;
type Kinds = main.CoreKinds & { assay: { compound: string; purity: number } };
const owner: main.Actor = { id: "operator", kind: "human", audience: "restricted", roles: ["owner"] };
const assay = {
  identity: ["compound"], required: ["compound", "purity"],
  fields: { compound: { type: "string" }, purity: { type: "number", minimum: 0, maximum: 100 } },
};
const lab: Omit<main.SchemaFile, "akb"> = { name: "lab", version: "1.0.0", extends: "akb-core", kinds: { assay } };
const records: main.MigrationRecord<Kinds>[] = [
  { id: "legacy/1", date: "2024-01-01", sources: [{ type: "document", ref: "Lab book" }],
    entry: { key: "assay.cobalt", kind: "assay", title: "Cobalt salt", data: { compound: "Cobalt salt", purity: 99.1 } } },
  { id: "legacy/2", date: "2024-01-01", sources: [{ type: "document", ref: "Handbook" }],
    entry: { key: "returns.period", kind: "fact", title: "Return period", data: { value: 10, unit: "days" } } },
  { id: "legacy/3", date: "2025-01-01", sources: [{ type: "document", ref: "Revised terms" }], replaces: ["legacy/2"],
    entry: { key: "refunds.window", kind: "fact", title: "Refund window", data: { value: 14, unit: "days" } } },
];

const open = ({ Akb, sqlite, defineSchema }: Engine, path: string) => Akb.open<Kinds>(sqlite(path), { schema: defineSchema(lab) });
async function fill(engine: Engine, path: string) {
  const kb = await open(engine, path);
  try {
    const { digest } = await engine.importRecords(kb, owner, "first", records);
    const { results } = await engine.importRecords(kb, owner, "first", records, { apply: digest });
    assert.deepEqual(results?.map(r => r.status), ["published", "published", "published"]);
  } finally { await kb.close(); }
}
async function seen(engine: Engine, path: string) {
  const kb = await open(engine, path);
  try {
    return {
      problems: await kb.verifyIntegrity(), dump: await kb.dump(), list: await kb.list(owner), hits: await kb.search(owner, "refund window"),
      assay: await kb.get(owner, "assay.cobalt", { kind: "assay" }), window: await kb.get(owner, "refunds.window", { kind: "fact" }),
      past: await kb.get(owner, "returns.period", { at: "2024-06-01" }), history: await kb.history(owner, "refunds.window"),
      trace: await kb.trace(owner, "refunds.window"), cited: await kb.as(owner).read(["refunds.window@1", "assay.cobalt@1"]),
    };
  } finally { await kb.close(); }
}
/** The error that stops this copy from opening a store. */
async function failure({ Akb, sqlite }: Engine, path: string, schema: main.SchemaFile) {
  let driver: main.Driver | undefined;
  try { driver = sqlite(path); await Akb.open(driver, { schema }); }
  catch (e) { return e; }
  finally { await driver?.close(); }
  assert.fail("the store opened");
}

const dir = tmp(), at = (name: string) => join(dir, name);
writeFileSync(at("engine-file.mjs"), engineBundle);
const file: typeof import("../src/engine-file.ts") = await import(pathToFileURL(at("engine-file.mjs")).href);

test("the engine file needs only Node, by import and by a synchronous require", async () => {
  // The build also refuses whatever esbuild left outside that is not part of Node.
  const imports = [...engineBundle.matchAll(/\bimport(?:[{*][^"';`]*|\s[\w$]+[^"';`]*)from"([^"]+)"/g)].map(m => m[1]!);
  assert.ok(imports.length && imports.every(isBuiltin), imports.join());
  const packages = [...engineBundle.matchAll(/^\/\/ .*node_modules\/(\S+)$/gm)].map(m => m[1]!);
  assert.ok(packages.includes("ajv") && packages.includes("zod"), packages.join());
  for (const name of ["better-sqlite3", "pg", "@electric-sql/pglite", "@modelcontextprotocol/server"]) assert.ok(!packages.includes(name), name);
  assert.match(engineBundle, /MIT License/);

  const use = `(async () => {
  const [path, actor, schema, records] = JSON.parse(process.argv[2]);
  const kb = await lib.Akb.open(lib.sqlite(path), { schema: lib.defineSchema(schema) });
  const { digest } = await lib.importRecords(kb, actor, "first", records);
  await lib.importRecords(kb, actor, "first", records, { apply: digest });
  console.log(JSON.stringify([Object.keys(lib).sort(), await kb.dump()]));
  await kb.close();
})();
`;
  writeFileSync(at("esm.mjs"), 'import * as lib from "./engine-file.mjs";\n' + use);
  // A synchronous require refuses a module with top-level await.
  writeFileSync(at("sync.cjs"), 'const lib = require("./engine-file.mjs");\n' + use);
  for (const name of ["esm.mjs", "sync.cjs"]) {
    const path = at(name + ".db");
    const [names, dump] = JSON.parse(execFileSync(process.execPath, [at(name), JSON.stringify([path, owner, lab, records])], { cwd: dir, encoding: "utf8", timeout: 30000 }));
    assert.deepEqual(names, ["Akb", "AkbError", "defineSchema", "importRecords", "sqlite"]);
    const read = await seen(main, path);
    assert.deepEqual(read.problems, []);
    assert.deepEqual(read.dump, dump);
  }
});

test("a store written by either copy reads the same in the other", async () => {
  for (const [name, writer, other] of [["file.db", file, main], ["main.db", main, file]] as const) {
    const path = at(name);
    await fill(writer, path);
    const kb = await open(other, path);
    try {
      await kb.submit(owner, { reason: "longer", ops: [{ op: "update", key: "refunds.window", base: 1, set: { data: { value: 21 } } }] });
      // The compiled checks of a kind work in both.
      await assert.rejects(kb.submit(owner, { reason: "typing error", ops: [{ op: "update", key: "assay.cobalt", base: 1, set: { data: { purity: 140 } } }] }), { code: "INVALID" });
    } finally { await kb.close(); }
    const read = await seen(writer, path);
    assert.deepEqual(read.problems, []);
    assert.equal(read.window?.citation, "refunds.window@2");
    assert.equal(read.window?.data.value, 21);
    assert.equal(read.assay?.data.purity, 99.1);
    assert.deepEqual(await seen(other, path), read);
  }
});

test("fields a host generates with this package's Zod version give the same schema digest as defineKind", () => {
  const shapes = {
    "all required": z.strictObject({ compound: z.string(), purity: z.number().min(0).max(100) }),
    "some optional": z.strictObject({ compound: z.string(), purity: z.number().optional() }),
    "all optional": z.strictObject({ compound: z.string().optional(), purity: z.number().optional() }),
    defaults: z.strictObject({ compound: z.string(), purity: z.number().default(99) }),
    union: z.strictObject({ compound: z.union([z.string(), z.number()]) }),
    relation: z.strictObject({ compound: z.string(), needs: z.unknown().optional().meta({ "x-akb-relation": "requires" }) }),
  };
  const schemaOf = (kind: NonNullable<main.SchemaFile["kinds"]>[string]) => new main.Schema(main.defineSchema({ ...lab, kinds: { assay: kind } }));
  for (const [name, shape] of Object.entries(shapes)) {
    const { properties: fields, required = [] } = JSON.parse(JSON.stringify(z.toJSONSchema(shape, { io: "input" })));
    const own = schemaOf({ fields, required });
    assert.equal(own.digest, schemaOf(main.defineKind(shape)).digest, name);
    assert.deepEqual(own.kind("assay").relations, name === "relation" ? { needs: "requires" } : {}, name);
  }
});

test("both copies refuse another schema and find a forged row, each with its own AkbError", async () => {
  const path = at("damaged.db"), other = main.defineSchema({ ...lab, version: "1.1.0" });
  await fill(file, path);
  const ours = await failure(main, path, other), theirs = await failure(file, path, other);
  assert.ok(ours instanceof main.AkbError && !(ours instanceof file.AkbError));
  assert.ok(theirs instanceof file.AkbError && !(theirs instanceof main.AkbError));
  assert.equal(ours.code, "SCHEMA_DRIFT");
  assert.deepEqual([theirs.code, theirs.name, theirs.message], [ours.code, ours.name, ours.message]);

  const change = async (...sql: string[]) => {
    const driver = main.sqlite(path);
    try { await driver.write(async db => { for (const q of sql) await db.all(q); }); } finally { await driver.close(); }
  };
  const driver = main.sqlite(path), guards = await driver.read(db => db.all("SELECT name FROM sqlite_master WHERE type='trigger'"));
  await driver.close();
  await change(...guards.map(g => `DROP TRIGGER ${g.name}`), "UPDATE akb_revision SET title='Forged'");
  const { problems } = await seen(main, path);
  assert.ok(problems.length);
  assert.deepEqual((await seen(file, path)).problems, problems);
});

test("the library never imports the bundled entry", () => {
  const src = new URL("../src/", import.meta.url);
  for (const name of readdirSync(src)) assert.doesNotMatch(readFileSync(new URL(name, src), "utf8"), /["']\.\/engine-file\.[jt]s["']/, name);
});
