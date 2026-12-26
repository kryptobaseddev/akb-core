// Whatever shows only a few leaves out first what does not count, so hidden and old entries never push out what the caller should see.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Akb, AkbError, sqlite, type Actor, type Op } from "../src/index.ts";
import { akbPublic } from "../src/public.ts";
import { DRIVERS } from "./drivers.ts";

const olivia: Actor = { id: "olivia", kind: "human", roles: ["owner"], audience: "restricted", spaces: ["main", "market:*"] }, bot: Actor = { id: "bot", kind: "agent", audience: "internal", spaces: ["main"] }, web: Actor = { id: "web", kind: "agent", audience: "public", spaces: ["main"] };
/** A clock that moves on by a second each time it is read, so every change ends the version before it. */
const ticking = () => { let now = Date.parse("2026-10-16T17:00:00Z"); return () => new Date(now += 1000); };
/** A word no other number has. */
const word = (i: number) => `q${[...String(i)].map((d) => "bcdfghjklm"[Number(d)]).join("")}x`, many = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));
/** Every order of some words as a key: all say the same thing. */
const orders = (words: string[]): string[] => words.length < 2 ? words : words.flatMap((w, i) => orders(words.toSpliced(i, 1)).map((rest) => `${w}.${rest}`));
const fact = (key: string, title: string, more: object = {}) => ({ op: "create", key, kind: "fact", title, data: { value: key }, ...more }) as Op;
const secret = { audience: "restricted" }, evidence = [{ type: "document" as const, ref: "memo" }];
const rival = (e: unknown) => { assert.ok(e instanceof AkbError, String(e)); assert.equal(e.code, "COMPETING", e.message); return (e.detail as { existing: { existing: string }[] }).existing.map((x) => x.existing); };

for (const [name, make] of Object.entries(DRIVERS)) describe(name, () => {
  const open = async () => {
    const kb = await Akb.open(await make(), { clock: ticking() });
    return { kb, put: (...ops: Op[]) => kb.submit(olivia, { ops, reason: "r" }), add: (...ops: Op[]) => kb.submit(bot, { ops, reason: "r", evidence }) };
  };

  test("pairs that compete stay in the worklist however many updates there were", async () => {
    const { kb, put } = await open(), pairs = async (who = bot) => { const w = await kb.worklist(who); assert.equal(w.may_compete.length, Math.min(w.may_compete_total, 200)); return w.may_compete.map((p) => p.entries); };
    const change = (key: string, base: number, set: object): Op => ({ op: "update", key, base, set });
    await put(fact("ups.pickup-cutoff", "UPS pickup cutoff"), fact("ups.cutoff-pickup-time", "UPS pickup cutoff time"), ...many(210, (i) => fact(`${word(i)}.size`, word(i))));
    assert.deepEqual(await pairs(), [["ups.cutoff-pickup-time@1", "ups.pickup-cutoff@1"]]);
    await put(...many(210, (i) => change(`${word(i)}.size`, 1, { data: { value: i } })));
    assert.deepEqual(await pairs(), [["ups.cutoff-pickup-time@1", "ups.pickup-cutoff@1"]]);
    for (let i = 1; i < 5; i++) await put(change("ups.pickup-cutoff", i, { data: { value: i } }));
    assert.deepEqual(await pairs(), [["ups.cutoff-pickup-time@1", "ups.pickup-cutoff@5"]]);
    // A name given up competes with nothing, and going back brings the pair back.
    const { id } = await put(change("ups.pickup-cutoff", 5, { title: "Zebra giraffe lion tiger okapi" }));
    assert.deepEqual(await pairs(), []);
    await kb.undo(olivia, id, "back");
    assert.deepEqual(await pairs(), [["ups.cutoff-pickup-time@1", "ups.pickup-cutoff@5"]]);
    // One still to come does.
    await put({ ...change(`${word(7)}.size`, 2, { title: "UPS pickup cutoff time cutoff pickup" }), valid: { from: "2027-01-01" } } as Op);
    assert.ok(!(await pairs()).flat().some((x) => x.startsWith("ups") && !x.startsWith("ups.")));
    await kb.close();
  });

  test("pairs a caller may not see take no place, and the closest are shown with how many there are", async () => {
    const { kb, put } = await open();
    await put(...orders(["merger", "price", "plan", "harbour"]).slice(0, 22).map((k) => fact(k, "Merger price plan", secret)), fact("ups.pickup-cutoff", "UPS pickup cutoff"), fact("ups.cutoff-pickup-time", "UPS pickup cutoff time"));
    const mine = await kb.worklist(bot), all = await kb.worklist(olivia), scores = all.may_compete.map((p) => p.score);
    assert.deepEqual([mine.may_compete.map((p) => p.entries), mine.may_compete_total], [[["ups.cutoff-pickup-time@1", "ups.pickup-cutoff@1"]], 1]);
    assert.deepEqual([all.may_compete.length, all.may_compete_total], [200, 22 * 21 / 2 + 1]);
    assert.deepEqual(scores, scores.toSorted((a, b) => b - a)); assert.ok(scores[199]! >= mine.may_compete[0]!.score);
    assert.match(await kb.as(olivia).todo(), /read alike \(232\): .*; and 222 more/);
    await kb.close();
  });

  test("a family of siblings crowds out no pair, whoever may read it, and a search that stops early says so", async () => {
    const { kb, put } = await open(), real = [["ups.cutoff-pickup-time@1", "ups.pickup-cutoff@1"]], glove = (i: number, more: object = {}) => fact(`glove.${word(i)}`, `Nitrile examination glove powder free ${word(i)}`, more);
    await put(...many(460, (i) => glove(i, secret)), ...many(460, (i) => glove(i + 460)), fact("ups.pickup-cutoff", "UPS pickup cutoff"), fact("ups.cutoff-pickup-time", "UPS pickup cutoff time"));
    for (const who of [bot, olivia]) { const w = await kb.worklist(who); assert.deepEqual([w.may_compete.map((p) => p.entries), w.may_compete_total, w.may_compete_at_least], [real, 1, false]); }
    // So many that do read alike that not all are looked for. Whoever may not read them sees no trace.
    await put(...orders(["merger", "price", "plan", "harbour", "north", "delta"]).slice(0, 460).map((k) => fact(k, "Merger price plan", secret)));
    const mine = await kb.worklist(bot), all = await kb.worklist(olivia);
    assert.deepEqual([mine.may_compete.map((p) => p.entries), mine.may_compete_total, mine.may_compete_at_least], [real, 1, false]);
    assert.ok(all.may_compete_at_least && all.may_compete_total >= 100_000);
    assert.match(await kb.as(olivia).todo(), /read alike \(at least \d+\): /);
    await kb.close();
  });

  const siblings = [fact("courier.pickup-monday", "Courier pickup hours monday"), fact("courier.pickup-friday", "Courier pickup hours friday"), ...many(60, (i) => fact(`${word(i)}.size`, word(i)))];
  test("how alike two entries read depends only on what the caller may read", async () => {
    const { kb, put } = await open(), said = async () => { const w = await kb.worklist(bot); return [w.may_compete, w.may_compete_total]; };
    await put(...siblings);
    const before = await said(); assert.equal(before[1], 0);
    // Words that hidden entries use often are still rare to those who cannot read them.
    await put(...many(60, (i) => fact(`deal.${word(i)}`, `Monday friday ${word(i + 100)}`, secret)));
    assert.deepEqual(await said(), before);
    await kb.close();
  });

  test("what has ended or was hidden does not count in how well the rest matches, in a running copy as in a fresh one", async () => {
    let now = Date.parse("2026-10-16T17:00:00Z");
    const db = await make(), clock = () => new Date(now += 1000), kb = await Akb.open(db, { clock }), found = async (k = kb) => (await k.search(bot, "monday friday friday")).map((h) => [h.key, h.score]);
    const put = (...ops: Op[]) => kb.submit(olivia, { ops, reason: "r" }), change = (kind: string, op: object) => put(...many(20, (i) => ({ key: `${kind}.${word(i)}`, base: 1, ...op }) as Op));
    await put(...siblings); const before = await found(); assert.deepEqual(before.map(([key]) => key).toSorted(), ["courier.pickup-friday", "courier.pickup-monday"]);
    await put(...many(20, (i) => fact(`gone.${word(i)}`, `Monday ${word(i + 300)}`)), ...many(20, (i) => fact(`shut.${word(i)}`, `Monday ${word(i + 400)}`)));
    assert.notDeepEqual(await found(), before);
    await change("gone", { op: "retire" }); await change("shut", { op: "update", set: secret });
    now += 3_600_000;
    const fresh = await Akb.open(db, { clock });
    assert.deepEqual(await found(), before); assert.deepEqual(await found(fresh), before);
    // Brought back, they count again.
    await change("gone", { op: "update", set: { tags: ["back"] } }); const back = await found(); assert.notDeepEqual(back, before);
    assert.deepEqual(await found(await Akb.open(db, { clock })), back);
    await kb.close();
  });

  test("entries that end by themselves count while they last, in a running copy as in a fresh one", async () => {
    let now = Date.parse("2026-10-16T17:00:00Z");
    const db = await make(), clock = () => new Date(now += 1000), kb = await Akb.open(db, { clock }), said = async (k = kb) => { const w = await k.worklist(bot); return [w.may_compete, w.may_compete_total]; };
    const put = (...ops: Op[]) => kb.submit(olivia, { ops, reason: "r" });
    await put(...siblings);
    await put(...many(60, (i) => fact(`week.${word(i)}`, `Monday friday ${word(i + 200)}`, { valid: { to: new Date(now + 3_600_000).toISOString() } })), fact("ups.pickup-cutoff", "UPS pickup cutoff"), fact("ups.cutoff-pickup-time", "UPS pickup cutoff time", { valid: { from: new Date(now + 3_600_000).toISOString() } }));
    assert.deepEqual((await said())[1], 1); assert.match(JSON.stringify(await said()), /courier/);
    now += 7_200_000;
    const fresh = await Akb.open(db, { clock });
    assert.match(JSON.stringify(await said()), /ups/); assert.deepEqual((await said())[1], 1);
    assert.deepEqual(await said(), await said(fresh));
    await kb.close();
  });

  test("a lookalike is found behind hidden, ended and declared ones, and behind facts that say something else", async () => {
    const { kb, put, add } = await open(), same = orders(["ups", "pickup", "cutoff", "time"]), some = (from: number, n: number, more: object = {}) => same.slice(from, from + n).map((k) => fact(k, "UPS pickup cutoff time", more)), near = (more: object = {}) => some(23, 1, more)[0]!, clash = async (...ops: Op[]) => { let e: unknown; await assert.rejects(add(...ops), (x) => { e = x; return true; }); return rival(e); };
    await put(...some(0, 8, secret), fact("ups.pickup-cutoff", "UPS pickup cutoff"), ...many(200, (i) => fact(`${word(i)}.size`, word(i))));
    assert.deepEqual(await clash(near()), ["ups.pickup-cutoff@1"]);
    // Ended ones, once closer than what is left.
    await put(...some(8, 8)); await put(...same.slice(8, 16).map((key): Op => ({ op: "retire", key, base: 1 })));
    assert.deepEqual(await clash(near()), ["ups.pickup-cutoff@1"]);
    // Naming the first few that a refusal shows does not let the others by.
    await put(...some(16, 7));
    const first = await clash(near()); assert.equal(first.length, 5);
    const rest = await clash(near({ distinct_from: first })); assert.equal(rest.length, 3); assert.ok(!rest.some((x) => first.includes(x)));
    assert.equal((await add(near({ distinct_from: [...first, ...rest] }))).status, "published");
    // Two facts that agree on the value need to read less alike, whatever others of that name say.
    const says = (key: string, value: string) => fact(key, key.replaceAll(".", " "), { data: { value } });
    await put(...orders(["freezer", "limit", "alarm"]).map((k) => says(k, k)), says("fridge.freezer.limit", "minus 70"));
    assert.deepEqual(await clash(says("store.freezer.limit", "minus 70")), ["fridge.freezer.limit@1"]);
    await kb.close();
  });

  test("lists, changes, published changes and the public pages count only what the caller may see", async () => {
    const { kb, put, add } = await open(), since = await kb.head();
    for (let i = 0; i < 3; i++) await add(fact(`zoo.${word(i)}`, `Zoo ${word(i)}`));
    await put(fact("zoo.open", "Zoo opening", { audience: "public" }), fact("zoo.shut", "Zoo closing", { audience: "public" }));
    for (let i = 0; i < 101; i++) await put(fact(`aaa.${word(i)}`, `Zoo opening ${word(i)}`, secret));
    assert.deepEqual((await kb.list(web, { limit: 1 })).map((e) => e.key), ["zoo.open"]);
    const c = await kb.changes(web, { since, limit: 2 }); assert.deepEqual([c.changes.map((x) => x.key), c.more], [["zoo.open", "zoo.shut"], false]);
    assert.equal((await kb.published(bot, { limit: 3 })).length, 3);
    assert.deepEqual((await kb.search(web, "zoo opening", { limit: 1 })).map((e) => e.key), ["zoo.open"]);
    const ask = async (path: string) => (await akbPublic(kb)(new Request(`http://kb.test${path}`))).json() as Promise<{ entries?: { key: string }[]; next?: string | null; results?: { key: string }[] }>;
    assert.deepEqual(await ask("/browse?limit=2").then((r) => [r.entries!.map((e) => e.key), r.next]), [["zoo.open", "zoo.shut"], null]);
    assert.deepEqual((await ask("/search?q=zoo%20opening&limit=1")).results!.map((e) => e.key), ["zoo.open"]);
    await kb.close();
  });
});

test("old versions do not change how a search adds up its wordings and meanings", async () => {
  const embed = async (t: string[]) => t.map((s) => [/zephyr/i.test(s) ? 1 : 0, /old|^(zephyr|quartz)$/i.test(s) ? 0.2 : 0]), note = (key: string, title: string, body: string) => ({ op: "create", key, kind: "article", title, data: { summary: title, body } }) as Op;
  const good = [note("wind.good", "Zephyr quartz", "calm"), note("rock.close", "Quartz quartz", "quartz"), ...many(400, (i) => note(`rest.${word(i)}`, word(i), "calm"))], old = many(260, (i) => note(`gone.${word(i)}`, `Zephyr zephyr old ${word(i)}`, "zephyr"));
  for (const opts of [{}, { embedder: { model: "toy", embed } }]) {
    const kb = await Akb.open(sqlite(":memory:"), { clock: ticking(), ...opts }), put = (...ops: Op[]) => kb.submit(olivia, { ops, reason: "r" }), first = async () => { if ("embedder" in opts) while (await kb.embedPending()); return (await kb.search(bot, "zephyr", { also: ["quartz"], limit: 1 })).map((h) => h.key); };
    await put(...good);
    assert.deepEqual(await first(), ["wind.good"]);
    await put(...old); await put(...old.map((o): Op => ({ op: "retire", key: (o as { key: string }).key, base: 1 })));
    assert.deepEqual(await first(), ["wind.good"]);
    await kb.close();
  }
});

test("a search for pairs that stops early gives a running copy what it gives a fresh one", async () => {
  const db = sqlite(":memory:"), clock = ticking(), kb = await Akb.open(db, { clock }), put = (...ops: Op[]) => kb.submit(olivia, { ops, reason: "r" }), at = new Map<number, number>();
  const title = (i: number) => `Acme nitrile examination glove powder free textured blue disposable box hundred sterile latex medical grade ${word(i)}`, said = async (k = kb) => { const w = await k.worklist(bot); return [w.may_compete_at_least, w.may_compete_total, w.may_compete]; };
  await put(...many(520, (i) => fact(`glove.${word(i)}`, title(i))), ...many(4000, (i) => fact(`${word(i + 1000)}.size`, word(i + 1000))));
  let seed = 7; const next = (n: number) => (seed = seed * 48271 % 2147483647) % n;
  for (let round = 0; round < 3; round++) {
    await kb.worklist(bot);
    for (let i = 0; i < 60; i++) { const n = next(520), base = at.get(n) ?? 1; await put({ op: "update", key: `glove.${word(n)}`, base, set: next(4) ? { data: { value: i } } : { title: title(n + 5000) } }); at.set(n, base + 1); }
    const running = await said(); assert.equal(running[0], true);
    assert.deepEqual(running, await said(await Akb.open(db, { clock })));
  }
  await kb.close();
});

test("a title that puts its words in another order gives a running copy what it gives a fresh one", async () => {
  const db = sqlite(":memory:"), clock = ticking(), kb = await Akb.open(db, { clock }), put = (...ops: Op[]) => kb.submit(olivia, { ops, reason: "r" }), said = async (k = kb) => { const w = await k.worklist(bot); return [w.may_compete_at_least, w.may_compete_total, w.may_compete]; };
  const words = "Acme nitrile examination glove powder free textured blue disposable box hundred", note = (key: string, title: string) => ({ op: "create", key, kind: "article", title, data: { body: "x" } }) as Op;
  await put(...many(700, (i) => note(`glove.${word(i)}`, `${words} ${word(i)}`)), ...many(10_000, (i) => note(`note.${word(i + 1000)}`, `${word(i + 20_000)} ${word(i + 40_000)}`)));
  assert.equal((await said())[0], true);
  for (let i = 0; i < 3; i++) {
    await put({ op: "update", key: `glove.${word(i)}`, base: 1, set: { title: `${word(i)} ${words}` } });
    assert.deepEqual(await said(), await said(await Akb.open(db, { clock })));
  }
  await kb.close();
});

test("entries that fit a question equally well are given in one order, whichever was loaded first", async () => {
  const embedder = { model: "toy", embed: async (t: string[]) => t.map(() => [1, 0]) }, said = [];
  for (const keys of [["a", "b", "c"], ["c", "b", "a"]]) {
    const kb = await Akb.open(sqlite(":memory:"), { clock: ticking(), embedder });
    for (const k of keys) await kb.submit(olivia, { ops: [{ op: "create", key: `depot.${k}`, kind: "article", title: "Depot hours", data: { summary: "Depot", body: `${k}${k}` } }], reason: "r" });
    while (await kb.embedPending());
    said.push((await kb.search(bot, "depot hours")).map((h) => [h.key, h.score]));
    await kb.close();
  }
  assert.equal(said[0]!.length, 3); assert.deepEqual(said[0], said[1]);
});

test("two entries that were each updated hundreds of times are still one pair", async () => {
  const kb = await Akb.open(sqlite(":memory:"), { clock: ticking() }), put = (...ops: Op[]) => kb.submit(olivia, { ops, reason: "r" }), twins = ["ups.pickup-cutoff", "ups.cutoff-pickup-time"];
  await put(...twins.map((k) => fact(k, "UPS pickup cutoff")));
  // Enough versions that comparing them all would reach the most pairs the kernel keeps.
  for (let i = 1; i < 330; i++) await put(...twins.map((key): Op => ({ op: "update", key, base: i, set: { data: { value: `${key} ${i}` } } })));
  await put(fact("fedex.ground-cutoff", "FedEx ground cutoff"), fact("fedex.cutoff-ground-time", "FedEx ground cutoff time"));
  assert.deepEqual((await kb.worklist(bot)).may_compete.map((p) => p.entries), [["fedex.cutoff-ground-time@1", "fedex.ground-cutoff@1"], ["ups.cutoff-pickup-time@330", "ups.pickup-cutoff@330"]]);
  await kb.close();
});
