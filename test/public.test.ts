// Public knowledge over plain HTTP: what it shows, what it never shows, and how long a cache may keep it.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Akb, AkbError, exportBundle, importBundle, sqlite, type Actor } from "../src/index.ts";
import { akbPublic } from "../src/public.ts";
import { DRIVERS } from "./drivers.ts";

const olivia: Actor = { id: "olivia", kind: "human", roles: ["owner"], audience: "restricted", spaces: ["market:*", "main"] };
const entry = (key: string, kind: string, title: string, data: object, more: object = {}) => ({ op: "create" as const, key, kind, title, audience: "public", data, ...more }) as any;
const day = 86_400_000, at = (ms: number) => new Date(Date.now() + ms).toISOString();
const shelf = [
  entry("returns.window", "fact", "Return window", { value: 30, unit: "days", phrasings: ["HIDDEN can I send it back"] }, { tags: ["returns"] }),
  entry("returns.how-long", "qa", "How long to return", { question: "How long do I have to return an item?", answer: "You have {{returns.window}}." }),
  entry("returns.policy", "policy", "Return policy", { statement: "Unused items only.", notes: "SECRET make exceptions for big accounts", triggers: [{ labels: ["HIDDEN"] }] }),
  entry("margin.floor", "fact", "SECRET margin floor", { value: "SECRET 12%" }, { audience: "restricted" }),
  entry("staff.guide", "article", "SECRET staff guide for return items", { body: "SECRET" }, { audience: "internal" }),
  entry("summer.sale", "fact", "Summer sale", { value: "20% off" }, { valid: { from: at(30 * day) } }),
];
const ask = async (h: (r: Request) => Promise<Response>, path: string, init?: RequestInit) => { const r = await h(new Request(`http://kb.test${path}`, init)), text = await r.text(); return { status: r.status, h: r.headers, text, body: text ? JSON.parse(text) : null }; };

for (const [name, make] of Object.entries(DRIVERS)) describe(name, () => {
  test("no route returns anything a public export would not hold", async () => {
    const kb = await Akb.open(await make());
    await kb.submit(olivia, { reason: "SECRET reason", ops: shelf });
    const out = await exportBundle(kb, { ...olivia, audience: "public" }, { name: "site", version: "1.0.0" });
    // A separate store that never held anything else answers just the same.
    const site = await Akb.open(sqlite(":memory:")); await importBundle(site, olivia, out);
    const routes = [...shelf.map((e) => `/entries/${e.key}`), "/browse", "/browse?prefix=returns&limit=2", "/browse?tag=returns", "/browse?kind=policy", "/search?q=return%20item", "/search?q=SECRET%20margin&also=staff%20guide&also=exceptions", "/search?q=summer%20sale", "/search?q=HIDDEN"];
    const seen = new Set<string>();
    for (const [i, h] of [akbPublic(kb), akbPublic(site)].entries()) for (const path of routes) {
      const r = await ask(h, path);
      assert.doesNotMatch(r.text, /SECRET|HIDDEN|olivia|\brev\b|citation|audience|trust/, path);
      if (i) assert.equal(r.text, (await ask(akbPublic(kb), path)).text, path);
      for (const e of r.body.entries ?? r.body.results ?? (r.status === 200 ? [r.body] : [])) {
        const held = out.entries.find((x) => x.key === e.key)!;
        seen.add(e.key);
        assert.ok(held, `${e.key} is not in the export`);
        assert.deepEqual([e.kind, e.title], [held.kind, held.title]);
        for (const f of Object.keys(e.data ?? {})) assert.ok(f in held.data, `${e.key}.${f}`);
      }
    }
    assert.deepEqual([...seen].sort(), ["returns.how-long", "returns.policy", "returns.window"]);
    const h = akbPublic(kb), missing = await ask(h, "/entries/no.such");
    assert.deepEqual((await ask(h, "/entries/returns.how-long")).body, { key: "returns.how-long", kind: "qa", title: "How long to return", tags: [], valid: { from: null, to: null }, data: { question: "How long do I have to return an item?", answer: "You have 30 days.", use: "verbatim" } });
    for (const k of ["margin.floor", "staff.guide", "summer.sale", "Not A Key", "..%2f"]) { const r = await ask(h, `/entries/${encodeURIComponent(k)}`); assert.deepEqual([r.status, r.text, r.h.get("cache-control")], [404, missing.text, missing.h.get("cache-control")], k); }
    await site.close(); await kb.close();
  });

  test("an answer is cached until it could change, and no longer", async () => {
    const kb = await Akb.open(await make()), h = akbPublic(kb, { base: "/api/kb/", maxAge: 3600 });
    await kb.submit(olivia, { reason: "r", ops: shelf });
    const first = await ask(h, "/api/kb/entries/returns.window"), tag = first.h.get("etag")!;
    assert.equal(first.h.get("cache-control"), "public, max-age=3600");
    for (const t of [tag, `W/${tag}`, `"x", ${tag}`]) { const r = await ask(h, "/api/kb/entries/returns.window", { headers: { "if-none-match": t } }); assert.deepEqual([r.status, r.text, r.h.get("etag")], [304, "", tag]); }
    await kb.submit(olivia, { reason: "r", ops: [{ op: "update", key: "staff.guide", base: 1, set: { title: "Other" } }] });
    assert.equal((await ask(h, "/api/kb/entries/returns.window")).h.get("etag"), tag, "a private change does not show");
    await kb.submit(olivia, { reason: "r", ops: [entry("flash.sale", "fact", "Flash sale", { value: "5%" }, { valid: { to: at(100_000) } })] });
    const age = Number(/max-age=(\d+)/.exec((await ask(h, "/api/kb/browse")).h.get("cache-control")!)![1]);
    assert.ok(age > 50 && age <= 100, `${age}`); // 100 when no millisecond has passed yet
    await kb.submit(olivia, { reason: "r", ops: [{ op: "update", key: "returns.window", base: 1, set: { data: { value: 45 } } }] });
    const next = await ask(h, "/api/kb/entries/returns.window", { headers: { "if-none-match": tag } });
    assert.deepEqual([next.status, next.body.data.value], [200, 45]);
    await kb.close();
  });

  test("old names lead on only if the public knew them, and pages join up", async () => {
    const kb = await Akb.open(await make()), h = akbPublic(kb, { spaces: ["market:eu", "main"] });
    await kb.submit(olivia, { reason: "r", ops: shelf });
    await kb.submit(olivia, { reason: "r", ops: [
      entry("returns.period", "fact", "Return period", { value: 30, unit: "days" }), entry("staff.public", "article", "Now for everyone", { body: "x" })].map((o, i) => ({ ...o, op: "supersede", replaces: [{ key: i ? "staff.guide" : "returns.window", base: 1 }], ...(i ? {} : { data: { value: 30, unit: "days" } }) })) as any });
    const old = await ask(h, "/entries/returns.window");
    assert.deepEqual([old.status, new URL(old.h.get("location")!, "http://kb.test/entries/returns.window").pathname], [302, "/entries/returns.period"]);
    assert.equal((await ask(h, "/entries/staff.guide")).status, 404, "the old name was never public");
    await kb.submit(olivia, { reason: "r", ops: [entry("a.first", "fact", "First", { value: 1 }), { ...entry("returns.period", "fact", "EU period", { value: 14 }), space: "market:eu" }, { ...entry("z.last", "fact", "Last", { value: 1 }), space: "market:eu" }, { ...entry("a.first", "fact", "SECRET", { value: 1 }), space: "market:eu", audience: "internal" }] });
    const all = (await ask(h, "/browse")).body.entries, keys = all.map((e: any) => e.key);
    assert.deepEqual(keys, ["returns.how-long", "returns.period", "returns.policy", "staff.public", "z.last"], "a private version nearby hides the shared one");
    assert.equal(all[1].title, "EU period");
    const paged: any[] = []; let after = "", pages = 0;
    do { const r = (await ask(h, `/browse?limit=2${after && `&after=${after}`}`)).body; paged.push(...r.entries); after = r.next; pages++; } while (after);
    assert.deepEqual([paged, pages], [all, 3]);
    assert.deepEqual((await ask(h, "/browse?prefix=returns&after=returns.how-long&limit=1")).body, { entries: [all[1]], next: "returns.period" });
    await kb.close();
  });
});

for (const [name, make] of Object.entries(DRIVERS)) test(`to someone who could never read an old entry its name does not exist, on ${name}`, async () => {
  const driver = await make(), kb = await Akb.open(driver), ed: Actor = { id: "ed", kind: "human", roles: ["editor"], audience: "internal" }, both = ["shut", "open", "once"];
  await kb.submit(olivia, { reason: "r", ops: both.map((k) => entry(`fee.${k}`, "fact", k, { value: 1 }, { audience: k === "shut" ? "restricted" : "internal" })) });
  // What this one said last is not for everyone who could read it before.
  await kb.submit(olivia, { reason: "r", ops: [{ op: "update", key: "fee.once", base: 1, set: { audience: "restricted", data: { value: 2 } } }] });
  await kb.submit(olivia, { reason: "r", ops: both.map((k) => ({ ...entry(`cost.${k}`, "fact", k, { value: 3 }), op: "supersede", replaces: [{ key: `fee.${k}`, base: k === "once" ? 2 : 1 }] })) });
  await kb.submit(olivia, { reason: "r", ops: both.map((k) => entry(`note.${k}`, "article", `Note ${k}`, { body: "x", depends_on: [`fee.${k}`] }, { audience: "internal" })) });
  await kb.submit(olivia, { reason: "r", ops: both.map((k) => ({ op: "update", key: `cost.${k}`, base: 1, set: { data: { value: 4 } } })) });
  const fresh = await Akb.open(driver);
  /** Every answer about a key, with the key itself taken out, so that two keys can be compared. */
  const about = async (key: string) => {
    const said = async (f: () => Promise<unknown>) => { try { return await f(); } catch (e) { if (!(e instanceof AkbError)) throw e; return [e.code, e.message, e.detail]; } }, out: unknown[] = [];
    // Straight from the database, then from the copy in memory.
    for (const known of [1e9, undefined]) out.push(await said(() => fresh.get(ed, key, { known })));
    out.push(await said(() => fresh.trace(ed, key)), await said(() => fresh.check(ed, { citations: [`${key}@1`], reference: "q" })), await said(() => fresh.as(ed).read([key])));
    for (const op of [{ op: "update", key, base: 1, set: { title: "T" } }, { op: "retire", key, base: 1 }, { op: "verify", key, base: 1 }] as const) out.push(await said(() => fresh.submit(ed, { reason: "r", ops: [op] })));
    return JSON.parse(JSON.stringify(out).replaceAll(key, "KEY"));
  };
  await fresh.warm();
  assert.deepEqual(await about("fee.shut"), await about("fee.never"));
  // A change needs its last words to be readable; following the name only needs that some once were.
  for (const k of ["open", "once"]) {
    const [stored, held, trace, check, , update] = await about(`fee.${k}`), now = `cost.${k}@2`;
    assert.deepEqual([stored.citation, stored.redirected_from, held.citation, trace.citation, check.replaced[0].now, update[0]], [now, "KEY", now, now, now, k === "open" ? "SUPERSEDED" : "NOT_FOUND"], k);
  }
  // What rests on it is told that something is missing, and not what took its place.
  for (const known of [1e9, undefined]) {
    const [shut, open] = await Promise.all(["note.shut", "note.open"].map((k) => fresh.get(ed, k, { known })));
    assert.deepEqual([shut!.basis_missing, shut!.basis_changed, open!.basis_missing, open!.basis_changed], [true, undefined, undefined, ["cost.open@2"]]);
  }
  assert.equal((await fresh.get(olivia, "fee.shut"))!.citation, "cost.shut@2");
  await fresh.close();
});

test("the public API only reads, and refuses what it does not understand", async () => {
  const kb = await Akb.open(sqlite(":memory:")), errors: Error[] = [], h = akbPublic(kb, { base: "/kb", onError: (e) => errors.push(e) });
  await kb.submit(olivia, { reason: "r", ops: shelf });
  for (const method of ["POST", "PUT", "DELETE"]) { const r = await ask(h, "/kb/browse", { method }); assert.deepEqual([r.status, r.h.get("allow"), r.h.get("cache-control")], [405, "GET, HEAD, OPTIONS", "no-store"]); }
  for (const p of ["/search", "/search?q=", "/search?q=a&q=b", "/search?q=a&limit=0", "/search?q=a&limit=21", "/search?q=a&limit=1e1", "/search?q=a&audience=internal", "/search?q=a&__proto__=1", "/browse?limit=x", "/browse?spaces=user:1", "/entries/returns.window?known=1", `/search?q=${"a".repeat(501)}`, `/search?q=a${"&also=b".repeat(5)}`]) assert.equal((await ask(h, `/kb${p}`)).status, 400, p);
  for (const p of ["/", "/kb", "/kb/", "/kbx/browse", "/kb/entries", "/kb/entries/", "/kb/entries/a/b", "/browse"]) assert.equal((await ask(h, p)).status, 404, p);
  const get = await ask(h, "/kb/browse"), head = await ask(h, "/kb/browse", { method: "HEAD" });
  assert.deepEqual([head.status, head.text, head.h.get("etag")], [200, "", get.h.get("etag")]);
  assert.equal((await ask(h, "/kb/browse", { method: "OPTIONS" })).status, 204);
  for (const bad of [{ spaces: ["user:1"] }, { maxAge: -1 }, { maxAge: 1.5 }]) assert.throws(() => akbPublic(kb, bad), (e) => e instanceof AkbError);
  await kb.close();
  assert.deepEqual(errors, []);
  const broken = akbPublic({ schema: kb.schema, assertActor() {}, context: async () => { throw new Error("SECRET path"); } } as any, { onError: (e) => errors.push(e) }), r = await ask(broken, "/browse");
  assert.deepEqual([r.status, r.body, r.h.get("cache-control"), errors.length], [500, { error: "unavailable" }, "no-store", 1]);
});
