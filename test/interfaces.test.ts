import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Akb, AkbError, Schema, generateTypes, parseSchema, readBundle, sqlite, type Actor } from "../src/index.ts";
import { UNDO_RUN_NOTE } from "../src/engine.ts";
import { tmp } from "./drivers.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const run = (cwd: string, ...a: string[]) => { const s = execFileSync(process.execPath, ["--no-warnings", CLI, ...a], { cwd, encoding: "utf8", env: { ...process.env, USER: "olivia" } }); return s.startsWith("{") || s.startsWith("[") || s.startsWith("null") ? JSON.parse(s) : s; };

test("the command line covers the whole loop, and an agent works over MCP", async (t) => {
  const d = tmp();
  writeFileSync(join(d, "akb.schema.yaml"), "akb: '1.0'\nname: shop\nversion: 1.0.0\nextends: akb-core\nkinds:\n  product:\n    description: One product\n    identity: [sku]\n    required: [sku]\n    fields:\n      sku: { type: string }\n      care: { type: string }\n");
  assert.ok(run(d, "init").kinds.includes("product"));
  mkdirSync(join(d, "kb/entries/returns"), { recursive: true });
  writeFileSync(join(d, "kb/akb.yaml"), "akb: '1.0'\npackage: { name: shop, version: 1.0.0 }\n");
  writeFileSync(join(d, "kb/entries/returns/window.yaml"), "kind: fact\ntitle: Return window\naudience: public\ndata: { value: 30, unit: days }\n");
  writeFileSync(join(d, "kb/entries/returns/how-long.md"), "---\ntype: qa\ntitle: How long to return\naudience: public\ndata:\n  question: How long do I have to return an item?\n---\n\nYou have {{returns.window}} from delivery.\n");
  assert.equal(run(d, "import", "kb", "--dry-run").plan.create.length, 2);
  run(d, "import", "kb");
  assert.equal(run(d, "get", "returns.how-long").data.answer, "You have 30 days from delivery.");
  assert.match(run(d, "types") as string, /product: \{ sku: string; care\?: string \}/);

  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--no-warnings", CLI, "mcp", "--tools", "full", "--actor", "agent", "--as", "curator", "--audience", "internal"], cwd: d, stderr: "inherit" }));
  t.after(() => client.close());
  const tools = (await client.listTools()).tools.map((x) => x.name);
  assert.equal(tools.length, 13);
  const call = async (name: string, args: object) => { const r = await client.callTool({ name, arguments: args as any }) as any; return { error: r.isError === true, body: JSON.parse(r.content[0].text) }; };
  assert.equal((await call("akb_search", { query: "return an item" })).body[0].key, "returns.how-long");
  const denied = await call("akb_submit", { changes: [{ op: "create", key: "ups.cutoff", kind: "fact", title: "Cutoff", data: { value: "3pm" } }], reason: "x" });
  assert.deepEqual([denied.error, denied.body.code], [true, "EVIDENCE_REQUIRED"]);
  const wait = await call("akb_submit", { changes: [{ op: "update", key: "returns.window", base: 1, set: { data: { value: 45 } } }], reason: "New policy", evidence: [{ type: "document", ref: "memo" }] });
  assert.equal(wait.body.status, "pending");
  assert.equal(run(d, "approve", wait.body.id).status, "published");
  assert.equal((await call("akb_get", { key: "returns.how-long" })).body.data.answer, "You have 45 days from delivery.");
  assert.equal((await call("akb_check", { citations: ["returns.window@1"], reference: "m" })).body.ok, false);
  await client.close();

  run(d, "export", "pub.json", "--name", "site", "--version", "1.0.0");
  assert.equal(JSON.parse(readFileSync(join(d, "pub.json"), "utf8")).entries.length, 2);
  // The public copy is a separate file that never held anything else.
  run(d, "init", "--db", "public.db"); run(d, "import", "pub.json", "--db", "public.db");
  assert.equal(run(d, "search", "return item", "--db", "public.db").length > 0, true);
  assert.equal(run(d, "verify").intact, true);
});

test("undo-run says what it cannot tell, in its help and in every answer", () => {
  const d = tmp(); run(d, "init");
  assert.ok((run(d, "--help") as string).replace(/\s+/g, " ").includes(UNDO_RUN_NOTE));
  // Each place in the document that names it says the same.
  const told = readFileSync(new URL("../docs/SPEC.md", import.meta.url), "utf8").split("\n").filter((l) => /\bundoRun\b/.test(l));
  assert.ok(told.length); for (const l of told) assert.ok(l.includes(UNDO_RUN_NOTE), l);
  assert.equal(run(d, "undo-run", "no-such-run", "--reason", "x", "--as", "olivia").note, UNDO_RUN_NOTE);
});

test("init sets a project up without disturbing what is there", () => {
  const d = tmp();
  writeFileSync(join(d, ".mcp.json"), '{"mcpServers":{"other":{"command":"x"}},"keep":1}');
  writeFileSync(join(d, "AGENTS.md"), "# Mine\n");
  assert.deepEqual(run(d, "init", "--mcp", "--agents").wrote, [".mcp.json", "AGENTS.md"]);
  const mcp = JSON.parse(readFileSync(join(d, ".mcp.json"), "utf8"));
  assert.deepEqual([Object.keys(mcp.mcpServers), mcp.keep], [["other", "akb"], 1]);
  run(d, "init", "--mcp", "--agents");
  const notes = readFileSync(join(d, "AGENTS.md"), "utf8");
  assert.ok(notes.startsWith("# Mine\n") && notes.split("<!-- akb -->").length === 2);
  assert.match(readFileSync(join(d, "akb.schema.yaml"), "utf8"), /approval: solo/);
  writeFileSync(join(d, "team.yaml"), readFileSync(join(d, "akb.schema.yaml"), "utf8").replace("approval: solo", "approval: team"));
  assert.equal(run(d, "schema", "apply", "team.yaml").status, "published");
  const back = run(d, "schema", "apply", "akb.schema.yaml");
  assert.deepEqual([back.status, back.reviews_needed], ["pending", 2]);
  assert.equal(run(d, "approve", back.id, "--as", "omar").status, "pending");
  assert.equal(run(d, "approve", back.id, "--as", "ona").status, "published");
});

test("Open Knowledge Format folders import, unknown types included", async () => {
  const d = tmp(), { importBundle } = await import("../src/index.ts");
  mkdirSync(join(d, "okf/Run Books"), { recursive: true });
  writeFileSync(join(d, "okf/README.md"), "# not a concept\n");
  writeFileSync(join(d, "okf/Run Books/Revenue Triage.md"), "---\ntype: runbook\ntitle: Revenue triage\ndescription: What to do\ntags: finance\nsources:\n  - resource: https://example.com/a\n---\n\nCheck the ledger.\n");
  writeFileSync(join(d, "okf/old.md"), "---\ntype: runbook\nstatus: deprecated\n---\nold\n");
  const kb = await Akb.open(sqlite(join(d, "k.db"))), me: Actor = { id: "o", kind: "human", roles: ["owner"], audience: "restricted" };
  const b = readBundle(join(d, "okf"), kb.schema);
  assert.deepEqual(b.entries.map((e) => [e.key, e.kind, e.tags]), [["run-books.revenue-triage", "article", ["finance", "runbook"]]]);
  await importBundle(kb, me, b);
  assert.equal((await kb.search(me, "ledger"))[0]!.key, "run-books.revenue-triage");
  await kb.close();
});

test("files that leave things out still load, and what cannot be read is named", async () => {
  const d = tmp(), schema = new Schema(), put = (f: string, s: string) => { mkdirSync(dirname(join(d, f)), { recursive: true }); writeFileSync(join(d, f), s); };
  put("kb/akb.yaml", "akb: '1.0'\npackage: { name: shop, version: 1.0.0, description: }\nschema:\nentries:\nsources:\nmade_by: hand\n");
  put("kb/window.yaml", "kind: fact\nkey:\ntitle: Window\nspace:\ntags:\nvalid: { from: 2026-01-01, to: }\nmine: 1\ndata: { value: 30 }\n");
  put("kb/steps.md", "---\ntype: article\ntitle: Steps\ndescription: 7\ntags: ''\npinned:\nsources: [https://example.com/a, { resource: memo }]\ndata:\n---\nDo it.\n");
  const b = readBundle(join(d, "kb"), schema);
  assert.deepEqual(b.entries.map((e) => [e.key, e.tags ?? [], e.valid?.from]), [["steps", [], undefined], ["window", [], "2026-01-01"]]);
  assert.deepEqual([b.package.name, b.sources], ["shop", [{ type: "document", ref: "memo" }]]);
  const refused = (f: string, s: string, re: RegExp) => { put(f, s); assert.throws(() => readBundle(join(d, f.split("/")[0]!), schema), (e) => e instanceof AkbError && e.code === "INVALID" && re.test(e.message), f); };
  refused("one.json", '{"akb":"1.0","package":{"name":"a","version":"1.0.0"}}', /^one\.json: .*entries/s);
  refused("two.json", '{"akb":"2.0","package":{"name":"a","version":"1.0.0"},"entries":[]}', /^two\.json: .*1\.0.*akb/s);
  refused("kb/bad.yaml", "kind: fact\ntitle: [a]\n", /^bad\.yaml: .*title/s);
  assert.throws(() => parseSchema("akb: '1.0'\nname: a\nversion: 1.0.0\nkind: {}\n"), (e) => e instanceof AkbError && e.code === "INVALID_SCHEMA" && /kind/.test(e.message));
  // What a schema leaves open is any JSON, and the file stands on its own.
  const types = generateTypes(new Schema({ akb: "1.0", name: "a", version: "1.0.0", extends: "akb-core", kinds: { note: { fields: { more: {}, list: { type: "array" }, map: { type: "object" } } } } }));
  assert.match(types, /note: \{ more\?: JsonValue; list\?: Array<JsonValue>; map\?: Record<string, JsonValue> \}/);
  assert.match(types, /\ntype JsonValue = /);
  assert.doesNotMatch(generateTypes(schema), /JsonValue|unknown/);
});

test("the command line reads changes, change sets and test questions from files, and refuses words it does not know", () => {
  const d = tmp(), put = (f: string, s: string) => writeFileSync(join(d, f), s), no = (re: RegExp, ...a: string[]) => { const r = spawnSync(process.execPath, ["--no-warnings", CLI, ...a], { cwd: d, encoding: "utf8" }); assert.equal(r.status, 1, r.stdout); assert.match(r.stderr, re); };
  run(d, "init");
  assert.match(run(d, "write", "{ key: returns.window, value: 30 days, source: 'document:memo', why: agreed }"), /Published returns\.window@1 = 30 days/);
  assert.equal(run(d, "history", "returns.window")[0].reason, "agreed");
  put("change.yaml", "reason: longer\nevidence:\nops:\n  - { op: update, key: returns.window, base: 1, set: { data: { value: 45 } } }\n");
  put("cases.yaml", "cases:\n  - { ask: return window, expect: returns.window }\n");
  put("list.yaml", "- { ask: return window, says: ['45'] }\n");
  assert.equal(run(d, "eval", "cases.yaml").ok, true);
  assert.equal(run(d, "eval", "list.yaml", "--with", "change.yaml").fixed, 1);
  assert.equal(run(d, "submit", "change.yaml").status, "published");
  no(/INVALID: .*private note.*\{text\}/s, "write", "{ data: { do: x } }");
  no(/ops/, "submit", "cases.yaml"); no(/cases/, "eval", "change.yaml");
  no(/--actor is human, agent, system, not \\"robot\\"/, "todo", "--actor", "robot");
  no(/--conflicts is stop, ours, theirs/, "import", ".", "--conflicts", "mine");
  no(/--problem is gap, wrong/, "report", "returns.window", "--problem", "odd", "--note", "n");
});

test("two processes write one SQLite file without losing or mixing changes", async () => {
  const d = tmp(), db = join(d, "kb.db"), me: Actor = { id: "o", kind: "human", roles: ["owner"], audience: "restricted" };
  const kb = await Akb.open(sqlite(db));
  await kb.submit(me, { ops: [{ op: "create", key: "counter", kind: "fact", title: "Counter", data: { value: 0 } }], reason: "x" });
  // Each worker adds one 40 times, retrying whenever its base is out of date.
  const code = `const {Akb,sqlite}=await import(${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)});const kb=await Akb.open(sqlite(${JSON.stringify(db)}));const me={id:"w",kind:"human",roles:["owner"],audience:"restricted"};
    for(let i=0;i<40;){const e=await kb.get(me,"counter");try{await kb.submit(me,{ops:[{op:"update",key:"counter",base:e.rev,set:{data:{value:e.data.value+1}}}],reason:"r"});i++}catch(x){if(x.code!=="STALE_BASE")throw x}}await kb.close()`;
  await Promise.all([1, 2, 3].map(() => new Promise<void>((ok, no) => spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", code], { stdio: "inherit" }).on("exit", (c) => c ? no(new Error(`exit ${c}`)) : ok()))));
  const e = await kb.get(me, "counter");
  assert.deepEqual([e!.data.value, e!.rev], [120, 121]);
  assert.deepEqual(await kb.verifyIntegrity(), []);
  await kb.close();
});
