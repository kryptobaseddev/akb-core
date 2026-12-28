import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { isBuiltin, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildReference, writeReference } from "../src/index.ts";
import { MOST } from "../src/limits.ts";
import { referenceMcpServer } from "../src/mcp.ts";
import { openReference } from "../src/reference.ts";
import { AkbError, sha256 } from "../src/util.ts";

const rows = [
  { id: "ui.layers", text: "  Sort panels by depth.\r\n🗂️\n", title: "Layering" },
  { id: "release-steps", text: "Check staging before publishing." },
];
const source = sha256("studio/main"), file = buildReference(rows, source);

if (process.argv[2] === "--publish") {
  fs.rename = async () => {
    process.send?.("flushed");
    await once(process, "message");
  };
  syncBuiltinESMExports();
  await writeReference(process.argv[3]!, buildReference(rows.slice(1), sha256("later")));
} else {
  test("reference bytes, citations and ordering are deterministic, including non-ASCII and CRLF", () => {
    assert.deepEqual(buildReference([...rows].reverse(), source), file);
    assert.equal(file.digest, sha256(file.content));
    const reader = openReference(Buffer.from(file.content), file.digest, () => source);
    assert.ok(Object.isFrozen(reader.ids));
    assert.deepEqual(reader.ids, ["release-steps", "ui.layers"]);
    for (const row of rows) {
      const expected = hash("sha256", JSON.stringify(row), "hex");
      assert.equal(reader.get(row.id).citation, row.id + "@" + expected);
    }
    const first = reader.get("ui.layers");
    assert.equal(first.text, rows[0]!.text);
    assert.ok(Object.isFrozen(first));
    assert.equal(reader.search("layering")[0]?.citation, first.citation);
    assert.equal(reader.search("staging", 1)[0]?.id, "release-steps");
    assert.throws(() => reader.get("constructor"), { code: "NOT_FOUND" });
    const changed = buildReference([{ ...rows[0]!, text: "Another rule" }], sha256("after"));
    assert.notEqual(openReference(changed.content, changed.digest, () => sha256("after")).get("ui.layers").citation, first.citation);
  });

  test("a host can reject missing or extra sections even when every requested lookup works", () => {
    const expected = rows.map(row => row.id).sort();
    const verify = (input: typeof rows) => {
      const built = buildReference(input, source);
      const reader = openReference(built.content, built.digest, () => source);
      assert.deepEqual(reader.ids, expected);
    };
    verify(rows);
    assert.throws(() => verify(rows.slice(1)), assert.AssertionError);
    assert.throws(() => verify([...rows, { id: "extra", text: "Unexpected" }]), assert.AssertionError);
  });

  test("both boundaries refuse empty, malformed and duplicate sections, stale or damaged files", () => {
    for (const bad of [[], [null], [{ text: "missing id" }], [{ id: "../bad", text: "x" }], [{ id: "a", text: " " }],
      [{ id: "a", text: "\ud800" }], [{ id: "a", text: 3 }], [{ id: "a", text: "x", title: false }]]) {
      assert.throws(() => buildReference(bad as never, source), { code: "INVALID" });
      const raw = JSON.stringify({ format: 1, source, sections: bad });
      assert.throws(() => openReference(raw, sha256(raw), () => source), { code: "INVALID" });
    }
    const duplicate = [...rows, { id: "ui.layers", text: "conflicting text" }];
    const raw = JSON.stringify({ format: 1, source, sections: duplicate });
    assert.throws(() => buildReference(duplicate, source), { code: "DUPLICATE" });
    assert.throws(() => openReference(raw, sha256(raw), () => source), { code: "DUPLICATE" });
    for (const bad of ["bad", "", "a".repeat(63)]) assert.throws(() => buildReference(rows, bad), { code: "BAD_DIGEST" });
    for (const raw of ["{", "null", '{"format":2}', '{"format":1}']) assert.throws(() => openReference(raw, sha256(raw), () => source));
    assert.throws(() => openReference(file.content + " ", file.digest, () => source), { code: "BAD_DIGEST" });
    assert.throws(() => openReference(Buffer.from([255]), file.digest, () => source), { code: "INVALID" });
    assert.throws(() => openReference(file.content, file.digest, () => null), { code: "STALE_BASE" });
    let current: string | null = source;
    const reader = openReference(file.content, file.digest, () => current);
    assert.ok(reader.search("staging").length);
    for (current of [sha256("older"), sha256("replacement"), null]) {
      assert.throws(() => reader.ids, { code: "STALE_BASE" });
      assert.throws(() => reader.get("release-steps"), { code: "STALE_BASE" });
      assert.throws(() => reader.search("staging"), { code: "STALE_BASE" });
    }
    assert.throws(() => openReference(file.content, file.digest, () => { throw Error("private source error"); }), { code: "STALE_BASE" });
  });

  test("a killed publisher cannot damage a verified release or install the staged copy", async t => {
    const dir = await fs.mkdtemp(join(tmpdir(), "akb-ref-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const path = await writeReference(dir, file);
    await assert.rejects(writeReference(dir, { ...file, content: "bad" }), { code: "BAD_DIGEST" });
    const child = fork(import.meta.filename, ["--publish", dir], { execArgv: ["--no-warnings"], timeout: 30000 });
    const exit = once(child, "exit");
    assert.equal(await Promise.race([once(child, "message").then(([m]) => m), exit.then(() => "early exit")]), "flushed");
    child.kill("SIGKILL");
    await exit;
    assert.equal((await fs.readdir(dir)).filter(n => n.endsWith(".json")).length, 1);
    assert.equal(openReference(await fs.readFile(path), file.digest, () => source).get("ui.layers").text, rows[0]!.text);
    assert.equal(await writeReference(dir, buildReference([...rows].reverse(), source)), path);
  });

  test("the standalone reader and MCP have no writer or caller override", async t => {
    const dir = await fs.mkdtemp(join(tmpdir(), "akb-bundle-")), module = join(dir, "reference.mjs");
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const { referenceBundle } = await import("../scripts/build-read.ts");
    await fs.writeFile(module, referenceBundle);
    const library: typeof import("../src/reference.ts") = await import(pathToFileURL(module).href);
    assert.deepEqual(Object.keys(library), ["openReference"]);
    let current: string | null = source;
    const reader = library.openReference(file.content, file.digest, () => current);
    assert.deepEqual(Object.keys(reader).sort(), ["get", "ids", "search"]);
    assert.deepEqual(reader.ids, ["release-steps", "ui.layers"]);
    const before = await fs.readdir(dir);
    const server = referenceMcpServer(reader), client = new Client({ name: "worker", version: "1" });
    const [x, y] = InMemoryTransport.createLinkedPair();
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    try {
      await Promise.all([server.connect(x as never), client.connect(y)]);
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map(t => t.name).sort(), ["akb_get", "akb_search"]);
      assert.ok(tools.every(t => t.annotations?.readOnlyHint));
      assert.match(JSON.stringify(await call("akb_get", { id: "ui.layers" })), /Sort panels/);
      assert.match(JSON.stringify(await call("akb_search", { query: "staging" })), /release-steps@/);
      for (const name of ["akb_write", "akb_submit", "akb_signal", "akb", "akb_remember"]) {
        const result = await call(name, { op: "write" }).catch(() => ({ isError: true }));
        assert.equal(result.isError, true);
      }
      assert.ok((await call("akb_get", { id: "ui.layers", actor: "owner" })).isError);
      current = null;
      assert.match(JSON.stringify(await call("akb_get", { id: "ui.layers" })), /STALE_BASE/);
      assert.deepEqual(await fs.readdir(dir), before);
    } finally { await client.close(); await server.close(); }
  });

  test("the standalone builder needs only Node and matches the main package byte for byte", async t => {
    const dir = await fs.mkdtemp(join(tmpdir(), "akb-builder-")), at = (name: string) => join(dir, name);
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const { builderBundle, referenceBundle } = await import("../scripts/build-read.ts");
    const imports = [...builderBundle.matchAll(/\b(?:from|import)\s*"([^"]+)"/g)].map(m => m[1]!);
    assert.ok(imports.length && imports.every(isBuiltin), imports.join());
    assert.doesNotMatch(builderBundle, /\b(?:import|require)\s*\(/);
    assert.match(builderBundle, /MIT License/);

    await fs.writeFile(at("build-reference.mjs"), builderBundle);
    const [a, b] = rows, c = { id: "cafe.hours", text: "Geöffnet täglich\r\n日本語\r\n", title: "Café" };
    const orders = [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]] as typeof rows[];
    const expected = buildReference(orders[0]!, source);
    const use = "const [orders, source] = JSON.parse(process.argv[2]);\n" +
      "console.log(JSON.stringify([Object.keys(lib).sort(), orders.map(rows => lib.buildReference(rows, source))]));\n";
    await fs.writeFile(at("esm.mjs"), 'import * as lib from "./build-reference.mjs";\n' + use);
    // A synchronous require refuses a module with top-level await.
    await fs.writeFile(at("sync.cjs"), 'const lib = require("./build-reference.mjs");\n' + use);
    for (const name of ["esm.mjs", "sync.cjs"]) {
      const out = execFileSync(process.execPath, [at(name), JSON.stringify([orders, source])], { cwd: dir, encoding: "utf8", timeout: 30000 });
      assert.deepEqual(JSON.parse(out), [["buildReference", "writeReference"], orders.map(() => expected)], name);
    }

    const builder: typeof import("../src/build-reference.ts") = await import(pathToFileURL(at("build-reference.mjs")).href);
    await fs.writeFile(at("reference.mjs"), referenceBundle);
    const { openReference: open }: typeof import("../src/reference.ts") = await import(pathToFileURL(at("reference.mjs")).href);
    await fs.mkdir(at("out"));
    const path = await builder.writeReference(at("out"), builder.buildReference(orders[0]!, source));
    assert.equal(path, await writeReference(at("out"), expected));
    const reader = open(await fs.readFile(path), expected.digest, () => source);
    for (const row of orders[0]!) assert.equal(reader.get(row.id).text, row.text);
    for (const { writeReference: publish } of [builder, { writeReference }])
      await assert.rejects(publish(at("out"), { ...expected, content: "bad" }), { code: "BAD_DIGEST" });

    const many = (n: number, text: string) => Array.from({ length: n }, (_, i) => ({ id: "s" + i, text }));
    const full = Math.ceil((MOST.referenceBytes + 1) / MOST.data);
    const refused: [code: string, rows: unknown, source?: string][] = [
      ["INVALID", []], ["INVALID", null], ["INVALID", [null]], ["INVALID", [{ text: "missing id" }]], ["INVALID", [{ id: "../bad", text: "x" }]],
      ["INVALID", [{ id: "a", text: " " }]], ["INVALID", [{ id: "a", text: "\ud800" }]], ["INVALID", [{ id: "a", text: "x", title: false }]],
      ["DUPLICATE", [...rows, { id: "ui.layers", text: "conflicting text" }]],
      ["INVALID", many(MOST.sections + 1, "x")], ["INVALID", many(1, "x".repeat(MOST.data + 1))],
      ["INVALID", [{ id: "a".repeat(MOST.key + 1), text: "x" }]], ["INVALID", [{ id: "a", text: "x", title: "x".repeat(MOST.title + 1) }]],
      ["INVALID", many(full, "x".repeat(MOST.data))],
      // Small enough as text, too large once JSON has escaped it.
      ["INVALID", many(Math.ceil(full / 2), "x" + "\u0001".repeat(MOST.data - 1))],
      ["BAD_DIGEST", rows, "bad"], ["BAD_DIGEST", rows, ""], ["BAD_DIGEST", rows, source.slice(1)], ["BAD_DIGEST", rows, source.toUpperCase()],
    ];
    for (const [code, bad, from = source] of refused) for (const build of [buildReference, builder.buildReference])
      assert.throws(() => build(bad as never, from), { name: "AkbError", code });
    // The bundle has its own class, so the main package must never load it.
    assert.throws(() => buildReference([], source), AkbError);
    assert.throws(() => builder.buildReference([], source), e => !(e instanceof AkbError));
  });
}
