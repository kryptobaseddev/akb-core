import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { akbMcpServer } from "../src/mcp.ts";
import { Akb, akbTools, sqlite, type Actor } from "../src/index.ts";

const desk = { id: "desk", kind: "agent", audience: "internal", spaces: ["agent:desk", "main"] } satisfies Actor;

test("one compact tool gives help on demand and keeps the desk's rights and write guards", async () => {
  const kb = await Akb.open(sqlite(":memory:")), server = akbMcpServer(kb, desk, { tools: "compact" });
  const client = new Client({ name: "shop", version: "1" }), [x, y] = InMemoryTransport.createLinkedPair();
  const owner: Actor = { id: "owner", kind: "human", roles: ["owner"], audience: "restricted" };
  const call = (op: string, args?: object) => client.callTool({ name: "akb", arguments: { op, args } });
  try {
    await kb.submit(owner, { reason: "setup", ops: [
      { op: "create", key: "shop.fee", kind: "fact", title: "Fee", data: { value: 3, unit: "EUR" } },
      { op: "create", key: "shop.guide", kind: "procedure", title: "Shop charges", data: { steps: ["Collect the shop fee"] } },
      { op: "create", key: "staff.rate", kind: "fact", title: "Staff rate", audience: "restricted", data: { value: "hidden amount" } },
    ] });
    await Promise.all([server.connect(x as any), client.connect(y)]);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name), ["akb"]);
    assert.ok(JSON.stringify(tools).length < JSON.stringify(akbTools(kb, desk)).length / 2);
    assert.equal(akbTools(kb, desk).length, 4);
    const direct = akbTools(kb, desk, { tools: "compact" })[0]!;
    assert.equal(direct.name, "akb");
    assert.equal((await direct.execute({ op: "submit", args: {} })).ok, false);
    assert.equal((await direct.execute({ op: "read", args: { keys: ["shop.fee"] }, actor: owner })).ok, false);
    assert.match(JSON.stringify(await direct.execute({ op: "read", args: { keys: ["shop.fee"] } })), /shop.fee@1/);
    const head = await kb.head();
    const context = await kb.as(desk).editContext("Change the shop fee and staff rate in the shop charges guide");
    assert.match(await kb.as(desk).editContext("shop.fee"), /"key":"shop\.fee@1","value":3,"unit":"EUR"/);
    assert.match(context, /"appendFields":\["steps"\]/);
    assert.doesNotMatch(context, /staff\.rate|hidden amount/);
    assert.match(JSON.stringify(await call("write")), /distinct_from/);
    assert.ok((await call("read", { keys: ["staff.rate"], actor: owner })).isError);
    assert.doesNotMatch(JSON.stringify(await call("read", { keys: ["staff.rate"] })), /hidden amount/);
    assert.equal(await kb.head(), head);
    const source = ["document:price list"], edit = { key: "shop.fee@1", value: 4 };
    const guide = JSON.parse(context.split("\nCurrent fields: ")[1]!).find((e: { key: string }) => e.key === "shop.guide@1");
    const append = { key: guide.key, add: { [guide.appendFields[0]]: ["Issue a receipt"] } };
    assert.equal((await direct.execute({ op: "write", args: { changes: [append], source } })).ok, true);
    assert.match(JSON.stringify(await call("write", { changes: [edit], source })), /shop\.fee@2/);
    assert.ok((await call("write", { changes: [{ key: "shop.new", value: 1 }, { ...edit, value: 6 }], source })).isError);
    assert.equal(await kb.get(owner, "shop.new"), null);
    assert.equal((await kb.get(owner, "shop.fee"))?.data.value, 4);
    assert.match(JSON.stringify(await call("read", { keys: ["shop.fee"], why: true })), /document:price list/);
    assert.deepEqual(await kb.verifyIntegrity(), []);
  } finally { await client.close(); await kb.close(); }
});
