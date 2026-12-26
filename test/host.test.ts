import assert from "node:assert/strict";
import { test } from "node:test";
import { Akb, type Actor } from "../src/index.ts";
import { DRIVERS } from "./drivers.ts";

const owner: Actor = { id: "editor", kind: "human", roles: ["owner"], audience: "restricted" };
const desk: Actor = { id: "desk", kind: "agent", audience: "internal" };

for (const [name, open] of Object.entries(DRIVERS)) {
  test(`byte-bounded context lists every visible omission on ${name}`, async () => {
    const kb = await Akb.open(await open());
    try {
      const keys = [..."abcdefghijklmnop"].map(s => "parcel." + s);
      await kb.submit(owner, { reason: "seed", ops: keys.map((key, i) => ({
        op: "create", kind: "fact", key, pinned: i < 3, audience: i === 0 ? "restricted" : "internal",
        title: "Parcel " + key, data: { value: "紙📦" + key },
      })) });
      const read = (maxBytes: number) => kb.as(desk).context("parcel", { maxBytes });
      const none = await read(0);
      assert.equal(none.text, "");
      assert.deepEqual(none.omitted_pinned, ["parcel.b@1", "parcel.c@1"]);
      assert.equal(none.omitted_count, 15);
      assert.deepEqual([...none.left_out].sort(), keys.slice(1).map(k => k + "@1"));
      const all = await read(10000);
      assert.doesNotMatch(JSON.stringify(all), /parcel\.a/);
      assert.equal(all.citations.length, 15);
      const firstTwo = all.text.split("\n\n").slice(0, 2).join("\n\n"), size = Buffer.byteLength(firstTwo);
      assert.equal((await read(size)).text, firstTwo);
      const less = await read(size - 1);
      assert.deepEqual(less.omitted_pinned, ["parcel.c@1"]);
      assert.ok(Buffer.byteLength(less.text) <= size - 1);
      assert.equal((await kb.context(desk, { query: "parcel", maxBytes: size, budget: 1 })).text, "");
      assert.equal((await kb.context(desk, { query: "parcel" })).more, true);
      for (const bad of [-1, 0.5, NaN, Infinity]) await assert.rejects(read(bad), { code: "INVALID" });
    } finally { await kb.close(); }
  });
}
