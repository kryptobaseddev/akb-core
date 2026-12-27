import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildReference, writeReference } from "../src/index.ts";
import { referenceMcpServer } from "../src/mcp.ts";
import { openReference } from "../src/reference.ts";
import { sha256 } from "../src/util.ts";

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
}
