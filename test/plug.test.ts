// How a project plugs AKB in: one call, knowledge sets, tools for any model, MCP over HTTP, and moving from an older store.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Akb, AkbError, akbTools, composeSchemas, openAkb, sqlite, type Actor, type ImportPlan } from "../src/index.ts";
import { akbHttp } from "../src/mcp.ts";
import { findSet } from "../src/open.ts";
import { tmp } from "./drivers.ts";

const owner: Actor = { id: "olivia", kind: "human", roles: ["owner"], audience: "restricted" };
const bot: Actor = { id: "bot", kind: "agent", audience: "internal", spaces: ["agent:bot", "main"] };
const code = (c: string) => (e: unknown) => { assert.ok(e instanceof AkbError, String(e)); assert.equal(e.code, c, e.message); return true; };

test("one call opens a project with its schema and knowledge sets, and starting again changes nothing", async () => {
  const d = tmp(), pack = join(d, "node_modules/@acme/returns-kb/entries/returns");
  mkdirSync(pack, { recursive: true });
  const manifest = (version: string) => writeFileSync(join(d, "node_modules/@acme/returns-kb/akb.yaml"), `akb: "1.0"\npackage: { name: returns, version: ${version} }\nschema:\n  akb: "1.0"\n  name: returns\n  version: 1.0.0\n  extends: akb-core\n  kinds:\n    carrier: { description: Who ships, identity: [name], required: [name], fields: { name: { type: string } } }\n  policy:\n    - { when: {}, then: { auto: true } }\n`);
  manifest("1.0.0");
  writeFileSync(join(pack, "window.yaml"), "kind: fact\ntitle: Return window\naudience: public\ndata: { value: 30, unit: days }\n");
  writeFileSync(join(pack, "ups.yaml"), "kind: carrier\ntitle: UPS\ndata: { name: UPS }\n");
  const set = findSet("@acme/returns-kb", join(d)), seen: [string, ImportPlan][] = [];
  const start = () => openAkb<any>({ db: join(d, "kb.db"), schema: { akb: "1.0", name: "shop", version: "1.0.0", extends: "akb-core", kinds: { product: { fields: { sku: { type: "string" } } } } }, sets: [set], onSet: (_, plan, status) => seen.push([status, plan]) });
  let kb = await start();
  assert.equal((await kb.get(bot, "returns.window"))!.data.value, 30);
  assert.ok(kb.schema.kinds.has("carrier") && kb.schema.kinds.has("product"));
  // A knowledge set brings kinds, never rules: public text by an agent still waits for a person.
  assert.equal((await kb.submit(bot, { ops: [{ op: "create", key: "x.y", kind: "fact", title: "X", audience: "public", data: { value: 1 } }], reason: "r", evidence: [{ type: "document", ref: "m" }] })).status, "pending");
  await kb.submit(owner, { ops: [{ op: "update", key: "returns.window", base: 1, set: { data: { value: 60 } } }], reason: "ours is longer" });
  const head = await kb.head(); await kb.close();
  kb = await start();
  assert.equal(await kb.head(), head); assert.equal(seen.at(-1)![0], "unchanged"); await kb.close();
  // The set moves on; the entry this project edited stays as the project left it.
  manifest("1.1.0"); writeFileSync(join(pack, "window.yaml"), "kind: fact\ntitle: Return window\naudience: public\ndata: { value: 45, unit: days }\n");
  kb = await start();
  assert.equal((await kb.get(bot, "returns.window"))!.data.value, 60);
  assert.deepEqual(seen.at(-1)![1].kept_local, ["main/returns.window"]); await kb.close();
  assert.throws(() => findSet("@acme/nothing", d), code("NOT_FOUND"));
  const a = (type: string) => ({ akb: "1.0" as const, name: "a", version: "1.0.0", kinds: { k: { fields: { f: { type } } } } });
  assert.throws(() => composeSchemas(a("string"), a("number")), code("INVALID_SCHEMA"));
});

test("the same tools work with any model API, and refusals come back as data", async () => {
  const kb = await Akb.open(sqlite(":memory:")), tools = akbTools(kb, bot, { tools: "full" }), use = (name: string, args: unknown) => tools.find((t) => t.name === name)!.execute(args) as Promise<any>;
  for (const t of tools) { assert.match(t.name, /^akb_[a-z]+$/); assert.equal(t.input_schema.type, "object"); }
  const learned = await use("akb_learn", { key: "ups.cutoff", value: "3pm", source: [{ type: "document", ref: "memo" }], reason: "ops memo" });
  assert.deepEqual([learned.ok, learned.result.status], [true, "published"]);
  assert.equal((await use("akb_get", { key: "ups.cutoff" })).result.data.value, "3pm");
  assert.deepEqual((await use("akb_get", { key: "no.such" })).result, { found: false });
  assert.equal((await use("akb_learn", { key: "ups.cutoff.v2", value: "4pm", source: [{ type: "document", ref: "m" }], reason: "r" })).error.code, "VERSIONED_NAME");
  assert.equal((await use("akb_learn", { key: "ups.x", source: [] })).error.code, "INVALID");
  assert.equal((await use("akb_search", { query: "x", actor: "olivia" })).error.code, "INVALID", "no argument can name the caller");
  await use("akb_remember", { memory: { when: "label jams", do: "use matte paper" } });
  assert.equal((await use("akb_recall", { query: "label" })).result[0].data.do, "use matte paper");
  await kb.close();
});

test("MCP over HTTP: each token gets its own answers, and a bad one gets nothing", async () => {
  const kb = await Akb.open(sqlite(":memory:"));
  await kb.submit(owner, { reason: "x", ops: [{ op: "create", key: "returns.window", kind: "fact", title: "Return window", audience: "public", data: { value: 30 } }, { op: "create", key: "margin.target", kind: "fact", title: "Margin target", audience: "restricted", data: { value: 0.4 } }] });
  const who: Record<string, Actor> = { site: { id: "site", kind: "agent", audience: "public" }, boss: { ...owner } };
  const handler = akbHttp(kb, { tools: "full", authenticate: (r) => { const t = r.headers.get("authorization")?.replace("Bearer ", ""); if (t === "crash") throw new Error("token service down"); return who[t ?? ""] ?? null; } });
  const get = async (token: string, key: string) => {
    const c = new Client({ name: "t", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(new URL("http://kb.test/mcp"), { fetch: (u, i) => handler(new Request(u, i)), requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const r = await c.callTool({ name: "akb_get", arguments: { key } }) as any; await c.close();
    return JSON.parse(r.content[0].text);
  };
  const [a, b, c] = await Promise.all([get("site", "margin.target"), get("boss", "margin.target"), get("site", "returns.window")]);
  assert.deepEqual([a, b.data.value, c.data.value], [{ found: false }, 0.4, 30]);
  for (const t of ["wrong", "crash", "__proto__"]) await assert.rejects(get(t, "returns.window"));
  for (const h of [undefined, { authorization: "Bearer wrong" }]) assert.equal((await handler(new Request("http://kb.test/mcp", { method: "POST", headers: h, body: "{}" }))).status, 401);
  await kb.close();
});

test("a store from an older release is refused by name, and its dump restores", async () => {
  const d = tmp(), old = new DatabaseSync(join(d, "old.db"));
  old.exec("CREATE TABLE akb_schema (seq INTEGER PRIMARY KEY, digest TEXT, body TEXT, at TEXT)"); old.close();
  await assert.rejects(Akb.open(sqlite(join(d, "old.db"))), code("STORE_FORMAT"));
  // Written by akb-core 0.1.0 with `akb dump`.
  const kb = await Akb.restore(sqlite(":memory:"), JSON.parse(readFileSync(new URL("./fixtures/dump-format-1.json", import.meta.url), "utf8")));
  assert.equal((await kb.get(owner, "returns.how-long"))!.data.answer, "You have 45 days from delivery.");
  assert.equal((await kb.get(owner, "returns.window", { at: "2020-01-01" }))!.data.value, 30);
  await assert.rejects(kb.submit(owner, { reason: "x", ops: [{ op: "create", key: "return-windows", kind: "fact", title: "x", data: { value: 1 } }] }), code("DUPLICATE"));
  await kb.close();
});
