// Finding an entry that was written in other words: other wordings, phrasings, and an embedding service.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test } from "node:test";
import { apiEmbedder } from "../src/embedder.ts";
import { Akb, AkbError, akbTools, sqlite, type Actor } from "../src/index.ts";
import { DRIVERS } from "./drivers.ts";

const olivia: Actor = { id: "olivia", kind: "human", roles: ["owner"], audience: "restricted", spaces: ["main"] };
const bot: Actor = { id: "bot", kind: "agent", audience: "internal", spaces: ["agent:bot", "main"] };
const doc = [{ type: "document" as const, ref: "handbook" }];
const article = (key: string, title: string, body: string, more: object = {}) => ({ op: "create" as const, key, kind: "article" as const, title, data: { body }, ...more });
const shelf = [
  article("sync.tombstones", "Tombstones stop deleted rows from returning", "A delete leaves a marker that every replica must see."),
  article("laptop.setup", "Laptop setup", "Install the toolchain, then clone the repository."),
  article("secret.replica", "Replica of deleted rows", "Restricted tombstones", { audience: "restricted" }),
];

for (const [name, make] of Object.entries(DRIVERS)) describe(name, () => {
  test("live and saved search use visible word beginnings only after stronger matches miss", async t => {
    const kb = await Akb.open(await make()), reader = { ...bot, spaces: ["main"] };
    t.after(() => kb.close());
    await kb.submit(olivia, { reason: "setup", ops: [...shelf, article("private.note", "Lap", "Laptop", { audience: "restricted" })] });
    const index = await kb.searchIndex(reader);
    assert.ok(index);
    for (const [query, expected] of [["lap", ["laptop.setup"]], ["la", []], ["apt", []], ["tom", ["sync.tombstones"]]] as const) {
      const live = await kb.search(reader, query);
      assert.deepEqual(live.map(h => h.key), expected);
      const reports: string[] = [];
      assert.deepEqual(await kb.search(reader, query, { index }, s => reports.push(s)), live);
      assert.deepEqual(reports, ["used"]);
    }
    for (const [query, also] of [["lap", "replica"], ["replica", "lap"]] as const) {
      assert.deepEqual((await kb.search(reader, query, { also: [also] })).map(h => h.key), ["sync.tombstones"]);
    }
    assert.equal((await kb.search(reader, "zzzz", { also: ["lap"] }))[0]?.key, "laptop.setup");
    const agent = kb.as(reader);
    for (const query of ["lap", "replica lap"]) {
      const answer = await agent.ask(query);
      assert.match(answer.text, /Nothing in force mentions: lap\./);
      assert.deepEqual(answer.citations, [query === "lap" ? "laptop.setup@1" : "sync.tombstones@1"]);
    }
  });

  test("another wording finds what the question misses, and shows nothing the caller may not see", async () => {
    const kb = await Akb.open(await make());
    await kb.submit(olivia, { reason: "r", ops: shelf });
    const asked = "items I removed keep coming back on my laptop", also = ["deleted rows resurrected", "tombstones missing in a replica"];
    assert.equal((await kb.search(bot, asked))[0]!.key, "laptop.setup", "the question alone goes wrong");
    const hits = await kb.search(bot, asked, { also });
    assert.equal(hits[0]!.key, "sync.tombstones");
    assert.ok(hits.every((h) => h.key !== "secret.replica"));
    assert.equal((await kb.search(bot, "", { also }))[0]!.key, "sync.tombstones", "wordings stand on their own");
    assert.match((await kb.context(bot, { query: asked, also })).text, /^\[sync\.tombstones@1\]/);
    assert.match((await kb.as(bot).context("", { also })).text, /every replica must see/);
    // Wordings that find nothing change nothing, and the question outweighs a stray one.
    assert.deepEqual(await kb.search(bot, asked, { also: ["zzzz", ""] }), await kb.search(bot, asked));
    assert.equal((await kb.search(bot, "laptop setup", { also: ["deleted rows"] }))[0]!.key, "laptop.setup");
    for (const bad of [Array(9).fill("x"), ["x".repeat(1001)], "x", [1]]) await assert.rejects(kb.search(bot, "x", { also: bad as any }), (e) => e instanceof AkbError && e.code === "INVALID" && /^also/.test(e.message));
    await kb.close();
  });

  test("phrasings make an entry findable, stay out of prompts and add up", async () => {
    const kb = await Akb.open(await make()), a = kb.as(bot), learn = (phrasings?: string[], value = 30) => a.learn({ key: "returns.window", value, unit: "days", source: "memo", phrasings });
    await learn();
    assert.deepEqual(await a.search("can I send it back"), []);
    await learn(["can I send it back"]);
    assert.equal((await a.search("can I send it back"))[0]!.key, "returns.window");
    assert.equal((await learn(["can I send it back"])).unchanged, true);
    assert.deepEqual((await learn(["changed my mind about the order"], 45)).previous!.data.phrasings, ["can I send it back"]);
    assert.deepEqual((await a.get("returns.window"))!.data, { value: 45, unit: "days", phrasings: ["can I send it back", "changed my mind about the order"] });
    const { text } = await a.context("can I send it back");
    assert.match(text, /45/); assert.doesNotMatch(text, /phrasings|send it back/);
    await a.remember({ when: "a shard times out", do: "read the whole log", phrasings: ["my job just died"] });
    assert.equal((await a.recall("job died"))[0]!.data.do, "read the whole log");
    assert.equal(kb.schema.kind("policy").fields.phrasings!.type, "array");
    await kb.close();
  });

  test("a store keeps answering by words when its embedder fails", async () => {
    let broken = false;
    const kb = await Akb.open(await make(), { embedder: { model: "toy", embed: async (t) => { if (broken) throw new Error("down"); return t.map((s) => [/delet|remov/i.test(s) ? 1 : 0, 0.1]); } } });
    await kb.submit(olivia, { reason: "r", ops: shelf });
    await kb.embedPending();
    assert.equal((await kb.search(bot, "removal"))[0]!.key, "sync.tombstones", "found by meaning");
    assert.deepEqual(await kb.search(bot, "tom"), await kb.search(bot, "zzzz"), "identical meaning hits take precedence over a prefix");
    broken = true;
    const warned: string[] = [], hear = (w: Error) => { if (w.name === "AkbWarning") warned.push(w.message); };
    process.on("warning", hear);
    assert.equal((await kb.search(bot, "laptop"))[0]!.key, "laptop.setup"); await kb.search(bot, "laptop");
    await new Promise((r) => setImmediate(r)); process.off("warning", hear);
    assert.deepEqual(warned, ["the embedder failed, so searches go by words alone: down"], "said once");
    await kb.close();
  });
});

test("agents are told to give other wordings, by every search tool", async () => {
  const kb = await Akb.open(sqlite(":memory:"));
  await kb.submit(olivia, { reason: "r", evidence: doc, ops: shelf });
  const tools = akbTools(kb, bot, { tools: "full" });
  for (const n of ["akb_context", "akb_search", "akb_recall"]) assert.match(JSON.stringify(tools.find((t) => t.name === n)!.input_schema), /other wordings/, n);
  const r = await tools.find((t) => t.name === "akb_search")!.execute({ query: "items I removed", also: ["deleted rows"] }) as any;
  assert.equal(r.result[0].key, "sync.tombstones");
  await kb.close();
});

test("an embedding service over HTTP", async () => {
  const seen: { auth?: string; body: any }[] = []; let reply: (body: any) => [number, unknown] = (b) => [200, { data: b.input.map((s: string, index: number) => ({ index, embedding: [s.length, 1] })).reverse() }];
  const server = createServer((q, a) => { let t = ""; q.on("data", (c) => t += c).on("end", () => { const body = JSON.parse(t); seen.push({ auth: q.headers.authorization, body }); const [code, out] = reply(body); a.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(out)); }); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/embeddings`;
  try {
    const em = apiEmbedder({ url, model: "m", key: "test-key", dimensions: 2, questionPrefix: "query: " });
    assert.equal(em.model, "m#2");
    assert.deepEqual(await em.embed(["a", "bcd"], "entry"), [[1, 1], [3, 1]], "in the order asked, whatever order they came in");
    await em.embed(["a"], "question");
    assert.deepEqual(seen.map((s) => [s.auth, s.body]), [["Bearer test-key", { model: "m", input: ["a", "bcd"], dimensions: 2 }], ["Bearer test-key", { model: "m", input: ["query: a"], dimensions: 2 }]]);
    reply = () => [500, { error: "test-key" }];
    await assert.rejects(em.embed(["a"]), (e: Error) => /answered 500/.test(e.message) && !e.message.includes("test-key"));
    for (const data of [undefined, [], [{ index: 1, embedding: [1] }], [{ index: 0, embedding: [] }]]) { reply = () => [200, { data }]; await assert.rejects(em.embed(["a"]), /one vector per text/); }
  } finally { server.close(); }
});
