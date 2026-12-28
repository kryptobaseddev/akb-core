// Run after building: node bench/cold.ts [path/to/dist/index.js, dist/engine-file.js or dist/read.js] [samples per operation] [superseded count]
// Each sample starts a new Node process. The filesystem cache stays warm.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Actor, Op } from "../src/index.ts";

const lib = pathToFileURL(resolve(process.argv[2] ?? "dist/index.js")).href;
const samples = Number(process.argv[3] ?? 20);
assert.ok(Number.isSafeInteger(samples) && samples > 0);
const superseded = Number(process.argv[4] ?? 0);
assert.ok(Number.isSafeInteger(superseded) && superseded >= 0 && superseded < 20000);
const sku = (i: number) => String(i).replace(/\d/g, d => "bcdfghjklm"[Number(d)]!) + "x";
const legacy = "Cerulean satchel", query = superseded ? legacy : "overnight";
const expected = superseded ? "inventory." + sku(1) + "@1" : "parcel.window@1";
// Only the parent needs the writer when measuring the standalone reader.
const writer = lib.endsWith("/read.js") ? new URL("index.js", lib).href : lib;
const { Akb, sqlite }: typeof import("../src/index.ts") = await import(writer);
const owner: Actor = { id: "owner", kind: "human", roles: ["owner"], audience: "restricted" };
const desk: Actor = { id: "desk", kind: "agent", audience: "internal" };
const dir = mkdtempSync(join(tmpdir(), "akb-cold-")), db = join(dir, "store.db");

// Plain JS avoids charging the host for compiling this benchmark's TypeScript.
// Profile the loader separately so the hooks don't affect startup timings.
const profile = `
  const files = new Set();
  process.getBuiltinModule("node:module").registerHooks({ load(url, context, next) {
    if (url.startsWith("file:")) files.add(url);
    return next(url, context);
  }});
  // Include decoding the embedded WASM before compilation and instantiation.
  let decoding, wasm = 0;
  for (const [host, key] of [[globalThis, "atob"], [Buffer, "from"]]) host[key] = new Proxy(host[key], {
    apply(target, self, args) {
      if (typeof args[0] === "string" && args[0].startsWith("AGFzbQ")) decoding ??= performance.now();
      return Reflect.apply(target, self, args);
    }
  });
  for (const name of ["Module", "Instance"]) WebAssembly[name] = new Proxy(WebAssembly[name], {
    construct(target, args) {
      const t = decoding ?? performance.now(), result = Reflect.construct(target, args);
      wasm += performance.now() - t;
      decoding = undefined;
      return result;
    }
  });
`;
const clock = `
  const [lib, db, op, start] = process.argv.slice(1);
  const elapsed = () => Number(process.hrtime.bigint() - BigInt(start)) / 1e6;
`;
const probe = clock + `
  const startup = elapsed(), api = await import(lib), imported = elapsed();
  const kb = api.Akb ? await api.Akb.open(api.sqlite(db)) : null, opened = elapsed();
  const actor = ${JSON.stringify(desk)};
  const key = op === "get" ? "parcel.window" : op === "read" ? "parcel.window@1" : ${JSON.stringify(query)};
  const index = op === "indexed" ? JSON.parse(process.getBuiltinModule("node:fs").readFileSync(db + ".idx", "utf8")) : null;
  const run = index ? () => kb ? kb.search(actor, key, { index }) : api.search(db, actor, key, index)
    : !kb ? () => api[op](db, actor, key)
    : op === "read" ? () => kb.as(actor).read([key]) : () => kb[op](actor, key);
  const value = await run(), first = elapsed(), peakMiB = process.resourceUsage().maxRSS / 1024;
  if (!(op === "get" ? value?.data.value === 45 : op === "read" ? value.includes("Still current: parcel.window@1") :
    value[0]?.citation === ${JSON.stringify(expected)} && (!${superseded} || value.length === 1))) throw new Error("unexpected answer");
  if (typeof files !== "undefined") console.log(JSON.stringify({ modules: files.size, wasm }));
  else {
    const times = { first, startup, import: imported - startup, peakMiB };
    if (kb) {
      await kb.warm();
      const t = performance.now();
      await run();
      Object.assign(times, { open: opened - imported, operation: first - opened, warm: performance.now() - t });
    } else times.openReadClose = first - imported;
    console.log(JSON.stringify(times));
  }
  await kb?.close();
`;

try {
  const kb = await Akb.open(sqlite(db));
  const opsToTime = ["get", "read", "search"];
  try {
    for (let start = 0; start < 20000; start += 1000) {
      const ops = Array.from({ length: 1000 }, (_, n): Op => {
        const i = start + n, code = sku(i);
        return i ? { op: "create", key: "stock." + code, kind: "fact", title: superseded && i === 1 ? legacy : "Stock " + code, data: { value: i } }
          : { op: "create", key: "parcel.window", kind: "fact", title: "Overnight parcel window", data: { value: 45, unit: "days" } };
      });
      assert.equal((await kb.submit(owner, { ops, reason: "sample" })).status, "published");
    }
    for (let start = 0; start < superseded; start += 1000) {
      const ops = Array.from({ length: Math.min(1000, superseded - start) }, (_, n): Op => {
        const i = start + n + 1, code = sku(i);
        return { op: "supersede", key: "inventory." + code, kind: "fact", title: "Inventory " + code,
          valid: { from: "2025-01-01" }, data: { value: 20000 + i }, replaces: [{ key: "stock." + code, base: 1 }] };
      });
      assert.equal((await kb.submit(owner, { ops, reason: "replace stock" })).status, "published");
    }
    assert.equal((await kb.warm()).entries, 20000 + superseded);
    if (superseded) {
      assert.equal((await kb.list(desk, { limit: 20001 })).length, 20000);
      console.log(20000, "active entries,", superseded, "superseded. Search for", query, "must return only", expected);
    }
    if (typeof kb.searchIndex === "function") {
      const index = await kb.searchIndex(desk);
      assert.ok(index);
      writeFileSync(db + ".idx", JSON.stringify(index), { mode: 0o600 });
      opsToTime.push("indexed");
    }
  } finally { await kb.close(); }
  console.log(process.version, cpus()[0]?.model, samples, "fresh processes per operation, paired with empty Node and profiled separately. ms except peakMiB and modules");
  const rows: Record<string, { p50: number; p95: number }> = {};
  for (const op of opsToTime) {
    const run = (code: string): Record<string, number> => JSON.parse(execFileSync(process.execPath,
      ["--no-warnings", "--input-type=module", "-e", code, lib, db, op, String(process.hrtime.bigint())], { encoding: "utf8" }));
    // Alternate which process starts first. Summarize paired differences, not differences of percentiles.
    const empty = clock + "console.log(JSON.stringify({ empty: elapsed() }));";
    const data: Record<string, number>[] = Array.from({ length: samples }, (_, i) => {
      const pair = i % 2 ? { ...run(empty), ...run(probe) } : { ...run(probe), ...run(empty) };
      return { ...pair, extra: pair.first! - pair.empty!, ...run(profile + probe) };
    });
    for (const k of Object.keys(data[0]!)) {
      const sorted = data.map(d => d[k]!).sort((a, b) => a - b);
      const at = (p: number) => +sorted[Math.ceil(samples * p) - 1]!.toFixed(3);
      rows[op + "." + k] = { p50: at(.5), p95: at(.95) };
    }
  }
  console.table(rows);
} finally { rmSync(dir, { recursive: true, force: true }); }
