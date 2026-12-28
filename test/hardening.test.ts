// Ways around the rules that a review of 0.2.0 found, each kept shut by a test. Every one runs on every database.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { describe, test } from "node:test";
import Database from "better-sqlite3";
import { Akb, AkbError, Schema, akbTools, betterSqlite3, exportBundle, importBundle, openAkb, sqlite, type Actor, type Op, type SchemaFile } from "../src/index.ts";
import type { Driver } from "../src/driver.ts";
import { canonical, sha256 } from "../src/util.ts";
import { akbPublic } from "../src/public.ts";
import { DRIVERS, tmp } from "./drivers.ts";

const all = ["main", "user:*", "agent:*", "project:*", "market:*"];
const person = (id: string, ...roles: string[]): Actor => ({ id, kind: "human", roles, audience: "restricted", spaces: all });
const olivia = person("olivia", "owner"), omar = person("omar", "owner"), ona = person("ona", "owner"), ed = person("ed", "editor");
const bot: Actor = { id: "bot", kind: "agent", audience: "internal", spaces: ["agent:bot", "main"] }, visitor: Actor = { id: "web", kind: "agent", audience: "public" };
const fact = (key: string, value: unknown, more: object = {}) => ({ op: "create", key, kind: "fact", title: key.replace(/[._-]/g, " "), data: { value }, ...more }) as Op;
const change = (key: string, base: number, set: object, more: object = {}) => ({ op: "update", key, base, set, ...more }) as Op;
const project = (more: object = {}): SchemaFile => ({ akb: "1.0", name: "shop", version: "1.0.0", extends: "akb-core", ...more });
const refusal = async (p: Promise<unknown>): Promise<AkbError> => { try { await p; } catch (e) { assert.ok(e instanceof AkbError, String((e as Error).stack)); return e; } throw new assert.AssertionError({ message: "expected a refusal" }); };
const fails = async (code: string, p: Promise<unknown>) => { const e = await refusal(p); assert.equal(e.code, code, e.message); return e; };
const value = async (kb: Akb<any>, who: Actor, key: string, opts = {}) => (await kb.get(who, key, opts))?.data.value;
/** Does something else right before the first change set is sent. */
const meanwhile = async <T>(kb: Akb<any>, first: () => Promise<unknown>, send: () => Promise<T>): Promise<T> => {
  const own = kb._submitAll.bind(kb); let met = false;
  Object.assign(kb, { _submitAll: async (...a: Parameters<typeof own>) => { if (!met) { met = true; await first(); } return own(...a); } });
  try { return await send(); } finally { delete (kb as unknown as Record<string, unknown>)._submitAll; }
};
const later = "2099-06-01", end = "2099-07-01";
/** What a version that did not check audiences wrote when it adopted a schema. */
const adoptedThen = (driver: Driver, file: SchemaFile, ...more: string[]) => driver.write(async (db) => {
  const [last] = await db.all("SELECT seq, hash FROM akb_event ORDER BY seq DESC LIMIT 1"), [s] = await db.all("SELECT seq, body FROM akb_schema ORDER BY seq DESC LIMIT 1"), { digest, source } = new Schema(file, true), body = JSON.stringify(source);
  const seq = last!.seq + 1, prev = last!.hash, at = "2026-12-01T10:30:00.000Z", details = canonical({ digest, name: source.name, version: source.version, rules: sha256(body), replaced: sha256(s!.body) });
  await db.all("INSERT INTO akb_schema (seq, digest, body, at) VALUES (?,?,?,?)", [s!.seq + 1, digest, body, at]);
  await db.all("INSERT INTO akb_event (seq, at, actor_id, actor_kind, action, object_id, details, prev_hash, hash) VALUES (?,?,'olivia','human','schema.changed',NULL,?,?,?)", [seq, at, details, prev, sha256(prev + canonical({ seq, at, actor: "olivia", kind: "human", action: "schema.changed", object: null, details }))]);
  for (const q of more) await db.all(q);
});

/** A store as an old version left it after adopting such a schema: a public page embeds a fact that only internal readers may see. */
const wideStore = async (driver: Driver, file: SchemaFile) => {
  const kb = await Akb.open<any>(driver, { schema: project() }), put = (...ops: Op[]) => kb.submit(olivia, { ops, reason: "test" });
  await put(fact("a.one", 1), fact("a.pub", 1)); await put(change("a.pub", 1, { audience: "public", data: { value: 2 } }), { op: "create", kind: "article", key: "a.page", title: "Page", audience: "public", data: { body: "It is {{a.pub}}." } } as Op);
  await adoptedThen(driver, file, "UPDATE akb_publication SET retired_seq=3 WHERE retired_seq IS NULL AND entry_id=(SELECT id FROM akb_entry WHERE key='a.pub')", "INSERT INTO akb_publication (id, entry_id, revision_id, layer, valid_from, valid_to, published_seq) SELECT 'x', entry_id, id, layer, valid_from, valid_to, 3 FROM akb_revision WHERE rev=1 AND entry_id=(SELECT id FROM akb_entry WHERE key='a.pub')");
  return { driver, kb };
};
const CORE_READS = { public: ["public"], internal: ["internal", "public"], restricted: ["internal", "public", "restricted"] };
/** What each core audience reads of the core. */
const coreReads = (s: Schema) => Object.fromEntries(Object.keys(CORE_READS).map((a) => [a, [...s.readable(a)].filter((x) => x in CORE_READS).sort()]));
/** Does to the file what the warning says, word for word. */
const obey = (file: SchemaFile, words: string): SchemaFile => {
  const audiences = structuredClone(file.audiences!);
  for (const [, by, a, put] of words.matchAll(/take (\S+) out of audiences\.(\w+)\.includes(?: and put (\w+) in)?/g)) audiences[a!]!.includes = [...audiences[a!]!.includes!.filter((i) => i !== by), ...(put && !audiences[a!]!.includes!.includes(put) ? [put] : [])];
  return { ...file, version: "1.0.1", audiences };
};

test("every link that lets a core audience read more is cut and named, and no other", () => {
  const links = [["public", "internal"], ["public", "restricted"], ["internal", "restricted"]] as const;
  // Each link is absent, direct, through one or two new audiences, or through one that is also the only way to what the core gives.
  for (let n = 1; n < 5 ** 3; n++) {
    const audiences: Record<string, { includes: string[] }> = { public: { includes: [] }, internal: { includes: ["public"] } }, faults: string[] = [];
    links.forEach(([a, to], i) => {
      const way = Math.floor(n / 5 ** i) % 5, by = way === 1 ? to : `via${i}`; if (!way) return;
      if (way === 4 && a === "internal") audiences[a]!.includes = [];
      audiences[a]!.includes.push(by); faults.push(`${by} ${a}`);
      if (way > 1) audiences[by] = { includes: way === 3 ? [`far${i}`] : way === 4 ? ["public", to] : [to] };
      if (way === 3) audiences[`far${i}`] = { includes: [to] };
    });
    const file = project({ audiences }), held = new Schema(file, true), about = JSON.stringify(audiences);
    assert.throws(() => new Schema(file), { code: "INVALID_SCHEMA" }, about); assert.deepEqual(coreReads(held), CORE_READS, about);
    assert.deepEqual([...held.narrowed!.matchAll(/take (\S+) out of audiences\.(\w+)/g)].map((m) => `${m[1]} ${m[2]}`).sort(), faults.sort(), about);
    const right = new Schema(obey(file, held.narrowed!)); assert.equal(right.narrowed, undefined); assert.deepEqual(coreReads(right), CORE_READS, about);
  }
});

test("the command line corrects a store with such a schema, also when others must approve", async () => {
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  for (const { audiences, ...more } of [{ audiences: { public: { includes: ["restricted"] } } }, { audiences: { public: { includes: ["guest"] }, guest: { includes: ["restricted"] } }, approval: "team" }]) {
    const d = tmp(), file = project({ audiences, ...more }), run = (user: string, ...a: string[]) => JSON.parse(execFileSync(process.execPath, ["--no-warnings", cli, ...a], { cwd: d, encoding: "utf8", env: { ...process.env, USER: user } }));
    const { kb } = await wideStore(sqlite(join(d, "akb.db")), file), words = (await Akb.open<any>(sqlite(join(d, "akb.db")))).schema.narrowed!; await kb.close();
    const reads = () => ["public", "internal", "restricted"].map((a) => run("olivia", "list", "--audience", a).map((e: { key: string }) => e.key).join(" ")), all = "a.one a.page a.pub";
    assert.deepEqual(reads(), ["a.page", all, all]);
    writeFileSync(join(d, "right.json"), JSON.stringify(obey(file, words))); assert.throws(() => run("olivia", "schema", "apply", "right.json"), /a\.page/);
    writeFileSync(join(d, "page.json"), JSON.stringify({ reason: "Not for everyone", ops: [change("a.page", 1, { data: { body: "Ask us." } })] })); run("olivia", "submit", "page.json");
    const asked = run("olivia", "schema", "apply", "right.json"); assert.deepEqual(reads(), ["a.page", all, all]);
    if ("approval" in more) { assert.equal(asked.status, "pending"); assert.throws(() => run("olivia", "approve", asked.id)); assert.equal(run("omar", "approve", asked.id).status, "pending"); assert.equal(run("ona", "approve", asked.id).status, "published"); }
    else assert.equal(asked.status, "published");
    assert.deepEqual(reads(), ["a.page", all, all]); const done = await Akb.open<any>(sqlite(join(d, "akb.db"))); assert.equal(done.schema.narrowed, undefined); assert.equal(done.schema.source.version, "1.0.1"); await done.close();
  }
});

for (const [name, make] of Object.entries(DRIVERS)) describe(name, () => {
  const open = async (schema?: SchemaFile, clock?: () => Date) => Akb.open<any>(await make(), { ...(schema ? { schema } : {}), ...(clock ? { clock } : {}) });
  const as = (kb: Akb<any>, who: Actor) => (...ops: Op[]) => kb.submit(who, { ops, reason: "test", evidence: [{ type: "document", ref: "memo" }] });

  test("a checkpoint tells a store that moved on from an older copy and from a fork", async () => {
    const kb = await open(); assert.equal(await kb.checkpoint(), null);
    await as(kb, olivia)(fact("a.first", 1)); const backup = await kb.rehearse(), first = (await kb.checkpoint())!;
    assert.deepEqual([await kb.compare(first), await backup.compare(first)], ["held", "held"]);
    await as(kb, olivia)(fact("a.second", 2)); const second = (await kb.checkpoint())!;
    assert.equal(second.seq, first.seq + 1); assert.ok(second.at >= first.at);
    assert.deepEqual([await kb.compare(first), await kb.compare(second), await backup.compare(second)], ["held", "held", "older"]);
    await as(backup, olivia)(fact("a.other", 3));
    assert.deepEqual([await backup.compare(second), await kb.compare((await backup.checkpoint())!), await backup.compare(first)], ["forked", "forked", "held"]);
    for (const bad of [null, {}, { seq: 0, hash: "x" }, { seq: "1", hash: first.hash }, { seq: 1 }]) await fails("INVALID", kb.compare(bad as any));
    await backup.close(); await kb.close();
  });

  test("only setSchema can carry a schema, and malformed changes are refused before anything runs", async () => {
    const kb = await open(project({ approval: "team" })), digest = kb.schema.digest;
    await as(kb, olivia)(fact("returns.window", 30));
    for (const who of [bot, ed, olivia]) await fails("INVALID", as(kb, who)({ op: "schema", key: "returns.window", base: digest, schema: project({ version: "6.6.6" }) } as any));
    assert.equal(kb.schema.digest, digest);
    const bad: any[] = [{ op: "update", key: "returns.window", base: 1 }, { ...fact("a.b", 1), title: 5 }, { ...fact("a.b", 1), tags: [null] }, { op: "drop", key: "a.b" }, { ...fact("a.b", "x\0y") }, { ...fact("a.b", 1), title: "t".repeat(501) }, { ...fact("a.b", "x".repeat(1_000_001)) }, { op: "retire", key: "returns.window", base: 99999999999 }, null];
    for (const op of bad) await fails("INVALID", as(kb, olivia)(op));
    await fails("INVALID", kb.submit(olivia, { reason: "r", ops: [JSON.parse('{"op":"create","key":"a.b","kind":"fact","title":"x","data":{"value":1,"__proto__":{"value":2}}}')] }));
    await fails("INVALID", kb.submit(olivia, { reason: "r", ops: [{ op: "create", key: "a.b", kind: "fact", title: "x", data: { value: 1, "a\0b": 2 } }] } as any));
    for (const kind of ["constructor", "__proto__", "toString"]) await fails("INVALID", as(kb, olivia)({ ...fact("a.b", 1), kind } as any));
    for (const t of akbTools(kb, bot, { tools: "full" }).filter((t) => ["akb_get", "akb_history", "akb_check", "akb_signal"].includes(t.name))) for (const key of ["a\0b", "a.b@99999999999"]) await t.execute({ key, note: key, kind: "gap", citations: [key], reference: "r" });
    await kb.close();
  });

  test("a temporary version cannot be used to slip past the rules for the standing one", async () => {
    const kb = await open(), put = as(kb, olivia), agent = as(kb, bot);
    await put(fact("returns.window", 30, { audience: "public" }), fact("deal.price", "SECRET", { audience: "restricted" }));
    await put(change("returns.window", 1, { audience: "internal", data: { value: 99 } }, { override: true, valid: { from: later, to: end } }), change("deal.price", 1, { audience: "internal", data: { value: "hidden" } }, { override: true, valid: { from: later, to: end } }));
    for (const base of [1, 2]) assert.equal((await agent(change("returns.window", base, { data: { value: 7 } }))).status, "pending");
    assert.equal((await agent({ op: "retire", key: "returns.window", base: 2 })).status, "pending");
    // Hiding a public answer behind an internal one needs a person too.
    assert.equal((await agent(change("returns.window", 2, { audience: "internal" }, { override: true, valid: { from: "2099-08-01", to: "2099-09-01" } }))).status, "pending");
    assert.equal(await value(kb, visitor, "returns.window"), 30);
    for (const base of [1, 2]) await fails("NOT_FOUND", agent(change("deal.price", base, { audience: "internal" })));
    await kb.close();
  });

  test("an edit without dates changes what applies now and leaves what is scheduled", async () => {
    let now = new Date("2030-01-01T00:00:00Z");
    const kb = await open(undefined, () => now), put = as(kb, olivia), at = (d: string) => value(kb, olivia, "returns.window", { at: d });
    await put(fact("returns.window", 30));
    await put(change("returns.window", 1, { data: { value: 45 } }, { valid: { from: "2030-06-01", to: "2030-07-01" } }));
    assert.equal((await kb.as(bot).learn({ key: "returns.window", value: 31, source: "memo" })).status, "published");
    assert.deepEqual([await at("2029-12-31"), await at("2030-01-02"), await at("2030-06-15"), await at("2030-08-01")], [30, 31, 45, 31]);
    // The revision `get` returns is always good enough to edit it. Replacing something unseen is not.
    const e = (await kb.get(bot, "returns.window"))!;
    await fails("STALE_BASE", as(kb, bot)(change("returns.window", 1, { data: { value: 5 } })));
    await as(kb, bot)(change("returns.window", e.rev, { data: { value: 32 } }));
    const stale = await fails("STALE_BASE", as(kb, bot)({ op: "retire", key: "returns.window", base: 2 }));
    assert.equal((stale.detail as any).current, 4);
    // `correct` fixes every stretch the version covered.
    await put(change("returns.window", 4, { data: { value: 33 } }, { correct: true }));
    assert.deepEqual([await at("2030-01-02"), await at("2030-06-15"), await at("2030-08-01")], [33, 45, 33]);
    // Something that has already ended can be learned again.
    await put(fact("promo.code", "SNOW", { valid: { to: "2030-02-01" } }));
    now = new Date("2030-03-01T00:00:00Z");
    assert.equal((await kb.as(bot).learn({ key: "promo.code", value: "SPRING", source: "memo" })).status, "published");
    assert.equal(await value(kb, bot, "promo.code"), "SPRING");
    assert.deepEqual(await kb.verifyIntegrity(), []);
    await kb.close();
  });

  test("an edit with dates does not undo an end that was set after its author read the entry", async () => {
    let now = "2026-03-01T09:00:00.000Z";
    const kb = await open(undefined, () => new Date(now)), put = as(kb, olivia), july = "2026-07-01T00:00:00.000Z", see = (key: string, opts = {}) => kb.get(olivia, key, opts);
    await put(fact("promo.fee", 5), fact("parcel.weight", 5), fact("opening.hours", 5));
    const read = (await see("promo.fee"))!, late = (key: string, more: object = {}) => change(key, 1, { data: { value: 6 } }, { valid: { to: july }, ...more });
    now = "2026-03-01T10:00:00.000Z"; await put({ op: "retire", key: "promo.fee", base: 1 }, { op: "retire", key: "parcel.weight", base: 1 }, { op: "retire", key: "opening.hours", base: 1, from: july });
    now = "2026-03-01T11:00:00.000Z";
    // Ending an entry makes no revision, so the base alone cannot tell what its author knew: this one stands again, which may be what they want.
    await put(late("parcel.weight")); assert.equal(await value(kb, olivia, "parcel.weight"), 6);
    // Whoever says for which period they read it is refused once that has changed.
    const e = await fails("STALE_BASE", put(late("promo.fee", { read: read.valid }))); assert.deepEqual(e.detail, { current: 1 }); assert.equal(await see("promo.fee"), null);
    for (const bad of [{ from: null }, {}, { from: null, to: null, at: july }]) await fails("INVALID", put(late("promo.fee", { read: bad })));
    // Whoever knows of the end can still bring it back.
    const ended = (await see("promo.fee", { at: "2026-03-01T09:30:00.000Z" }))!; assert.equal(ended.valid.to, "2026-03-01T10:00:00.000Z");
    const sent = { reason: "Back until July", idempotency_key: "back", ops: [late("promo.fee", { read: ended.valid })] }, back = await kb.submit(olivia, sent);
    assert.deepEqual([back.status, await value(kb, olivia, "promo.fee")], ["published", 6]);
    // Sent again after the period changed once more, it is still the same change.
    now = "2026-03-01T12:00:00.000Z"; await put({ op: "retire", key: "promo.fee", base: 2 });
    const again = await kb.submit(olivia, sent); assert.deepEqual([again.id, again.repeated, await see("promo.fee")], [back.id, true, null]);
    // Without dates the end stays, asked for or not.
    const planned = (await see("opening.hours"))!; assert.equal(planned.valid.to, july);
    await fails("STALE_BASE", put(change("opening.hours", 1, { data: { value: 7 } }, { read: { from: null, to: null } })));
    await put(change("opening.hours", 1, { data: { value: 7 } }, { read: planned.valid })); await put(change("opening.hours", 2, { data: { value: 8 } }));
    const { data, valid } = (await see("opening.hours"))!; assert.deepEqual([data.value, valid.to], [8, july]);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  const spring = "2026-03-01T09:00:00.000Z", june = "2026-06-01T00:00:00.000Z", july = "2026-07-01T00:00:00.000Z", autumn = "2026-09-01T00:00:00.000Z", december = "2026-12-01T00:00:00.000Z", always = { from: null, to: null }, forAll = { audience: "public" }, six = { data: { value: 6 } };

  // None of the tests called "comes back" says what was read, so a release that does not know of that can run them too.
  const april = "2026-04-01T00:00:00.000Z", late = "2026-07-10T00:00:00.000Z", bounded = { ...forAll, valid: { to: july } };
  for (const [what, made, dates, ended, approved] of [
    ["with dates, of an entry that was ended meanwhile", forAll, { valid: { to: december } }, april, june], ["without dates, of an entry that was ended meanwhile", forAll, {}, april, june],
    ["without dates, once the end it was to have has passed as well", bounded, {}, april, late], ["without dates, of an entry that ran out by itself", bounded, {}, undefined, late],
  ] as const) test(`nothing comes back by approving an edit ${what}`, async () => {
    let now: string = spring; const kb = await open(undefined, () => new Date(now)), put = as(kb, olivia);
    await put(fact("promo.fee", 5, made)); const sent = await as(kb, bot)(change("promo.fee", 1, six, dates)); assert.equal(sent.status, "pending");
    if (ended) { now = ended; await put({ op: "retire", key: "promo.fee", base: 1 }); }
    now = approved; assert.equal(await kb.get(visitor, "promo.fee"), null);
    const r = await kb.review(omar, sent.id, "approve"); assert.equal(await value(kb, visitor, "promo.fee"), undefined, "the ended entry stands again");
    assert.equal(r.status, "stale"); assert.match(r.why!, /^promo\.fee /); assert.deepEqual((await kb.worklist(bot)).stale_changes.map((x) => x.id), [sent.id]);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("an entry that had ended before the edit was sent comes back when that is approved", async () => {
    let now: string = spring; const kb = await open(undefined, () => new Date(now)), put = as(kb, olivia), agent = as(kb, bot);
    await put(fact("promo.fee", 5, forAll), fact("gift.wrapping", 5, forAll)); now = april; await put({ op: "retire", key: "promo.fee", base: 1 }, { op: "retire", key: "gift.wrapping", base: 1 });
    now = june; const dated = await agent(change("promo.fee", 1, six, { valid: { to: december } })), undated = await agent(change("gift.wrapping", 1, six)); assert.deepEqual([dated.status, undated.status], ["pending", "pending"]);
    now = late; for (const { id } of [dated, undated]) assert.equal((await kb.review(omar, id, "approve")).status, "published");
    // From the approval on, and without dates also without an end.
    assert.deepEqual((await kb.get(visitor, "promo.fee"))!.valid, { from: late, to: december }); assert.deepEqual((await kb.get(visitor, "gift.wrapping"))!.valid, { from: late, to: null });
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("a waiting edit that ends before a new end passes, unless its author gave the period that was read", async () => {
    let now = spring; const kb = await open(undefined, () => new Date(now)), put = as(kb, olivia), agent = as(kb, bot), until = { valid: { to: july } };
    await put(fact("opening.hours", 5, forAll), fact("refund.limit", 5, forAll)); const within = await agent(change("opening.hours", 1, six, until)), strict = await agent(change("refund.limit", 1, six, { ...until, read: always }));
    now = april; await put({ op: "retire", key: "opening.hours", base: 1, from: december }, { op: "retire", key: "refund.limit", base: 1, from: december }); now = june;
    assert.equal((await kb.review(omar, within.id, "approve")).status, "published"); const at = async (day?: string) => value(kb, visitor, "opening.hours", day ? { at: day } : {}); assert.deepEqual([await at(), await at("2026-08-01"), await at("2027-01-01")], [6, 5, undefined]);
    assert.equal((await kb.review(omar, strict.id, "approve")).status, "stale"); assert.equal(await value(kb, visitor, "refund.limit"), 5);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("a replacement that waited does not answer for an entry that was ended meanwhile", async () => {
    let now = spring; const kb = await open(undefined, () => new Date(now)), put = as(kb, olivia);
    await put(fact("pickup.time", 5, forAll), fact("parcel.size", 5, forAll));
    const replace = (key: string, old: string) => as(kb, bot)({ ...fact(key, 7, forAll), op: "supersede", replaces: [{ key: old, base: 1 }] } as Op);
    const first = await replace("collection.hour", "pickup.time"), untouched = await replace("box.limit", "parcel.size"); assert.deepEqual([first.status, untouched.status], ["pending", "pending"]);
    now = "2026-03-01T10:00:00.000Z"; await put({ op: "retire", key: "pickup.time", base: 1 }); now = "2026-03-01T11:00:00.000Z";
    const r = await kb.review(omar, first.id, "approve"); assert.equal(r.status, "stale"); assert.match(r.why!, /^pickup\.time no longer applies/);
    for (const key of ["pickup.time", "collection.hour"]) assert.equal(await kb.get(visitor, key), null);
    assert.equal((await kb.review(omar, untouched.id, "approve")).status, "published"); assert.equal(await value(kb, visitor, "parcel.size"), 7);
    // Sent once it had ended, it is meant.
    const again = await replace("collection.hour", "pickup.time"); assert.equal((await kb.review(omar, again.id, "approve")).status, "published"); assert.equal(await value(kb, visitor, "pickup.time"), 7);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("a period that was read counts for every kind of edit", async () => {
    let now = spring; const kb = await open(undefined, () => new Date(now)), put = as(kb, olivia), see = async (key: string, at?: string) => (await kb.get(olivia, key, at ? { at } : {}))!, end = (key: string, base = 1, from?: string): Op => ({ op: "retire", key, base, ...(from ? { from } : {}) });
    await put(...["plain.fee", "right.price", "swap.rate", "sale.discount", "tax.share"].map((k) => fact(k, 5)), fact("winter.hours", 5, { valid: { from: july } }));
    await put(change("sale.discount", 1, { data: { value: 4 } }, { override: true, valid: { from: june, to: july } }), change("tax.share", 1, { data: { value: 4 } }, { valid: { from: july } }));
    const planned = (await see("tax.share", july)).valid, standing = (await see("tax.share")).valid; assert.deepEqual([planned, standing], [{ from: july, to: null }, { from: null, to: july }]);
    now = "2026-03-01T10:00:00.000Z"; await put(end("plain.fee"), end("right.price"), end("winter.hours"), end("tax.share", 2, autumn)); now = "2026-03-01T11:00:00.000Z";
    // Without dates an edit brings an entry back as well, from now on.
    await fails("STALE_BASE", put(change("plain.fee", 1, six, { read: always }))); await put(change("plain.fee", 1, six)); assert.equal(await value(kb, olivia, "plain.fee"), 6);
    await fails("STALE_BASE", put(change("right.price", 1, six, { correct: true, valid: { to: july }, read: always })));
    await put(change("right.price", 1, six, { correct: true, read: { from: null, to: "2026-03-01T10:00:00.000Z" } })); assert.equal(await see("right.price"), null); assert.equal((await see("right.price", spring)).data.value, 6);
    // One that ended before it ever applied has no period left, so nothing given in `read` can be right.
    const back = { valid: { from: july } }; for (const read of [always, { from: july, to: null }]) await fails("STALE_BASE", put(change("winter.hours", 1, six, { ...back, read })));
    await put(change("winter.hours", 1, six, back)); assert.equal((await see("winter.hours", autumn)).data.value, 6);
    // Scheduled.
    await fails("STALE_BASE", put(change("tax.share", 2, six, { ...back, read: planned }))); await put(change("tax.share", 2, six, { valid: { from: july, to: autumn }, read: { from: july, to: autumn } }));
    await put(change("tax.share", 1, { data: { value: 3 } }, { read: standing })); assert.deepEqual([(await see("tax.share")).data.value, (await see("tax.share", july)).data.value, await see("tax.share", "2026-10-01")], [3, 6, null]);
    // One change set is judged by how things stood before it.
    await put(end("swap.rate"), change("swap.rate", 1, six, { valid: { to: july }, read: always })); assert.deepEqual([(await see("swap.rate")).data.value, await see("swap.rate", autumn)], [6, null]);
    // Temporary.
    now = "2026-06-10T00:00:00.000Z"; const { rev, valid } = await see("sale.discount"), short = "2026-06-20T00:00:00.000Z"; assert.deepEqual([rev, valid], [2, { from: june, to: july }]);
    await put(end("sale.discount", 2, short)); const longer = (read: object) => put(change("sale.discount", 2, six, { override: true, valid: { to: july }, read }));
    await fails("STALE_BASE", longer(valid)); await longer({ from: june, to: short }); assert.equal((await see("sale.discount", "2026-06-25")).data.value, 6);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("an edit without dates that waited applies for no time the entry did not have when it was sent", async () => {
    let now = spring; const kb = await open(undefined, () => new Date(now)), put = as(kb, olivia), reads = (key: string, at?: string) => kb.get(visitor, key, at ? { at } : {});
    await put(...["kept.fee", "longer.fee", "mixed.fee", "later.fee"].map((k) => fact(k, 5, bounded)), fact("undone.fee", 5, forAll));
    const early = await put({ op: "retire", key: "undone.fee", base: 1, from: july });
    const wait = async (key: string, ...more: object[]) => { const r = await as(kb, bot)(...(more.length ? more : [{}]).map((m) => change(key, 1, six, m))); assert.equal(r.status, "pending", key); return r.id; };
    const kept = await wait("kept.fee"), longer = await wait("longer.fee", { valid: { to: december } }), mixed = await wait("mixed.fee", { valid: { to: december } }, {}), undone = await wait("undone.fee");
    // An end that the change itself sets for later does not make up for the one that has passed.
    const both = await as(kb, bot)({ op: "retire", key: "later.fee", base: 1, from: autumn }, change("later.fee", 1, six)); assert.equal(both.status, "pending");
    now = april; await kb.undo(olivia, early.id, "no end after all");
    const approve = async (id: string) => (await kb.review(omar, id, "approve")).status;
    now = "2026-05-01T00:00:00.000Z"; assert.equal(await approve(kept), "published"); assert.deepEqual([(await reads("kept.fee"))!.valid.to, await reads("kept.fee", "2026-08-01")], [july, null]);
    assert.equal(await approve(undone), "stale"); assert.deepEqual([(await reads("undone.fee"))!.data.value, (await reads("undone.fee"))!.valid.to], [5, null]);
    now = late; assert.equal(await approve(both.id), "stale"); assert.equal(await reads("later.fee"), null);
    // Dates say what is meant, for the parts that come after them as well.
    for (const [id, key] of [[longer, "longer.fee"], [mixed, "mixed.fee"]] as const) { assert.equal(await approve(id), "published", key); const e = (await reads(key))!; assert.deepEqual([e.data.value, e.valid.to], [6, december], key); }
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("an undo while a change waits counts as what it leaves", async () => {
    let now = spring; const kb = await open(undefined, () => new Date(now)), put = as(kb, olivia), wait = async (key: string) => (await as(kb, bot)(change(key, 1, six, { valid: { to: july } }))).id;
    await put(fact("promo.fee", 5, forAll)); const made = await put(fact("parcel.weight", 5, forAll));
    const kept = await wait("promo.fee"), gone = await wait("parcel.weight");
    now = "2026-03-01T10:00:00.000Z"; const ended = await put({ op: "retire", key: "promo.fee", base: 1 });
    now = "2026-03-01T11:00:00.000Z"; await kb.undo(olivia, ended.id, "still valid"); await kb.undo(olivia, made.id, "wrong");
    now = "2026-03-01T12:00:00.000Z"; assert.equal((await kb.review(omar, kept, "approve")).status, "published"); assert.equal((await kb.review(omar, gone, "approve")).status, "stale");
    assert.deepEqual([await value(kb, visitor, "promo.fee"), await kb.get(visitor, "parcel.weight")], [6, null]); assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("neither a guessed period nor the reason of a stale change tells of a version its author may not read", async () => {
    let now = spring; const kb = await open(undefined, () => new Date(now)), put = as(kb, olivia), agent = as(kb, bot), hush = { audience: "restricted", ...six };
    await put(fact("route.cost", 5, forAll), fact("fuel.cost", 5, forAll), fact("toll.cost", 5, forAll), fact("vault.cost", 5, { audience: "restricted" }), fact("dock.cost", 5, { ...forAll, valid: { to: "2030-01-01" } }));
    const plan = await put(change("dock.cost", 1, hush, { override: true, valid: { from: later, to: end } }));
    await put(change("fuel.cost", 1, hush, { override: true, valid: { from: later, to: end } }), change("toll.cost", 1, hush, { valid: { from: later } }));
    const said = async (key: string, base: number, read: object) => { const e = await refusal(agent(change(key, base, six, { read }))); return JSON.stringify([e.code, e.message, e.detail]).replaceAll(key, "K"); };
    for (const [key, base, right, wrong] of [["vault.cost", 1, always, { from: null, to: end }], ["fuel.cost", 2, { from: later, to: end }, { from: later, to: july }], ["toll.cost", 2, { from: later, to: null }, { from: later, to: end }]] as const)
      assert.equal(await said(key, base, right), await said(key, base, wrong), key);
    // Nor does a wrong period of what they may read, beside an entry with nothing hidden.
    assert.equal(await said("fuel.cost", 1, { from: null, to: july }), await said("route.cost", 1, { from: null, to: july }));
    const wait = async (key: string, valid: object) => { const r = await agent(change(key, 1, six, { valid })); assert.equal(r.status, "pending", key); return r.id; }, why = async (id: string, key: string) => { const r = await kb.review(omar, id, "approve"); assert.equal(r.status, "stale", key); return r.why!.replaceAll(key, "K"); };
    const fuel = await wait("fuel.cost", { to: july }), route = await wait("route.cost", { to: july }), dock = await wait("dock.cost", { from: "2031-01-01" });
    now = "2026-03-01T10:00:00.000Z"; await put({ op: "retire", key: "fuel.cost", base: 2 }, { op: "retire", key: "route.cost", base: 1 }); await kb.undo(olivia, plan.id, "no"); now = "2026-03-01T11:00:00.000Z";
    assert.equal(await why(fuel, "fuel.cost"), await why(route, "route.cost"));
    const told = (await kb.worklist(bot)).stale_changes.map((s) => s.why!.replace(/fuel\.cost|route\.cost/g, "K")); assert.equal(told.length, 2); assert.equal(told[0], told[1]);
    // What went away was never theirs to know of, so it does not stop them.
    assert.equal((await kb.review(omar, dock, "approve")).status, "published");
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("what two add to the same entry at the same moment both stays", async () => {
    const kb = await open(), bob: Actor = { ...bot, id: "bob", spaces: ["main"] }, valid = { from: "2097-01-01", to: "2098-01-01" }, source = "document:memo";
    const nouns = ["pallet", "carton", "drum", "crate", "barrel", "sack", "roll", "tube", "bucket", "ladder", "tarp", "trolley", "hammer", "cone", "rope", "fence", "valve", "ramp", "winch", "anvil"];
    const learn = (when?: typeof valid) => (who: Actor, key: string, words: string): Promise<unknown> => kb.as(who).learn({ key, phrasings: [words], valid: when, source }), write = (when?: typeof valid) => (who: Actor, key: string, words: string, replaces?: string[]): Promise<unknown> => kb.as(who).write({ key, asked_as: [words], replaces, ...when }, { source, why: "memo" });
    const stopped: Record<string, string> = {}, says = { "learn, with dates": learn(valid), learn: learn(), "write, with dates": write(valid), write: write() };
    for (const [n, [how, say]] of Object.entries(says).entries()) for (const [i, step] of (["_get", "history", "_edited", "_versions", "_submitAll"] as const).entries()) {
      const at = n * 5 + i, noun = nouns[at]!, key = `${noun}.weight`, [one, two] = [`heavy ${noun}`, `${noun} mass`], own = (kb[step] as (...a: unknown[]) => Promise<unknown>).bind(kb); await as(kb, olivia)(fact(key, 11 + at));
      // The other one comes right after the first read of this kind, or right before the change is sent.
      let met = false; const meet = async () => { if (!met) { met = true; await say(bob, key, one); } };
      Object.assign(kb, { [step]: async (...a: unknown[]) => { if (step === "_submitAll") await meet(); const out = await own(...a); await meet(); return out; } });
      // `write` leaves it to its caller to send a change again, and stops where it finds a version for those dates that it would replace. Nothing is stored then.
      try {
        await say(bot, key, two).catch(async (e: unknown) => {
          assert.ok(e instanceof AkbError, String(e)); stopped[`${how}, ${step}`] = e.code; assert.equal((await kb.history(olivia, key)).length, 2, `${how}, ${step}`);
          if (e.code !== "CONFLICT") return say(bot, key, two);
          assert.ok(e.message.endsWith(`This would replace that too. If it should, write to ${key}@1 with replaces: ["${key}@2"].`), e.message); return write(valid)(bot, `${key}@1`, two, [`${key}@2`]);
        });
      }
      finally { delete (kb as unknown as Record<string, unknown>)[step]; }
      // Without dates, `learn` needs no word from the engine about a version in force: that is the one it adds to.
      if (!met) { assert.deepEqual([how, step], ["learn", "_edited"]); await meet(); }
      const [last] = await kb.history(olivia, key); assert.deepEqual([[...last!.data.phrasings].sort(), last!.data.value], [[one, two].sort(), 11 + at], `${how}, ${step}`);
    }
    assert.deepEqual(stopped, { "write, with dates, _edited": "CONFLICT", "write, with dates, _versions": "STALE_BASE", "write, with dates, _submitAll": "STALE_BASE", "write, _edited": "STALE_BASE", "write, _versions": "STALE_BASE", "write, _submitAll": "STALE_BASE" });
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("learn adds to the version it edits, and leaves the others as they are", async () => {
    const kb = await open(undefined, () => new Date("2026-12-01T10:00:00Z")), put = as(kb, olivia), says = (value: number, words: string) => ({ data: { value, phrasings: [words] } });
    const past = async (key: string) => (await kb.history(olivia, key)).map((x) => [x.rev, x.data.phrasings, x.live]), at = (key: string, ...days: string[]) => Promise.all(days.map((d) => value(kb, bot, key, { at: d })));
    // With dates it is the standing one, also where a temporary one is in force on the first day.
    await put(fact("porch.light", 11, says(11, "lamp outside"))); await put(change("porch.light", 1, says(12, "lamp during works"), { override: true, valid: { from: "2026-12-01", to: "2026-12-20" } }));
    const dated = await kb.as(bot).learn({ key: "porch.light", phrasings: ["bulb by the door"], valid: { from: "2026-12-05" }, source: "memo" });
    assert.deepEqual([dated.previous!.citation, dated.temporary, dated.note], ["porch.light@1", false, undefined]);
    assert.deepEqual(await past("porch.light"), [[3, ["lamp outside", "bulb by the door"], true], [2, ["lamp during works"], true], [1, ["lamp outside"], true]]); assert.deepEqual(await at("porch.light", "2026-12-06", "2027-01-15"), [12, 11]);
    // Without dates, and with nothing in force yet, it is the first to come, whichever was written last.
    await put(fact("ferry.toll", 11, { ...says(11, "boat price"), valid: { from: "2027-02-01", to: "2027-03-01" } })); await put(change("ferry.toll", 1, says(12, "summer crossing"), { valid: { from: "2027-04-01" } }));
    const plain = await kb.as(bot).learn({ key: "ferry.toll", phrasings: ["cost to cross"], source: "memo" });
    assert.deepEqual([plain.previous!.citation, plain.from, plain.until, plain.note], ["ferry.toll@1", "2027-02-01T00:00:00.000Z", "2027-03-01T00:00:00.000Z", undefined]);
    assert.deepEqual(await past("ferry.toll"), [[3, ["boat price", "cost to cross"], true], [2, ["summer crossing"], true], [1, ["boat price"], false]]); assert.deepEqual(await at("ferry.toll", "2027-02-15", "2027-04-15"), [11, 12]);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("what is added goes to the lasting version that has ended, not to a temporary one beside it", async () => {
    let now = "2026-10-01T10:00:00Z"; const kb = await open(undefined, () => new Date(now)), put = as(kb, olivia), over = { from: "2026-11-01", to: "2026-11-15" }, today = "2026-12-01";
    const beside = async (key: string, noun: string, from: string) => { await put(fact(key, 11, { data: { value: 11, phrasings: [`${noun} as a rule`] }, valid: over })); await put(change(key, 1, { data: { value: 12, phrasings: [`${noun} during works`] } }, { override: true, valid: { from, to: "2027-06-01" } })); };
    await beside("lamp.power", "watts", "2026-11-01"); await beside("ferry.toll", "fare", "2026-11-01"); await beside("dock.depth", "draught", "2027-02-01"); now = `${today}T10:00:00Z`;
    const said = async (key: string) => (await kb.history(olivia, key)).map((x) => [x.rev, x.data.value, x.data.phrasings]), added = (noun: string) => [[3, 11, [`${noun} as a rule`, `new ${noun}`]], [2, 12, [`${noun} during works`]], [1, 11, [`${noun} as a rule`]]];
    // From a day on, with the temporary one in force.
    const dated = await kb.as(bot).learn({ key: "lamp.power", phrasings: ["new watts"], valid: { from: today }, source: "memo" });
    assert.deepEqual([dated.previous!.citation, dated.temporary, dated.note], ["lamp.power@1", false, undefined]); assert.deepEqual(await said("lamp.power"), added("watts"));
    // Sent again, it is told in the same words, which name the version it was made from.
    const call = { key: "ferry.toll", asked_as: ["new fare"], from: today }, how = { source: "document:memo", why: "memo", idempotency_key: "fare" }, { text } = await kb.as(bot).write(call, how);
    assert.match(text, /^Published ferry\.toll@3 = 11 .*\(was 11\)\.$/); assert.deepEqual(await said("ferry.toll"), added("fare")); assert.equal((await kb.as(bot).write(call, how)).text, text);
    // Without dates, with the temporary one still to come.
    const plain = await kb.as(bot).learn({ key: "dock.depth", phrasings: ["new draught"], source: "memo" });
    assert.deepEqual([plain.previous!.citation, plain.temporary, plain.note], ["dock.depth@1", false, undefined]); assert.deepEqual(await said("dock.depth"), added("draught"));
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("a list is added to only in the version that is edited", async () => {
    const kb = await open(), put = as(kb, olivia), says = (...phrasings: string[]) => ({ data: { value: 11, phrasings } }), said = async (key: string) => (await kb.history(olivia, key)).map((x) => x.data.phrasings), how = { source: "document:memo", why: "memo" };
    // One the caller may not read is in force, and one they may read comes later.
    await put(fact("lamp.power", 11, says("watts as a rule"))); await put(change("lamp.power", 1, { audience: "restricted", ...says("watts during works") }, { override: true, valid: { to: "2098-01-01" } })); await put(change("lamp.power", 1, says("watts in June"), { override: true, valid: { from: later, to: end } }));
    assert.equal((await kb.get(bot, "lamp.power", { at: "2099-06-15" }))!.citation, "lamp.power@3"); const had = await said("lamp.power");
    const no = await fails("NOT_FOUND", kb.as(bot).learn({ key: "lamp.power", phrasings: ["new watts"], valid: { from: "2099-06-15" }, source: "memo" })); assert.equal(no.message, "no entry lamp.power in main");
    await refusal(kb.as(bot).write({ key: "lamp.power", asked_as: ["new watts"], from: "2099-06-15" }, how)); assert.deepEqual(await said("lamp.power"), had);
    // On a day when the one that is edited applies, it is added to, whatever is in force today.
    assert.equal((await kb.as(bot).learn({ key: "lamp.power", phrasings: ["new watts"], valid: { from: "2098-02-01" }, source: "memo" })).status, "published"); assert.deepEqual(await said("lamp.power"), [["watts as a rule", "new watts"], ...had]);
    // It ends before the change is sent, which makes no new number. Either of two texts could come back then, so `learn` reads again and asks. What it offers adds to the one that is named.
    for (const key of ["ferry.toll", "dock.depth"]) { await put(fact(key, 11, says("as a rule"))); await put(change(key, 1, says("from then on"), { valid: { from: "2098-01-01" } })); }
    const ends = (key: string) => () => put({ op: "retire", key, base: 2 });
    const asks = await fails("CONFLICT", meanwhile(kb, ends("ferry.toll"), () => kb.as(bot).learn({ key: "ferry.toll", phrasings: ["new fare"], valid: { from: "2097-01-01" }, source: "memo" })));
    assert.match(asks.message, /^ferry\.toll has ended, and either of two texts could come back\.\n[^]*\nWrite to ferry\.toll@2, or to ferry\.toll@1 with replaces: \["ferry\.toll@2"\]\.$/); assert.deepEqual(await said("ferry.toll"), [["from then on"], ["as a rule"]]);
    await kb.as(bot).write({ key: "ferry.toll@2", asked_as: ["new fare"], from: "2097-01-01" }, how); assert.deepEqual(await said("ferry.toll"), [["from then on", "new fare"], ["from then on"], ["as a rule"]]);
    // `write` leaves it to its caller to read again.
    await fails("STALE_BASE", meanwhile(kb, ends("dock.depth"), () => kb.as(bot).write({ key: "dock.depth@1", asked_as: ["new draught"], from: "2097-01-01", replaces: ["dock.depth@2"] }, how))); assert.deepEqual(await said("dock.depth"), [["from then on"], ["as a rule"]]);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("whatever is in force, over or to come, learn and write add to the version that is edited and to no other", async () => {
    let now = "2026-10-01T10:00:00Z"; const kb = await open(undefined, () => new Date(now)), put = as(kb, olivia), key = "visit.length", rule = "how long it lasts", works = "length during works", added = "time it takes";
    const times = { ended: { from: "2026-11-01", to: "2026-11-15" }, "in force": { from: "2026-11-01", to: "2027-06-01" }, scheduled: { from: "2027-02-01", to: "2027-06-01" } }, states = [undefined, "ended", "in force", "scheduled"] as const, days = { "without dates": undefined, "from today": "2026-12-01", later: "2027-03-01" };
    const gus: Actor = { ...olivia, id: "gus", audience: "internal" }, ways: Record<string, (space: string, from?: string) => Promise<unknown>> = {
      learn: (space, from) => kb.as(gus).learn({ key, space, phrasings: [added], valid: from ? { from } : undefined, source: "memo" }),
      write: (space, from) => kb.as(gus).write({ key, space, asked_as: [added], from }, { source: "document:memo", why: "memo" }),
    };
    // The temporary one may be hidden from the caller, or someone ends the entry between the reading and the sending.
    const turns = [{ hidden: false, ends: false }, { hidden: true, ends: false }, { hidden: false, ends: true }], lasts = (s?: string) => s === "in force" || s === "scheduled";
    const cases = Object.keys(ways).flatMap((way) => Object.entries(days).flatMap(([when, from]) => states.flatMap((standing) => states.flatMap((temporary) => turns.filter((t) => t.hidden ? lasts(temporary) : t.ends ? lasts(standing) || lasts(temporary) : standing || temporary).map((t) => ({ way, when, from, standing, temporary, ...t }))))));
    const spaceOf = (i: number) => `project:p${i}`, says = (...phrasings: string[]) => ({ data: { value: 5, phrasings } });
    for (const [i, { standing, temporary, hidden }] of cases.entries()) {
      const space = spaceOf(i), other = temporary && { space, override: true, valid: times[temporary] }, whose = hidden ? { audience: "restricted" } : {};
      if (standing) await put(fact(key, 5, { ...says(rule), space, valid: times[standing] }));
      if (other) await put(standing ? change(key, 1, { ...says(works), ...whose }, other) : fact(key, 5, { ...says(works), ...whose, ...other }));
    }
    now = "2026-12-01T10:00:00Z"; const differs: string[] = [];
    for (const [i, { way, when, from, standing, temporary, hidden, ends }] of cases.entries()) {
      const space = spaceOf(i), had = [...(temporary ? [[works]] : []), ...(standing ? [[rule]] : [])], send = () => ways[way]!(space, from), list = async () => (await kb.history(olivia, key, { space })).map((x) => x.data.phrasings);
      // Whoever may not read what is in force, or was written last where nothing is, adds to nothing. Where both are over, either text could come back, so the caller is asked for one.
      const refused = hidden && !(standing === "in force" && temporary === "scheduled"), asks = standing === "ended" && temporary === "ended";
      // The lasting one, unless there is none or no date is given while the temporary one is in force.
      const read = !standing || (!from && temporary === "in force") ? works : rule;
      // Once someone has ended it, what was read comes back where it is the newest text or was the last to apply, and otherwise the newest does. The way the question offers first is the newest too.
      const edited = asks || (ends && temporary && standing !== "in force" && !(standing === "ended" && temporary === "scheduled")) ? works : read;
      const told = (sent: Promise<unknown>) => sent.then(() => "published", (e: unknown) => !(e instanceof AkbError) ? String(e) : e.code === "STALE_BASE" ? "read again" : e.code === "CONFLICT" && /has ended, and either of two texts could come back/.test(e.message) ? "asks" : refused ? "refused" : String(e));
      const first = await told(ends ? meanwhile(kb, () => put({ op: "retire", key, space, base: lasts(temporary) ? had.length : 1 }), send) : send()), got: unknown[] = [first, await list()];
      if (first === "read again") got.push(await told(send()), await list());
      if (first === "asks") got.push(await told(kb.as(gus).write({ key: `${space}/${key}@2`, asked_as: [added], from }, { source: "document:memo", why: "memo" })), await list());
      // `learn` reads again by itself.
      const after = [[edited, added], ...had], want = refused ? ["refused", had] : asks ? ["asks", had, "published", after] : way === "write" && read !== edited ? ["read again", had, "published", after] : ["published", after];
      if (!isDeepStrictEqual(got, want)) differs.push(`${way} ${when}, standing ${standing}, temporary ${temporary}${hidden ? ", hidden" : ""}${ends ? ", ended meanwhile" : ""}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
    }
    assert.ok(!differs.length, `${differs.length} of ${cases.length} differ:\n${differs.join("\n")}`);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("a refusal names the newest revision that everyone who hears it may read", async () => {
    const kb = await open(), put = as(kb, olivia), agent = as(kb, bot), v = (value: number, more: object = {}) => ({ data: { value }, ...more }), from = { valid: { from: "2097-01-01" } }, next = { valid: { from: "2098-01-01" } };
    await put(fact("fuel.cost", 11), fact("route.cost", 11), fact("toll.cost", 11, { audience: "public" })); const waits = await agent(change("toll.cost", 1, v(12), from)); assert.equal(waits.status, "pending");
    await put(...["fuel.cost", "route.cost", "toll.cost"].map((key) => change(key, 1, v(13), next)));
    await put(...["fuel.cost", "toll.cost"].map((key) => change(key, 2, v(14, { audience: "restricted" }), { override: true, valid: { from: later, to: end } })));
    const said = async (p: Promise<unknown>) => { const e = await refusal(p); return [e.code, e.message.replaceAll(/(fuel|route)\.cost/g, "K"), e.detail]; }, is = (told: number, base: number) => ["STALE_BASE", `K is at revision ${told}, not ${base}; read it again and redo the change`, { current: told }];
    // The same words as for an entry without that version.
    for (const key of ["fuel.cost", "route.cost"]) {
      assert.deepEqual(await said(agent(change(key, 1, v(12), from))), is(2, 1), key);
      for (const base of [3, 9]) assert.deepEqual(await said(agent({ op: "verify", key, base })), is(2, base), key);
    }
    assert.deepEqual(await said(agent(change("fuel.cost", 2, v(12), from))), ["STALE_BASE", "K no longer applies for the time this change was based on; read it again and redo the change, or limit the change to the time of one version, with from and to", { current: 2 }]);
    for (const send of [() => kb.as(bot).write({ key: "fuel.cost@2", value: 12, from: "2097-01-01", replaces: ["fuel.cost@1"] }, { source: "document:memo", why: "memo" }), () => kb.as(bot).learn({ key: "fuel.cost", value: 12, valid: from.valid, source: "memo" })]) {
      const e = await refusal(send()); assert.equal(e.code, "STALE_BASE", e.message); assert.match(e.message, /^fuel\.cost .*limit the change to the time of one version, with from and to$/); assert.doesNotMatch(JSON.stringify([e.message, e.detail]), /cost@3|revision 3|"current":3/);
    }
    // A reviewer hears what the author may hear too, and the author the same afterwards.
    const r = await kb.review(omar, waits.id, "approve"), why = "toll.cost is at revision 2, not 1; read it again and redo the change"; assert.deepEqual([r.status, r.why], ["stale", why]);
    assert.deepEqual((await kb.worklist(bot)).stale_changes.map((s) => s.why), [`STALE_BASE: ${why}`]);
    // Nothing was replaced. Whoever may read the newest is told its number, and can go on from there.
    assert.deepEqual((await kb.history(olivia, "fuel.cost")).map((x) => x.data.value), [14, 13, 11]);
    assert.deepEqual(await said(put(change("fuel.cost", 1, v(12), from))), is(3, 1)); await put(change("toll.cost", 3, v(12), from));
    // Doing what the refusal says gets everyone else on, with the time of each version in turn. The other version stays.
    assert.equal((await kb.as(bot).learn({ key: "fuel.cost", value: 16, valid: { from: "2097-01-01", to: "2098-01-01" }, source: "memo" })).status, "published");
    await kb.as(bot).write({ key: "fuel.cost@2", value: 15, from: "2098-01-01" }, { source: "document:memo", why: "memo" });
    assert.deepEqual([await value(kb, bot, "fuel.cost", { at: "2097-06-01" }), await value(kb, bot, "fuel.cost", { at: "2098-06-01" }), await value(kb, olivia, "fuel.cost", { at: "2099-06-15" })], [16, 15, 14]);
    // Where they may not read what is in force, the entry is missing to them, whatever number they name.
    await put(fact("dock.cost", 11, { audience: "public" })); await put(change("dock.cost", 1, v(14, { audience: "restricted" }), { override: true, valid: { to: later } })); assert.equal(await kb.get(bot, "dock.cost"), null);
    for (const base of [2, 9]) { const [there, none] = [await refusal(agent({ op: "verify", key: "dock.cost", base })), await refusal(agent({ op: "verify", key: "none.cost", base }))]; assert.deepEqual([there.code, there.message.replace("dock", "none"), there.detail], ["NOT_FOUND", none.message, none.detail]); }
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("a knowledge set that waits is filed once, whatever its change builds on", async () => {
    const store = await make(), db: Driver = Object.create(store, { close: { value: async () => {} } }), told: string[] = [], partner = (id: string): Actor => ({ ...person(id, "owner"), audience: "partner" }), partners = [partner("pam"), partner("paul"), partner("pia")];
    const start = (version: string, statement: string) => openAkb<any>({ db, schema: project({ approval: "team", audiences: { partner: { includes: ["internal"] } } }), onSet: (_, __, status) => told.push(status), sets: [{ akb: "1.0", package: { name: "yard", version }, entries: [{ key: "yard.badge", kind: "policy", title: "Visitor badges", audience: "public", data: { statement } }] }] });
    const kb = await start("1.0.0", "Everyone wears one."), agreed = async (id: string, by: Actor[]) => { for (const who of by) { const { status } = await kb.review(who, id, "approve"); if (status !== "pending") return status; } return "pending"; };
    assert.equal(await agreed((await kb.pending(olivia))[0]!.id, [olivia, omar, ona]), "published"); await start("1.0.0", "Everyone wears one.");
    const plan = await as(kb, partner("pat"))(change("yard.badge", 1, { audience: "partner", data: { statement: "Partners wear two." } }, { override: true, valid: { from: later, to: end } })); assert.equal(await agreed(plan.id, partners), "published");
    for (let i = 0; i < 3; i++) await start("1.1.0", "Everyone wears a red one.");
    assert.deepEqual(told, ["pending", "unchanged", "pending"]); assert.deepEqual(await kb.pending(olivia), []);
    const waits = await kb.pending(partners[0]!); assert.equal(waits.length, 1); assert.equal(await agreed(waits[0]!.id, partners), "published");
    await start("1.1.0", "Everyone wears a red one."); assert.equal(told.at(-1), "unchanged"); await store.close();
  });

  test("a store restored with changes waiting still knows what was read and when they were sent", async () => {
    let now = spring; const clock = () => new Date(now), kb = await open(undefined, clock), keys = ["promo.fee", "parcel.weight", "opening.hours"];
    await as(kb, olivia)(...keys.map((k) => fact(k, 5, forAll)));
    const ids: string[] = []; for (const key of keys) ids.push((await as(kb, bot)(change(key, 1, six, { valid: { to: july }, ...(key === "promo.fee" ? {} : { read: always }) }))).id);
    const copy = await Akb.restore<any>(await make(), JSON.parse(JSON.stringify(await kb.dump())), { clock }); await kb.close();
    const waiting = await copy.pending(omar); assert.deepEqual(ids.map((id) => { const o = waiting.find((w) => w.id === id)?.ops[0]; return o?.op === "update" && o.read; }), [undefined, always, always]);
    now = "2026-03-01T10:00:00.000Z"; await as(copy, olivia)({ op: "retire", key: "promo.fee", base: 1 }, { op: "retire", key: "parcel.weight", base: 1, from: autumn }); now = "2026-03-01T11:00:00.000Z";
    const became: string[] = []; for (const id of ids) became.push((await copy.review(omar, id, "approve")).status); assert.deepEqual(became, ["stale", "stale", "published"]);
    assert.deepEqual(await copy.verifyIntegrity(), []); await copy.close();
  });

  test("a change is shown to whoever may read the versions it is about, for every audience", async () => {
    const order = ["guest", "public", "internal", "partner", "restricted"], reads = (who: string, a: string) => order.indexOf(who) >= order.indexOf(a), schema = project({ audiences: { partner: { includes: ["internal"] }, guest: {}, public: { includes: ["guest"] }, restricted: { includes: ["internal", "partner"] } } });
    let t = Date.parse("2026-12-01T10:00:00Z"); const clock = () => new Date(t), kb = await open(schema, clock), made: { id: string; name: string; run: string; from: string; to: string; part: string }[] = [];
    for (const from of order) for (const to of order) if (from !== to) {
      const key = `${from}.${to}`, ops: [part: string, op: Op][] = [["create", fact(key, 1, { audience: from })], ["edit", change(key, 1, { data: { value: 2 } })], ["verify", { op: "verify", key, base: 2 }], ["move", change(key, 2, { audience: to, data: { value: 3 } })], ["retire", { op: "retire", key, base: 3 }]];
      for (const [part, op] of ops) { t += 1000; const name = `${key} ${part}`; made.push({ id: (await kb.submit(olivia, { reason: name, run: key, ops: [op] })).id, name, run: key, from, to, part }); }
    }
    t += 1000; const copy = await Akb.restore<any>(await make(), JSON.parse(JSON.stringify(await kb.dump())), { clock });
    const missing = (await refusal(kb.undo(ed, "none", "x"))).message;
    // Everything is gathered first and compared at once, by the reason each change was given, so that a difference tells which change, for whom and where.
    const shown: Record<string, string[]> = {}, want: Record<string, string[]> = {}, called = (id: string) => made.find((m) => m.id === id)!.name;
    const callers = [kb, copy].flatMap((store, i) => order.map((audience) => ({ store, audience, at: `${["store", "copy"][i]}, ${audience}`, who: { ...ed, id: `ed-${audience}`, audience } as Actor, sees: (m: typeof made[number]) => reads(audience, m.to) && (m.part === "move" || m.part === "retire" || reads(audience, m.from)) })));
    for (const { store, audience, at, who, sees } of callers) {
      const told = made.filter((m) => reads(audience, "internal") && sees(m));
      shown[`${at}: published`] = (await store.published(who, { limit: 200 })).map((c) => c.reason).reverse(); want[`${at}: published`] = told.map((m) => m.name);
      const past = shown[`${at}: history`] = [] as string[]; for (const run of new Set(made.map((m) => m.run))) past.push(...(await store.history(who, run)).flatMap((r) => r.reason ?? []).reverse());
      want[`${at}: history`] = told.filter((m) => m.part !== "verify" && m.part !== "retire").map((m) => m.name);
    }
    // One change of each sort that the caller may not see, and one run of them.
    for (const { store, audience, at, who, sees } of callers) {
      const undone = shown[`${at}: undone`] = [] as string[]; want[`${at}: undone`] = [];
      for (const part of ["create", "edit", "verify", "move", "retire"]) { const m = made.find((x) => x.part === part && !sees(x)); if (m) { const said = await store.undo(who, m.id, "x").then(() => "undone", (e: Error) => e.message); if (said !== missing) undone.push(`${m.name}: ${said}`); } }
      const run = made.find((m) => !reads(audience, m.to))?.run; if (run) { const r = await store.undoRun(who, run, "x"); undone.push(...[...r.undone, ...r.skipped.map((s) => s.id)].map((id) => `${called(id)}, by its run`)); }
    }
    assert.deepEqual(shown, want);
    for (const store of [kb, copy]) { assert.deepEqual(await store.verifyIntegrity(), []); await store.close(); }
  });

  test("a waiting change is shown and judged by whoever may read its base", async () => {
    const kb = await open(), inside: Actor = { ...ona, audience: "internal" }, scribe: Actor = { ...bot, id: "scribe", audience: "restricted" }, rule = (key: string, title: string, statement: string, more: object = {}) => ({ op: "create", key, kind: "policy", title, audience: "restricted", data: { statement }, ...more }) as Op;
    await as(kb, olivia)(rule("rate.card", "Pallet prices", "Fifty euro each."), rule("rate.end", "Sunday surcharge", "Ten percent extra."), rule("rate.old", "Depot gates", "They open at six."));
    const wait = async (op: Op) => { const r = await as(kb, scribe)(op); assert.equal(r.status, "pending"); return r.id; }, text = (statement: string) => ({ data: { statement } }), ids = async (who: Actor) => (await kb.pending(who)).map((x) => x.id);
    const sent = [await wait(change("rate.card", 1, text("Second"))), await wait({ op: "retire", key: "rate.end", base: 1 }), await wait(rule("rate.new", "Visitor badges", "Everyone wears one in the yard.", { op: "supersede", audience: "internal", replaces: [{ key: "rate.old", base: 1 }] }))];
    for (const key of ["rate.card", "rate.end", "rate.old"]) await as(kb, olivia)(change(key, 1, { audience: "internal", ...text(`Open ${key}`) }));
    const next = await wait(change("rate.card", 2, text("Third")));
    assert.deepEqual([await ids(inside), await ids({ ...scribe, audience: "internal" }), await ids(omar), await ids(scribe)], [[next], [next], [...sent, next], [...sent, next]]);
    assert.ok((await kb.pending(omar)).every((x) => x.barred === null && x.reason && x.evidence.length && x.ops.length));
    for (const id of sent) { const e = await fails("NOT_FOUND", kb.review(inside, id, "reject", "no")); assert.equal(e.message, `no change set ${id}`); }
    assert.deepEqual([(await kb.review(inside, next, "approve")).status, (await kb.review(omar, sent[1]!, "reject", "no")).status], ["published", "rejected"]); assert.equal((await kb.published(inside))[0]!.id, next);
    await kb.close();
  });

  test("layers, plans, replacements, shared changes and erased text follow the same rule", async () => {
    let t = Date.parse("2026-12-01T10:00:00Z"); const clock = () => new Date(t), kb = await open(undefined, clock), inside: Actor = { ...ed, audience: "internal" }, shut = { audience: "restricted" }, seen: string[] = [], all: string[] = [], names = new Map<string, string>();
    const put = async (shown: boolean, ...ops: Op[]) => { t += 1000; const { id, status } = await kb.submit(olivia, { reason: "both", evidence: [{ type: "document", ref: "memo" }], ops }); assert.equal(status, "published"); all.push(id); names.set(id, ops.map((o) => o.op === "schema" ? o.op : `${o.op} ${o.key}${"base" in o ? `@${o.base}` : ""}`).join(" and ")); if (shown) seen.push(id); return id; };
    const six = (n: number, more: object = {}) => ({ data: { value: n }, ...more }), wide = { audience: "internal" }, short = { override: true }, plan = { valid: { from: later } };
    // A temporary version, closed and then opened, over a standing one.
    await put(true, fact("ship.fee", 1)); await put(false, change("ship.fee", 1, six(2, shut), { ...short, valid: { from: "2026-01-01", to: later } })); await put(false, change("ship.fee", 2, six(3), short)); await put(true, change("ship.fee", 3, six(4, wide), short)); await put(true, { op: "retire", key: "ship.fee", base: 4 });
    // A plan that was edited and dropped.
    await put(true, fact("fuel.fee", 1)); await put(false, change("fuel.fee", 1, six(2, shut), plan)); await put(false, change("fuel.fee", 2, six(3), plan)); await put(false, { op: "retire", key: "fuel.fee", base: 3, from: later });
    // Replaced before it was opened, and after.
    const replace = (key: string, old: string, base: number, more: object = {}) => ({ ...fact(key, 7, more), op: "supersede", replaces: [{ key: old, base }] }) as Op;
    await put(false, fact("dock.old", 1, shut)); await put(false, replace("dock.new", "dock.old", 1, plan)); await put(true, change("dock.old", 1, six(2, wide)));
    await put(false, fact("toll.old", 1, shut)); await put(true, change("toll.old", 1, six(2, wide))); await put(true, replace("toll.new", "toll.old", 2));
    // One part that is not theirs takes the rest with it, also where only the reason is asked for.
    await put(false, fact("line.open", 1), fact("line.shut", 1, shut)); await put(false, change("line.open", 1, six(2)), change("line.shut", 1, six(2))); await put(true, change("line.shut", 2, six(3, wide)));
    // An edit that opens an entry does not say which fields went.
    await put(false, fact("bulk.fee", 1, { ...shut, data: { value: 1, unit: "eur" } })); const bare = await put(true, change("bulk.fee", 1, { ...wide, data: { value: 2, unit: null } }));
    const pref = (topic: string, more: object = {}) => ({ op: "create", space: "user:7", key: `likes.${topic}`, kind: "preference", title: topic, data: { topic, value: "a" }, ...more }) as Op, again = (topic: string, base: number, set: object) => change(`likes.${topic}`, base, { data: { value: "b" }, ...set }, { space: "user:7" });
    await put(false, pref("tea", shut)); const gone = [await put(true, again("tea", 1, wide)), await put(true, again("tea", 2, {}))]; await put(true, pref("jam", wide)); await put(true, again("jam", 1, {}));
    // Compared by what each change did, so that a difference can be read.
    const named = (ids: string[]) => ids.map((id) => names.get(id)), lists = async (store: Akb<any>) => { const of = async (who: Actor) => named((await store.published(who, { limit: 200 })).map((c) => c.id).reverse()); return { some: await of(inside), whole: await of(omar) }; };
    const check = async (store: Akb<any>) => {
      const data = async (who: Actor) => { const op = (await store.published(who, { limit: 200 })).find((c) => c.id === bare)!.ops[0]!; return op.op === "update" && op.set.data; };
      assert.deepEqual([await data(inside), await data(omar)], [{ value: 2 }, { value: 2, unit: null }]);
      const [part, whole] = [await store.trace(inside, "line.open"), await store.trace(omar, "line.open")]; assert.deepEqual([part!.reason, part!.sources, whole!.reason, whole!.sources?.length], [null, null, "both", 1]);
    };
    const both = async (want: string[]) => { const copy = await Akb.restore<any>(await make(), JSON.parse(JSON.stringify(await kb.dump())), { clock }), both = { some: named(want), whole: named(all) }; assert.deepEqual({ store: await lists(kb), copy: await lists(copy) }, { store: both, copy: both }); await check(kb); await check(copy); await copy.close(); };
    await both(seen);
    // Of what was erased, only someone who could read all of it hears.
    t += 1000; await kb.forget(olivia, "user:7"); await both(seen.filter((id) => !gone.includes(id)));
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("a change whose versions are not to be found is not shown, and one that names very many entries is", async () => {
    const driver = await make(), kb = await Akb.open<any>(driver), inside: Actor = { ...ed, audience: "internal" }, page = (body: string) => ({ op: "create", key: "a.page", kind: "article", title: "Page", data: { body } }) as Op;
    const made = await as(kb, olivia)(page("On it.")), { id } = await as(kb, olivia)(change("a.page", 1, { title: "Page again" }));
    /** A change set that no release files, put beside the others. */
    const file = (as: string, more: Record<string, string | number | null>) => driver.write(async (db) => { const row = { ...(await db.all("SELECT * FROM akb_changeset WHERE id=?", [id]))[0]!, id: as, ...more } as Record<string, string | number | null>, names = Object.keys(row); await db.all(`INSERT INTO akb_changeset (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`, Object.values(row)); });
    await file("no-version", {}); await file("no-base", { published_seq: made.seq!, ops: JSON.stringify([{ op: "retire", key: "a.page", base: 9 }]) });
    for (const base of [2, 9]) await file(`waits-${base}`, { status: "pending", published_seq: null, ops: JSON.stringify([change("a.page", base, { title: "Other" })]) });
    await file("waits-guess", { status: "pending", published_seq: null, ops: JSON.stringify([change("a.page", 2, { title: "Other" }), { op: "verify", key: "a.page", base: 4 }]) });
    // More names than either database takes in one statement.
    await file("many", { ops: JSON.stringify([page(Array.from({ length: 70_000 }, (_, i) => `{{b.k${i}}}`).join(" "))]) });
    const ids = async (who: Actor) => [await kb.published(who), await kb.pending(who)].map((l) => l.map((c) => c.id).sort());
    assert.deepEqual(await ids(inside), [[made.id, id, "many"].sort(), ["waits-2"]]);
    assert.deepEqual(await ids(omar), [[made.id, id, "many", "no-base", "no-version"].sort(), ["waits-2", "waits-9", "waits-guess"]]);
    await kb.close();
  });

  test("a change set that goes on from a version it makes itself is shown like any other", async () => {
    const kb = await open(project()), gus: Actor = { ...omar, id: "gus", audience: "internal" }, eve: Actor = { ...ed, id: "eve", audience: "public" }, mine: Actor = { ...ed, audience: "internal" }, open_ = { audience: "public" }, send = as(kb, mine);
    const keys = ["verify", "retire", "update", "supersede", "shut", "guess"].map((k) => `${k}.fee`); await as(kb, olivia)(...keys.map((key) => fact(key, 11, open_)));
    await kb.setSchema(olivia, project({ version: "1.0.1", approval: { knowledge: { approvers: 1, by: ["owner"] } } }));
    const edit = (key: string, more: object = {}) => change(key, 1, { data: { value: 12 }, ...more }), stale = async (...ops: Op[]) => assert.deepEqual((await fails("STALE_BASE", send(...ops))).detail, { current: 1 });
    const sees = async (id: string, want: boolean[]) => assert.deepEqual(await Promise.all([mine, gus, eve].map(async (who) => (await kb.pending(who)).some((x) => x.id === id))), want);
    const then: Record<string, (base: number) => Op> = { "retire.fee": (base) => ({ op: "retire", key: "retire.fee", base }), "update.fee": (base) => change("update.fee", base, { data: { value: 13 } }), "supersede.fee": (base) => ({ ...fact("toll.new", 13, open_), op: "supersede", replaces: [{ key: "supersede.fee", base }] }) as Op };
    // Only a confirmation names the version made here. Anything else names the one that was read.
    for (const [key, op] of Object.entries(then)) { await stale(edit(key), op(2)); const { id, status } = await send(edit(key), op(1)); assert.equal(status, "pending"); await sees(id, [true, true, true]); }
    const sure = (key: string, base: number): Op => ({ op: "verify", key, base }), { id } = await send(edit("verify.fee"), sure("verify.fee", 2)), shut = await send(edit("shut.fee", { audience: "internal" }), sure("shut.fee", 2));
    await sees(id, [true, true, true]); await sees(shut.id, [true, true, false]);
    await stale(sure("guess.fee", 2)); await stale(edit("guess.fee"), sure("guess.fee", 3));
    // An entry made here has no version to have read.
    const made = await send(fact("dusk.fee", 11, open_), change("dusk.fee", 0, { data: { value: 12 } }, { valid: { from: later } }), sure("dusk.fee", 7)); await sees(made.id, [true, true, true]);
    const all = [id, shut.id, made.id]; for (const x of all) assert.equal((await kb.review(gus, x, "approve")).status, "published");
    for (const who of [mine, gus, omar]) { const list = (await kb.published(who)).map((x) => x.id); assert.ok(all.every((x) => list.includes(x)), who.id); }
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("a confirmation that waited holds for the version it was sent for", async () => {
    const kb = await open(project()), send = (k: Akb<any>, ...ops: Op[]) => as(k, ed)(...ops), sure = (key: string, base: number): Op => ({ op: "verify", key, base }), edit = (key: string) => change(key, 1, { data: { value: 12 } });
    await as(kb, olivia)(...["own.fee", "moved.fee", "read.fee", "side.fee"].map((key) => fact(key, 11))); await kb.setSchema(olivia, project({ version: "1.0.1", approval: { knowledge: { approvers: 1, by: ["owner"] } } }));
    const sent = [await send(kb, edit("own.fee"), sure("own.fee", 2)), await send(kb, edit("moved.fee"), sure("moved.fee", 2)), await send(kb, edit("side.fee"), sure("read.fee", 1))]; assert.deepEqual(sent.map((x) => x.status), ["pending", "pending", "pending"]);
    const copy = await Akb.restore<any>(await make(), JSON.parse(JSON.stringify(await kb.dump())));
    for (const k of [kb, copy]) {
      // Someone else plans a version of two of them meanwhile.
      const plan = await send(k, ...["moved.fee", "read.fee"].map((key) => change(key, 1, { data: { value: 14 } }, { valid: { from: later } }))); assert.equal((await k.review(omar, plan.id, "approve")).status, "published");
      const [own, moved, read] = [await k.review(omar, sent[0]!.id, "approve"), await k.review(omar, sent[1]!.id, "approve"), await k.review(omar, sent[2]!.id, "approve")];
      assert.deepEqual([own.status, moved.status, read.status], ["published", "stale", "published"]); assert.match(moved.why!, /^moved\.fee no longer applies/);
      const now = async (key: string, at?: string) => { const t = (await k.trace(olivia, key, { at }))!; return [t.citation, t.confirmed.length]; };
      assert.deepEqual([await now("own.fee"), await now("moved.fee"), await now("moved.fee", end), await now("read.fee"), await now("read.fee", end)], [["own.fee@2", 1], ["moved.fee@1", 0], ["moved.fee@2", 0], ["read.fee@1", 1], ["read.fee@2", 0]]);
      assert.deepEqual(await k.verifyIntegrity(), []); await k.close();
    }
  });

  test("who changed an entry and why is told to whoever may see the whole change set", async () => {
    const kb = await open(), inside: Actor = { ...ed, audience: "internal" }, scribe: Actor = { ...bot, id: "scribe", audience: "restricted" }, rule = (key: string, title: string, statement: string, audience: string) => ({ op: "create", key, kind: "policy", title, audience, data: { statement } }) as Op;
    const { id } = await kb.submit(scribe, { reason: "Quarter plan", run: "run-7", evidence: [{ type: "document", ref: "memo-7" }], ops: [rule("yard.badge", "Visitor badges", "Everyone wears one.", "public"), rule("rate.card", "Pallet prices", "Fifty euro each.", "restricted")] });
    assert.equal((await kb.review(omar, id, "approve")).status, "published");
    const { seq } = await as(kb, ona)({ op: "verify", key: "yard.badge", base: 1 }, { op: "verify", key: "rate.card", base: 1 }); await kb.submit(olivia, { reason: "Plain words", ops: [change("yard.badge", 1, { data: { statement: "Everyone wears one, always." } })] });
    const past = async (who: Actor) => (await kb.history(who, "yard.badge")).map((r) => [r.rev, r.author, r.reason, r.run, r.approved_by]), first = async (who: Actor) => { const t = (await kb.trace(who, "yard.badge", { known: seq! }))!; return [t.citation, t.author, t.approved_by, t.reason, t.sources, t.confirmed.map((x) => x.by)]; };
    assert.deepEqual([await past(inside), await past(omar)], [[[2, "olivia", "Plain words", null, []], [1, null, null, null, []]], [[2, "olivia", "Plain words", null, []], [1, "scribe", "Quarter plan", "run-7", ["omar"]]]]);
    assert.deepEqual([await first(inside), await first(omar)], [["yard.badge@1", null, [], null, null, [""]], ["yard.badge@1", "scribe", ["omar"], "Quarter plan", [{ type: "document", ref: "memo-7" }], ["ona"]]]);
    // Nor does any other answer about the entry carry those words.
    const site = akbPublic(kb), page = async (path: string) => (await site(new Request(`http://kb.test${path}`))).text();
    const all = async (who: Actor) => { const a = kb.as(who); return JSON.stringify([await kb.get(who, "yard.badge"), await kb.changes(who, { since: 0 }), await a.changes(0), (await a.ask("visitor badges")).text, await a.read(["yard.badge"], { why: true }), await a.read(["yard.badge"], { why: true, known: seq! })]); };
    const words = /Quarter|run-7|memo-7|scribe|omar|\bona\b/; assert.doesNotMatch(await all(inside), words); assert.match(await all(omar), /Quarter plan/);
    for (const path of ["/entries/yard.badge", "/browse", "/search?q=visitor%20badges"]) { const text = await page(path); assert.match(text, /yard\.badge/); assert.doesNotMatch(text, words); }
    await kb.close();
  });

  test("undone text stays undone", async () => {
    const kb = await open(), put = as(kb, olivia);
    await put(fact("returns.window", 30, { audience: "public" }));
    const wrong = await put(change("returns.window", 1, { audience: "internal", data: { value: 45, display: "45 days, no receipt needed" } }));
    await kb.undo(olivia, wrong.id, "wrong");
    assert.equal((await as(kb, bot)(change("returns.window", 1, { data: { value: 31 } }))).status, "pending", "it is public again");
    await put(change("returns.window", 1, { data: { value: 31 } }));
    assert.deepEqual((await kb.get(olivia, "returns.window"))!.data, { value: 31 });
    const made = await put(fact("ups.cutoff", "3pm", { data: { value: "3pm", display: "before three" } }));
    await kb.undo(olivia, made.id, "wrong");
    await kb.as(olivia).learn({ key: "ups.cutoff", value: "4pm" });
    assert.deepEqual((await kb.get(olivia, "ups.cutoff"))!.data, { value: "4pm" });
    // A person's confirmation goes with its undo.
    const noted = await as(kb, bot)(fact("dhl.cutoff", "5pm")); assert.equal(noted.status, "published");
    const ok = await put({ op: "verify", key: "dhl.cutoff", base: 1 });
    assert.equal((await kb.get(olivia, "dhl.cutoff"))!.trust, "human");
    await kb.undo(olivia, ok.id, "not checked after all");
    assert.equal((await kb.get(olivia, "dhl.cutoff"))!.trust, "machine");
    await kb.close();
  });

  test("undo needs the approval the change itself needs, and says nothing about hidden entries", async () => {
    const kb = await open(project({ approval: "team" })), approve = async (id: string) => { await kb.review(omar, id, "approve"); await kb.review(ona, id, "approve"); };
    const one = await as(kb, olivia)({ op: "create", key: "refund.rule", kind: "policy", title: "Refunds", data: { statement: "Within {{refund.days}}" } }, fact("refund.days", 30)); await approve(one.id);
    const two = await as(kb, olivia)(change("refund.rule", 1, { data: { statement: "Never" } })); await approve(two.id);
    for (const who of [ed, olivia]) await fails("DENIED", kb.undo(who, two.id, "mine"));
    assert.equal((await kb.get(olivia, "refund.rule"))!.data.statement, "Never");
    const three = await as(kb, olivia)(change("refund.rule", 2, { data: { statement: "Within {{refund.days}}" } })); await approve(three.id);
    // A fact inside a policy is part of what was approved.
    assert.equal((await kb.as(bot).learn({ key: "refund.days", value: 9999, source: "memo" })).status, "pending");
    const secret = await as(kb, olivia)(fact("secret.plan", 1, { audience: "restricted" }));
    await as(kb, olivia)(change("secret.plan", 1, { data: { value: 2 } }));
    const e = await fails("NOT_FOUND", kb.undo({ ...ed, audience: "public" }, secret.id, "x")); assert.doesNotMatch(e.message, /secret/);
    await kb.close();
  });

  test("refusals name nothing the caller cannot read", async () => {
    const kb = await open(), put = as(kb, olivia), agent = as(kb, bot), hush = { audience: "restricted" };
    const quiet = async (p: Promise<unknown>) => { const e = await refusal(p), said = JSON.stringify([e.message, e.detail]); assert.doesNotMatch(said, /initech|merger|lawsuit|restricted|vault/i, said); return e.code; };
    await put(fact("initech.price", 5, { ...hush, data: { value: 5, subject: "acquisition", attribute: "price" } }), fact("plan.a", 1), fact("tax.rate", 0.2), fact("vault.code", 1, hush));
    assert.equal(await quiet(agent(fact("acquisition.price", 6))), "DENIED");
    assert.equal(await quiet(agent(fact("vault.code", 6))), "DENIED");
    await put({ op: "supersede", key: "secret.merger", kind: "fact", title: "Merger", ...hush, data: { value: 1 }, replaces: [{ key: "plan.a", base: 1 }] } as Op);
    assert.equal(await quiet(agent(change("plan.a", 1, { data: { value: 2 } }))), "NOT_FOUND");
    await put({ op: "create", key: "secret.lawsuit", kind: "article", title: "Case", ...hush, data: { body: "Uses {{tax.rate}}" } } as Op);
    assert.equal(await quiet(agent({ op: "retire", key: "tax.rate", base: 1 })), "DENIED");
    const uses = (key: string) => agent({ op: "create", key: "note.x", kind: "article", title: "x", data: { body: `{{${key}}}` } } as Op);
    const [there, absent] = [await refusal(uses("vault.code")), await refusal(uses("no.such"))];
    assert.deepEqual([there.code, there.message.replace("vault.code", "K")], [absent.code, absent.message.replace("no.such", "K")]);
    await importBundle(kb, olivia, { akb: "1.0", package: { name: "initech-pack", version: "1.0.0", locked: true }, entries: [{ key: "deal.size", kind: "fact", title: "Size", ...hush, data: { value: 1 } }] });
    assert.equal(await quiet(agent(change("deal.size", 1, { data: { value: 2 } }))), "NOT_FOUND");
    // What the author may not see stays out of the reason a proposal went stale, too.
    const p = await agent(fact("quarter.goal", 1, { audience: "public" }));
    await put(fact("initech.goal", 2, { ...hush, data: { value: 2, subject: "quarter", attribute: "goal" } }));
    assert.equal((await kb.review(omar, p.id, "approve")).status, "stale");
    assert.doesNotMatch(JSON.stringify(await kb.worklist(bot)), /initech/);
    await kb.close();
  });

  test("only someone who may see a report can settle it", async () => {
    const kb = await open(), id = await kb.signal(olivia, { kind: "wrong", note: "the merger price is off" }), own = await kb.signal(visitor, { kind: "gap", note: "no opening hours" }), left = async () => (await kb.worklist({ ...omar, spaces: ["main", "market:eu"] })).signals.map((s) => s.note).sort();
    // The same answer as for a report that does not exist.
    for (const who of [visitor, bot]) assert.equal((await fails("NOT_FOUND", kb.closeSignal(who, id))).message, `no signal ${id}`);
    const near = await kb.signal(omar, { kind: "gap", note: "eu", space: "market:eu" }); await fails("NOT_FOUND", kb.closeSignal({ ...omar, id: "otto", spaces: ["main"] }, near));
    assert.deepEqual(await left(), ["eu", "no opening hours", "the merger price is off"]);
    await kb.closeSignal(omar, id); await kb.closeSignal(visitor, own); assert.deepEqual(await left(), ["eu"]);
    await kb.close();
  });

  test("a check after an undo or a review finds nothing wrong", async () => {
    const kb = await open(), put = as(kb, olivia);
    await put(fact("a.one", 1)); const second = await put(change("a.one", 1, { data: { value: 2 } }));
    assert.deepEqual(await kb.verifyChanges(), []); await kb.undo(olivia, second.id, "x"); assert.deepEqual(await kb.verifyChanges(), []);
    // The same for a waiting change that one of two reviewers has approved since.
    await kb.setSchema(olivia, project({ approval: "team" }));
    const p = await put({ op: "create", kind: "policy", key: "p.one", title: "Rule", data: { statement: "Be kind." } }); assert.equal(p.status, "pending"); assert.deepEqual(await kb.verifyChanges(), []);
    await kb.review(omar, p.id, "approve"); assert.deepEqual(await kb.verifyChanges(), []); assert.deepEqual(await kb.verifyIntegrity(), []);
    await kb.close();
  });

  test("an empty key never erases a whole space", async () => {
    const kb = await open(), space = "user:9", keys = async () => (await kb.list(olivia, { spaces: [space] })).map((e) => e.key);
    await as(kb, olivia)(...["tea", "music", "light"].map((topic) => ({ op: "create", space, key: `${topic}.choice`, kind: "preference", title: topic, data: { topic, value: "some" } }) as Op));
    for (const key of ["", "  ", null, undefined]) await fails("INVALID", kb.forget(olivia, space, key as string));
    assert.equal((await keys()).length, 3);
    await kb.forget(olivia, space, "tea.choice"); assert.deepEqual(await keys(), ["light.choice", "music.choice"]);
    await kb.forget(olivia, space); assert.deepEqual(await keys(), []);
    await kb.close();
  });

  test("lists, notes and scores show only what the caller may read", async () => {
    const kb = await open(), put = as(kb, olivia);
    await put({ op: "create", key: "ship.abroad", kind: "qa", title: "Abroad", audience: "public", data: { question: "Do you ship abroad?", answer: "Yes", notes: "margin is thin" } } as Op, fact("secret.launch", 1, { audience: "restricted", valid: { from: later } }));
    await kb.signal(olivia, { kind: "wrong", note: "the merger price is off", key: "secret.launch" });
    assert.deepEqual([(await kb.worklist(visitor)).signals, (await kb.worklist(bot)).signals], [[], []]);
    assert.equal((await kb.worklist(omar)).signals.length, 1);
    const p = await as(kb, bot)({ op: "create", key: "ship.islands", kind: "qa", title: "Islands", audience: "public", data: { question: "And to islands?", answer: "Yes", notes: "costly" } } as Op);
    const s = await kb.setSchema(bot, project({ version: "1.1.0" }));
    const editor: Actor = { ...ed, audience: "public" };
    assert.deepEqual(await kb.pending(editor), []);
    assert.deepEqual((await kb.pending(omar)).map((x) => x.id), [p.id, s.id]);
    const [h] = await kb.history(visitor, "ship.abroad"), [part] = await kb.history(bot, "ship.abroad"), [full] = await kb.history(omar, "ship.abroad");
    assert.deepEqual([h, part, full].map((x) => [x!.reason, x!.author]), [[null, null], [null, null], ["test", "olivia"]]);
    assert.equal((await kb.context(bot)).expires_at, null); assert.ok((await kb.context(olivia)).expires_at);
    // A nearer version the caller may not read hides the key in lists as it does in `get`.
    await put(fact("ship.fee", 5, { audience: "public" }), fact("ship.fee", 1, { space: "market:eu", audience: "restricted" }));
    const eu = { ...visitor, spaces: ["market:eu", "main"] };
    assert.equal(await kb.get(eu, "ship.fee"), null); assert.ok(!(await kb.list(eu)).some((x) => x.key === "ship.fee"));
    // Scores say nothing about words in someone else's memory.
    const patient = (n: number): Actor => ({ id: `u${n}`, kind: "agent", audience: "internal", spaces: [`user:${n}`] }), score = async () => (await kb.as(patient(1)).kb.search(patient(1), "pregnant"))[0]!.score;
    await kb.as(patient(1)).remember("pregnant"); await kb.as(patient(1)).remember("likes tea");
    const before = await score();
    await kb.as(patient(2)).remember("pregnant"); await kb.as(patient(2)).remember("pregnant again");
    assert.equal(await score(), before);
    await kb.close();
  });

  test("odd limits and huge entries cannot stop the server", async () => {
    const kb = await open(), search = akbTools(kb, bot, { tools: "full" }).find((t) => t.name === "akb_search")!;
    await as(kb, olivia)(fact("ups.cutoff", "3pm"));
    for (const limit of [-5, 0, NaN, Infinity, 0.5]) { await kb.search(bot, "zzzz", { limit }); assert.equal((await kb.search(bot, "cutoff", { limit })).length, 1); await kb.list(bot, { limit }); }
    assert.equal((await search.execute({ query: "x", limit: -5 }) as any).error.code, "INVALID");
    let seed = 1; const cjk = () => String.fromCodePoint(0x4e00 + (seed = (seed * 48271) % 2147483647) % 20000);
    await as(kb, olivia)({ op: "create", key: "big.doc", kind: "article", title: "Big", data: { body: Array.from({ length: 200_000 }, cjk).join("") } } as Op);
    assert.equal((await kb.search(bot, "cutoff")).length, 1);
    await kb.close();
  });

  test("text that is not whole characters is stored as it is hashed", async () => {
    const kb = await open(), a = kb.as(bot);
    await a.remember("x".repeat(79) + "😀 tail"); await a.remember("half \ud83d of one");
    await kb.submit(olivia, { reason: "half \ud83d", ops: [fact("a.b", "\ud83d")] });
    assert.deepEqual(await kb.verifyIntegrity(), []);
    const copy = await Akb.restore(await make(), JSON.parse(JSON.stringify(await kb.dump())));
    assert.equal(await copy.head(), await kb.head());
    await copy.close(); await kb.close();
  });

  test("a fact keeps its users after it has replaced another", async () => {
    const kb = await open(), put = as(kb, olivia);
    await put(fact("ship.fee", 5), { op: "create", key: "fee.note", kind: "article", title: "Fee", data: { body: "Fee {{ship.fee}}" } } as Op);
    const s = await put({ op: "supersede", key: "delivery.cost", kind: "fact", title: "Cost", data: { value: 6 }, replaces: [{ key: "ship.fee", base: 1 }] } as Op);
    await fails("BROKEN_REFERENCE", as(kb, bot)({ op: "retire", key: "delivery.cost", base: 1 }));
    // Undoing it leaves the past as it was told.
    const known = await kb.head();
    await kb.undo(olivia, s.id, "no");
    assert.equal((await kb.get(olivia, "ship.fee"))!.citation, "ship.fee@1");
    assert.equal((await kb.get(olivia, "ship.fee", { known }))!.citation, "delivery.cost@1");
    assert.deepEqual(await kb.verifyIntegrity(), []);
    await kb.close();
  });

  test("a copy that was tampered with is refused, and leaves nothing behind", async () => {
    const kb = await open();
    await as(kb, olivia)(fact("returns.window", 30), fact("ups.cutoff", "3pm")); await as(kb, olivia)(change("returns.window", 1, { data: { value: 45 } }));
    await as(kb, bot)(fact("fedex.cutoff", "5pm", { audience: "public" })); await kb.as(bot).remember("x");
    const good = JSON.stringify(await kb.dump()), tampers: [string, (t: any) => void][] = [
      ["value marked erased", (t) => { Object.assign(t.akb_revision[0], { data: '{"value":1}', erased_at: "2026-01-01T00:00:00.000Z" }); }], ["value", (t) => { t.akb_revision[0].data = '{"value":1}'; }],
      ["key", (t) => { t.akb_entry[0].key = "other.name"; }], ["audience rules", (t) => { t.akb_schema[0].body = t.akb_schema[0].body.replace("Who ", "").replace('"solo"', '"team"').replace("180", "181"); }],
      ["period", (t) => { t.akb_publication.find((p: any) => p.retired_seq === null).valid_from = "2020-01-01T00:00:00.000Z"; }], ["proposal", (t) => { const c = t.akb_changeset.find((c: any) => c.status === "pending"); c.ops = c.ops.replace("5pm", "9pm"); }],
      ["log", (t) => { t.akb_event[0].details = t.akb_event[0].details.replace("a", "b"); }], ["confirmation", (t) => { t.akb_verification.push({ seq: 1, revision_id: t.akb_revision[0].id, by_id: "olivia", by_kind: "human", at: "2026-01-01T00:00:00.000Z" }); }]];
    for (const [what, tamper] of tampers) {
      const dump = JSON.parse(good), d = await make(); tamper(dump.tables);
      if (JSON.stringify(dump) === good) { assert.equal(what, "audience rules"); await d.close(); continue; }
      const e = await fails("BAD_DIGEST", Akb.restore(d, dump)); assert.ok((e.detail as string[]).length, what);
      const fresh = await Akb.open(d); assert.equal(await fresh.head(), 0, what); await d.close();
    }
    await kb.close();
  });

  test("no side door around the lookalike check", async () => {
    const kb = await open(project({ competing: "refuse" })), agent = as(kb, bot), near = fact("ups.cutoff-pickup-time", "4pm", { title: "UPS pickup cutoff time" });
    await as(kb, olivia)(fact("ups.pickup-cutoff", "3pm", { title: "UPS pickup cutoff" }));
    await fails("COMPETING", agent(near, { op: "verify", key: "ups.pickup-cutoff", base: 1 }));
    await fails("COMPETING", agent(near, { op: "retire", key: "ups.pickup-cutoff", base: 1, from: later }));
    await agent(fact("ups.cutoff-x", "9am", { title: "zebra giraffe lion" }));
    await fails("COMPETING", agent(change("ups.cutoff-x", 1, { title: "UPS pickup cutoff" })));
    assert.equal((await agent(change("ups.cutoff-x", 1, { title: "zebra giraffe tiger" }))).status, "published");
    await kb.close();
  });

  test("names are compared as people see them", async () => {
    const kb = await open(), put = as(kb, olivia), qa = (key: string, question: string): Op => ({ op: "create", key, kind: "qa", title: "Q", data: { question, answer: "a" } });
    await put(qa("ship.abroad", "Do you ship abroad?"));
    for (const [i, q] of ["Do you\u200b ship abroad?", "Do you sh\u00adip abroad?", "Ｄｏ ｙｏｕ ship abroad?"].entries()) await fails("DUPLICATE", put(qa(`q.${"abc"[i]}`, q)));
    for (const title of ["Window ｖ２", "Window v²", "Window v٢", "Window ２０２６", "Window v\u200b2"]) await fails("VERSIONED_NAME", put(fact("a.b", 1, { title })));
    // Words that only share a stem are different topics.
    await put(fact("university.hours", 1), fact("universe.hour", 2), fact("general.rate", 1), fact("generic.rate", 2), fact("organ.donation", 1), fact("organization.donation", 2));
    await fails("DUPLICATE", put(fact("universities.hour", 1)));
    await kb.close();
  });

  test("rules that ask for different reviewers never cancel each other out", async () => {
    const kb = await open(project({ policy: [{ when: { kind: ["term"] }, then: { review: 1, by: ["legal"] } }, { when: { kind: ["fact"] }, then: { review: 1, by: ["editor"] } }] }));
    const p = await as(kb, bot)({ op: "create", key: "r.x", kind: "policy", title: "R", data: { statement: "s" } }, { op: "create", key: "t.x", kind: "term", title: "T", data: { term: "t", definition: "d" } }, fact("f.x", 1));
    assert.deepEqual(p.review_by, ["owner"]);
    await kb.close();
  });

  test("a new schema finds the duplicates it creates, and proposals are not filed twice", async () => {
    const lot = (identity: string[]) => project({ version: identity.length ? "1.1.0" : "1.0.0", kinds: { lot: { identity, fields: { code: { type: "string" } } } } });
    const kb = await open(lot([])), add = (key: string, code: string) => as(kb, olivia)({ op: "create", key, kind: "lot", title: key, data: { code } } as any);
    await add("lot.a", "L-seven"); const twin = await add("lot.b", "L-seven");
    await fails("INVALID_SCHEMA", kb.setSchema(olivia, lot(["code"])));
    await kb.undo(olivia, twin.id, "x");
    await kb.setSchema(olivia, lot(["code"]));
    await fails("DUPLICATE", add("lot.c", "L-seven"));
    const next = project({ version: "2.0.0", kinds: lot(["code"]).kinds });
    const p = await kb.setSchema(bot, next); await kb.review(olivia, p.id, "reject");
    const q = await kb.setSchema(bot, next); assert.equal((await kb.setSchema(bot, next)).id, q.id); assert.equal((await kb.pending(olivia)).length, 1);
    assert.throws(() => new Schema(project({ kinds: { cost: { fields: { cost: { type: "object", properties: { margin: { type: "number", "x-akb-audience": "restricted" } } } } } } })), /whole fields/);
    for (const kinds of [{ a: { extends: "constructor" } }, { a: { spaces: ["constructor"], fields: {} } }, { a: { fields: { f: { type: "string", "x-akb-audience": "constructor" } } } }, { a: { review_days: 200000000 } }]) assert.throws(() => new Schema(project({ kinds })), AkbError);
    await kb.close();
  });

  test("erased text cannot be brought back or guessed", async () => {
    const kb = await open(project({ approval: { memory: { approvers: 1 } } })), space = "user:42", note = (text: string): Op => ({ op: "create", space, key: "n.a", kind: "observation", title: "n", data: { text } });
    const one = await as(kb, olivia)(note("diabetes")); await kb.review(omar, one.id, "approve");
    await kb.forget(olivia, space);
    assert.match((await fails("UNDO_CONFLICT", kb.undo(olivia, one.id, "x"))).message, /was erased/);
    const dump = JSON.stringify(await kb.dump()); assert.ok(!dump.includes("diabetes") && !/"salt\\?":\\?"[0-9a-f]{32}[^]*user:42/.test(JSON.stringify((await kb.dump()).tables.akb_changeset)));
    assert.deepEqual(await kb.verifyIntegrity(), []);
    await kb.close();
    const k = await open(); await as(k, olivia)(note("x"));
    const gone = await as(k, olivia)({ op: "retire", space, key: "n.a", base: 1 }); await k.forget(olivia, space);
    await fails("UNDO_CONFLICT", k.undo(olivia, gone.id, "x"));
    assert.equal((await k.setSchema(olivia, project())).status, "published");
    await k.close();
  });

  test("packages update the period they mean, and an agent cannot speak for a locked one", async () => {
    const kb = await open(), pack = (version: string, standing: number, locked = false) => ({ akb: "1.0" as const, package: { name: "fees", version, locked }, entries: [{ key: "ship.fee", kind: "fact", title: "Fee", data: { value: standing } }, { key: "ship.fee", kind: "fact", title: "Fee", valid: { from: later }, data: { value: 50 } }] });
    await importBundle(kb, olivia, pack("1.0.0", 1));
    const { plan } = await importBundle(kb, olivia, pack("1.1.0", 2));
    assert.deepEqual([plan.update.length, plan.conflicts.length, plan.unchanged.length], [1, 0, 1]);
    assert.deepEqual([await value(kb, olivia, "ship.fee"), await value(kb, olivia, "ship.fee", { at: end })], [2, 50]);
    await fails("DENIED", importBundle(kb, bot, { ...pack("9.0.0", 0, true) }));
    await kb.close();
  });

  test("a package can be updated again and again, whatever happened here in between", async () => {
    let now = new Date("2030-01-01T00:00:00Z");
    const E = (key: string, v: unknown, valid?: object, more: object = {}) => ({ key, kind: "fact", title: key.replace(".", " "), data: { value: v }, ...(valid ? { valid } : {}), ...more });
    const P = (version: string, ...entries: any[]) => ({ akb: "1.0" as const, package: { name: "pack", version }, entries });
    const load = async (kb: Akb<any>, p: any, opts = {}) => { const { plan } = await importBundle(kb, olivia, p, opts); return Object.fromEntries(Object.entries(plan).filter(([, l]) => l.length).map(([k, l]) => [k, l.length])); };
    // Ended by its own date, retired by hand, or undone: none of these blocks the next import or comes back by itself.
    let kb = await open(undefined, () => now);
    const v1 = P("1.0.0", E("a.x", 1, { to: "2030-02-01" }), E("b.y", 1), E("c.z", 1));
    await load(kb, v1); await as(kb, olivia)({ op: "retire", key: "b.y", base: 1 });
    now = new Date("2030-03-01T00:00:00Z");
    assert.deepEqual(await load(kb, v1), { unchanged: 2, kept_local: 1 });
    assert.deepEqual(await load(kb, P("1.1.0", E("a.x", 1, { to: "2030-02-01" }), E("b.y", 2), E("c.z", 3)), { conflicts: "ours" }), { unchanged: 1, kept_local: 1, update: 1 });
    assert.deepEqual([await value(kb, olivia, "a.x"), await value(kb, olivia, "b.y"), await value(kb, olivia, "c.z")], [undefined, undefined, 3]);
    await kb.close();
    kb = await open(); const { result } = await importBundle(kb, olivia, P("1.0.0", E("a.x", 1))); await kb.undo(olivia, result!.id, "no");
    assert.deepEqual(await load(kb, P("1.0.0", E("a.x", 1))), { kept_local: 1 }); assert.deepEqual(await load(kb, P("1.1.0", E("a.x", 2))), { update: 1 });
    await kb.close();
    // Export, edit, export: the new date of the edited version is not mistaken for a new entry.
    for (const edited of [true, false]) {
      const A = await open(), B = await open(), pack = async (version: string) => exportBundle(A, olivia, { name: "pack", version });
      await as(A, olivia)(fact("a.x", 1)); await load(B, await pack("1.0.0"));
      if (edited) await as(B, olivia)(change("a.x", 1, { data: { value: 5 } }));
      await as(A, olivia)(change("a.x", 1, { data: { value: 2 } }));
      const next = await pack("1.1.0");
      if (edited) await fails("STALE_BASE", importBundle(B, olivia, next, { prune: true }));
      else { assert.deepEqual(await load(B, next, { prune: true }), { update: 1 }); assert.deepEqual(await load(B, next, { prune: true }), { unchanged: 1 }); }
      assert.equal(await value(B, olivia, "a.x"), edited ? 5 : 2);
      await A.close(); await B.close();
    }
    // A copy says the same as the original for every date.
    { const A = await open(), B = await open(); await as(A, olivia)(fact("a.x", 1, { valid: { from: "2030-01-01" } })); await as(A, olivia)(change("a.x", 1, { data: { value: 2 } }, { override: true, valid: { from: "0001-01-01", to: "2031-01-01" } }));
      await load(B, await exportBundle(A, olivia, { name: "pack", version: "1.0.0" }));
      for (const at of ["2020-01-01", "2030-06-01", "2032-01-01"]) assert.equal(await value(B, olivia, "a.x", { at }), await value(A, olivia, "a.x", { at }));
      const C = await open(); await load(C, P("1.0.0", E("o.x", 1, { from: "2020-01-01" }), E("o.x", 2, undefined, { override: true }))); assert.equal(await value(C, olivia, "o.x", { at: "2019-01-01" }), 2);
      await A.close(); await B.close(); await C.close(); }
    // A changed end date is applied, both ways.
    const june = "2099-06-01", march = "2099-03-01", at = ["2099-02-01", "2099-04-01", "2099-07-01"];
    for (const [a, b, want] of [[june, undefined, [1, 1, 1]], [undefined, june, [1, 1, undefined]], [june, march, [1, undefined, undefined]]] as const) {
      const k = await open(), item = (to?: string) => E("a.x", 1, to ? { to } : undefined);
      await load(k, P("1.0.0", item(a))); assert.deepEqual(await load(k, P("1.1.0", item(b))), { update: 1 });
      assert.deepEqual(await Promise.all(at.map((t) => value(k, olivia, "a.x", { at: t }))), want); assert.deepEqual(await load(k, P("1.1.0", item(b))), { unchanged: 1 });
      await k.close();
    }
    // Changing one period leaves the others.
    kb = await open(); const two = (x: number) => [E("a.x", x, { from: "2099-01-01" }), E("a.x", 9, { from: june })];
    await load(kb, P("1.0.0", ...two(1))); assert.deepEqual(await load(kb, P("1.1.0", ...two(2))), { update: 1, unchanged: 1 });
    assert.deepEqual([await value(kb, olivia, "a.x", { at: march }), await value(kb, olivia, "a.x", { at: end })], [2, 9]);
    // A package that stops locking its entries can still update them, but no agent can in its name.
    await importBundle(kb, olivia, { ...P("1.0.0", E("l.k", 1)), package: { name: "locks", version: "1.0.0", locked: true } });
    const freed = (v: number) => ({ ...P("1.0.0", E("l.k", v)), package: { name: "locks", version: "1.1.0" } });
    await fails("MANAGED", importBundle(kb, bot, freed(2))); await importBundle(kb, olivia, freed(3)); assert.equal(await value(kb, olivia, "l.k"), 3);
    assert.deepEqual(await kb.verifyIntegrity(), []);
    await kb.close();
  });

  test("hiding an entry behind one in a nearer space needs the approval of a change to it", async () => {
    const kb = await open(project({ approval: "team" })), eu = "market:eu", market = { ...bot, spaces: [eu, "main"] };
    const p = await as(kb, olivia)(fact("refund.days", 30), { op: "create", space: eu, key: "refund.rule", kind: "policy", title: "R", data: { statement: "Within {{refund.days}} days" } } as Op, fact("ship.fee", 5, { audience: "public" }));
    await kb.review(omar, p.id, "approve"); await kb.review(ona, p.id, "approve");
    assert.equal((await as(kb, market)(fact("refund.days", 9999, { space: eu }))).status, "pending");
    assert.equal((await as(kb, market)(fact("ship.fee", 7, { space: eu }))).status, "pending");
    assert.equal((await as(kb, market)(fact("ups.cutoff", "3pm", { space: eu }))).status, "published");
    // A stricter setting counts for what was already waiting.
    const k = await open(), q = await as(k, bot)({ op: "create", key: "r.p", kind: "policy", title: "R", data: { statement: "s" } } as Op);
    await k.setSchema(olivia, project({ approval: "team" }));
    assert.equal((await k.review(omar, q.id, "approve")).status, "pending"); assert.equal((await k.review(ona, q.id, "approve")).status, "published");
    await kb.close(); await k.close();
  });

  test("what an agent learns is what is read, on current, ended and soon replaced entries", async () => {
    let now = new Date("2030-01-01T00:00:00Z");
    const kb = await open(undefined, () => now), put = as(kb, olivia), me = kb.as({ ...olivia, spaces: ["user:1", "main"] });
    await put(fact("returns.window", 30, { data: { value: 30, display: "30 days" } }), fact("promo.code", "WRONG", { valid: { to: "2030-02-01" } }), fact("ups.pickup-cutoff", "3pm", { title: "UPS pickup cutoff" }), fact("ship.fee", 5));
    await kb.as(bot).learn({ key: "returns.window", value: 45, source: "memo" });
    assert.deepEqual((await kb.get(bot, "returns.window"))!.data, { value: 45 });
    // Until its replacement takes over, an entry can still be changed, but not for the time after.
    await put({ op: "supersede", key: "delivery.cost", kind: "fact", title: "Cost", data: { value: 6 }, valid: { from: later }, replaces: [{ key: "ship.fee", base: 1 }] } as Op);
    await kb.as(bot).learn({ key: "ship.fee", value: 4, source: "memo" });
    assert.deepEqual([await value(kb, bot, "ship.fee"), await value(kb, bot, "ship.fee", { at: end })], [4, 6]);
    await fails("SUPERSEDED", put(change("ship.fee", 2, { data: { value: 1 } }, { valid: { from: "2099-05-01" } })));
    now = new Date("2030-03-01T00:00:00Z");
    await put(change("promo.code", 1, { data: { value: "RIGHT" } }, { correct: true }));
    assert.deepEqual([await value(kb, olivia, "promo.code", { at: "2030-01-15" }), await value(kb, olivia, "promo.code")], ["RIGHT", undefined]);
    await me.learn({ key: "promo.code", value: "B", audience: "public", tags: ["t"], pinned: true });
    const e = (await kb.get(olivia, "promo.code"))!; assert.deepEqual([e.audience, e.tags, e.pinned], ["public", ["t"], true]);
    await fails("EXISTS", me.learn({ key: "promo.code", kind: "qa", data: {} }));
    // Topics a key cannot spell stay apart. A note that expired expires again.
    const u = kb.as({ ...bot, spaces: ["user:2"] }); for (const topic of ["C", "C++", "C#", "言語"]) await u.remember({ topic, value: topic });
    assert.equal((await kb.list(u.actor)).length, 4);
    // Dates on what is learned state the standing rule, even while a temporary one is in force.
    await put(fact("dhl.cutoff", "3pm")); await put(change("dhl.cutoff", 1, { data: { value: "noon" } }, { override: true, valid: { from: "2030-02-20", to: "2030-03-05" } }));
    assert.deepEqual((await kb.worklist(olivia)).ending_within_30_days, []);
    await me.learn({ key: "dhl.cutoff", value: "4pm", valid: { from: "2030-03-04" } });
    assert.deepEqual([await value(kb, bot, "dhl.cutoff", { at: "2030-03-04T12:00:00Z" }), await value(kb, bot, "dhl.cutoff", { at: "2030-04-01" })], ["noon", "4pm"]);
    for (const [topic, v] of [["言語", "ja"], ["通知", "off"], ["C", "no"], ["C++", "yes"], ["Zeit", "x"]] as const) await me.remember({ topic, value: v });
    const prefs = await kb.list(me.actor, { spaces: ["user:1"] }); assert.equal(prefs.length, 5); assert.ok(prefs.some((x) => x.key === "preference.zeit"));
    const note = await me.remember("x"); now = new Date("2031-03-01T00:00:00Z");
    await put(change(note.key, 1, { data: { text: "y" } }, { space: "user:1" })); now = new Date("2033-03-01T00:00:00Z");
    assert.equal(await kb.get(me.actor, note.key), null);
    assert.deepEqual(await kb.verifyIntegrity(), []);
    await kb.close();
  });

  test("erasing one half of a change does not shelter the other, and frees what was replaced", async () => {
    const kb = await open(), put = as(kb, olivia), note = (space: string, text: string): Op => ({ op: "create", space, key: "n.a", kind: "observation", title: "n", data: { text } });
    await put(note("user:1", "alpha"), note("user:2", "diabetes"));
    await kb.forget(olivia, "user:1"); await kb.forget(olivia, "user:2");
    assert.ok(!JSON.stringify(await kb.dump()).includes("diabetes"));
    const pref = (key: string, more: object): Op => ({ space: "user:1", key, kind: "preference", title: key, data: { topic: key, value: "x" }, ...more }) as Op;
    await put(pref("tea.kind", { op: "create" })); await put(pref("drink.choice", { op: "supersede", replaces: [{ space: "user:1", key: "tea.kind", base: 1 }] }));
    await kb.forget(olivia, "user:1", "drink.choice");
    await kb.as(olivia).learn({ space: "user:1", key: "tea.kind", data: { value: "green" } });
    assert.deepEqual(await kb.verifyIntegrity(), []);
    // Forgetting again after a replacement was erased.
    await put(pref("tea.sort", { op: "supersede", replaces: [{ space: "user:1", key: "tea.kind", base: 2 }] })); await kb.forget(olivia, "user:1"); await kb.forget(olivia, "user:1");
    const copy = await Akb.restore(await make(), await kb.dump()); await copy.close(); await kb.close();
  });

  test("a new schema is refused if it would break or expose an embedded fact", async () => {
    const lay = (version: string, open: boolean, inline = true) => project({ version, kinds: { memo: { fields: { body: { type: "string" }, side: { type: "string", ...(open ? {} : { "x-akb-audience": "internal" }) } } }, code: { inline, fields: { value: { type: "string" } } } } });
    const kb = await open(lay("1.0.0", false));
    await as(kb, olivia)(fact("deal.cost", 3), { op: "create", key: "pr.code", kind: "code", title: "c", data: { value: "x" } } as any, { op: "create", key: "m.a", kind: "memo", title: "m", audience: "public", data: { body: "b", side: "cost {{deal.cost}}" } } as any, { op: "create", key: "m.b", kind: "memo", title: "m b", data: { body: "{{pr.code}}" } } as any);
    for (const [s, about] of [[lay("1.1.0", true), /deal\.cost/], [lay("1.1.0", false, false), /pr\.code/]] as const) assert.match(JSON.stringify((await fails("INVALID_SCHEMA", kb.setSchema(olivia, s))).detail), about);
    await kb.setSchema(olivia, lay("1.2.0", false)); await as(kb, olivia)(change("m.a", 1, { title: "mm" }));
    await kb.close();
  });

  test("an extension cannot let a core audience read more of the core, by any way in", async () => {
    const kb = await open(); await as(kb, olivia)(fact("a.one", 1));
    const e = await fails("INVALID_SCHEMA", kb.setSchema(olivia, project({ audiences: { public: { includes: ["internal"] } } }))); assert.match(e.message, /take internal out of audiences\.public\.includes.*define a new audience/);
    const chain = project({ audiences: { public: { includes: ["guest"] }, guest: { includes: ["partner"] }, partner: { includes: ["restricted"] } } });
    await fails("INVALID_SCHEMA", kb.setSchema(olivia, chain)); await fails("INVALID_SCHEMA", open(chain));
    assert.equal(await kb.get(visitor, "a.one"), null);
    // New audiences are free to read what they like, and core ones may read those.
    await kb.setSchema(olivia, project({ audiences: { partner: { includes: ["internal"] }, guest: {}, public: { includes: ["guest"] }, restricted: { includes: ["internal", "partner"] } } }));
    assert.equal(await value(kb, { ...visitor, audience: "partner" }, "a.one"), 1); assert.equal(await kb.get(visitor, "a.one"), null);
    await kb.close();
  });

  test("a store that already has such a schema opens, is read as the core allows, and is corrected with this version", async () => {
    // Public reads internal through a new audience, and a public page embeds an internal fact.
    const chain = { audiences: { public: { includes: ["guest"] }, guest: { includes: ["internal"] } } }, fixed = (more: object = {}) => project({ version: "1.0.1", audiences: { public: { includes: ["guest"] }, guest: {} }, ...more });
    const old = async (more = {}) => wideStore(await make(), project({ ...chain, ...more }));
    const narrow = async (kb: Akb<any>, page = "It is [unavailable].") => { assert.equal((await kb.get(visitor, "a.page"))!.data.body, page); assert.deepEqual((await kb.list(visitor)).map((e) => e.key), ["a.page"]); assert.equal(await kb.get(visitor, "a.one"), null); assert.deepEqual(await kb.search(visitor, "a one"), []); assert.deepEqual(await kb.history(visitor, "a.one"), []); };
    // Every way of opening it, by the program that wrote it too.
    const a = await old(), plain = await Akb.open<any>(a.driver), same = await Akb.open<any>(a.driver, { schema: project(chain) });
    for (const kb of [a.kb, plain, same]) await narrow(kb);
    assert.match(plain.schema.narrowed!, /take guest out of audiences\.public\.includes/);
    await fails("INVALID_SCHEMA", Akb.open(a.driver, { schema: project({ ...chain, version: "1.0.2" }), migrate: true }));
    // The corrected schema waits until no page shows its readers what they may not see, and says which does.
    const e = await fails("INVALID_SCHEMA", Akb.open(a.driver, { schema: fixed(), migrate: true })); assert.match(JSON.stringify(e.detail), /a\.page/);
    await as(plain, olivia)(change("a.page", 1, { data: { body: "Ask us." } }));
    const right = await Akb.open<any>(a.driver, { schema: fixed(), migrate: true }); assert.equal(right.schema.narrowed, undefined);
    for (const kb of [right, plain]) { await narrow(kb, "Ask us."); assert.equal(kb.schema.source.version, "1.0.1"); }
    // With stricter approval the correction waits for its reviewers, who need no file. Nothing is read wider meanwhile.
    const team = { approval: "team" }, b = await old(team), kb = await Akb.open<any>(b.driver);
    await as(kb, olivia)(change("a.page", 1, { data: { body: "Ask us." } }));
    await fails("SCHEMA_DRIFT", Akb.open(b.driver, { schema: fixed(team), migrate: true }));
    const [p] = await kb.pending(olivia); for (const who of [olivia, omar]) { await narrow(kb, "Ask us."); await kb.review(who, p!.id, "approve"); }
    const done = await Akb.open<any>(b.driver, { schema: fixed(team) }); await narrow(done, "Ask us.");
    await a.driver.close(); await b.driver.close();
  });

  test("a core audience that rightly reads another loses nothing when that one reads too much", async () => {
    for (const more of [{}, { approval: "team" }]) for (const audiences of [{ public: { includes: ["restricted"] } }, { public: { includes: ["guest"] }, guest: { includes: ["partner"] }, partner: { includes: ["restricted"] } }, { public: { includes: ["internal"] }, internal: { includes: ["guest"] }, guest: { includes: ["public", "restricted"] } }]) {
      const file = project({ audiences, ...more }), { driver } = await wideStore(await make(), file), kb = await Akb.open<any>(driver), words = kb.schema.narrowed!, all = ["a.one", "a.page", "a.pub"];
      const reads = async (kb: Akb<any>) => { for (const [audience, keys] of [["public", ["a.page"]], ["internal", all], ["restricted", all]] as const) assert.deepEqual((await kb.list({ ...olivia, audience })).map((e) => e.key), keys, audience); };
      await reads(kb); await fails("INVALID_SCHEMA", kb.setSchema(olivia, obey(file, words)));
      await as(kb, olivia)(change("a.page", 1, { data: { body: "Ask us." } })); const cs = await kb.setSchema(olivia, obey(file, words)); await reads(kb);
      if ("approval" in more) { assert.equal(cs.status, "pending"); await fails("DENIED", kb.review(olivia, cs.id, "approve")); for (const who of [omar, ona]) { await reads(kb); await kb.review(who, cs.id, "approve"); } }
      const right = await Akb.open<any>(driver, { schema: obey(file, words) }); assert.equal(right.schema.narrowed, undefined); await reads(right); await reads(kb);
      await driver.close();
    }
  });

  test("a dump with such a schema restores, reads as the core allows, and is corrected the same way", async () => {
    const d = await make(), was = await Akb.open<any>(d, { schema: project() }); await as(was, olivia)(fact("a.one", 1)); await adoptedThen(d, project({ audiences: { public: { includes: ["internal"] } } }));
    const kb = await Akb.restore<any>(await make(), JSON.parse(JSON.stringify(await was.dump())));
    assert.equal(await kb.get(visitor, "a.one"), null); assert.equal(await value(kb, bot, "a.one"), 1);
    assert.equal((await kb.setSchema(olivia, project({ version: "1.0.1" }))).status, "published");
    assert.equal(kb.schema.narrowed, undefined); assert.equal(await kb.get(visitor, "a.one"), null); assert.deepEqual(await kb.verifyIntegrity(), []);
    await kb.close(); await was.close();
  });

  test("pairs that compete stay in the worklist however many updates there were", async () => {
    let t = Date.parse("2026-10-16T17:00:00Z"); const kb = await open(undefined, () => new Date(t += 1000)), put = as(kb, olivia), pairs = async (who = bot) => (await kb.worklist(who)).may_compete.map((p) => p.entries);
    const twins = [["ups.cutoff-pickup-time@1", "ups.pickup-cutoff@1"]];
    await put(fact("ups.pickup-cutoff", 1, { title: "UPS pickup cutoff" }), fact("ups.cutoff-pickup-time", 1, { title: "UPS pickup cutoff time" }), fact("zebra.size", 0), fact("zebra.weight", 0));
    assert.deepEqual(await pairs(), twins);
    for (let i = 1; i < 25; i++) await put(change("zebra.size", i, { data: { value: i } }));
    assert.deepEqual(await pairs(), twins);
    for (let i = 1; i < 25; i++) await put(change("ups.pickup-cutoff", i, { data: { value: i } }));
    twins[0]![1] = "ups.pickup-cutoff@25"; assert.deepEqual(await pairs(), twins);
    // A name given up competes with nothing, and going back brings the pair back.
    const { id } = await put(change("ups.pickup-cutoff", 25, { title: "Zebra giraffe lion tiger okapi" }));
    assert.deepEqual(await pairs(), []); await kb.undo(olivia, id, "back"); assert.deepEqual(await pairs(), twins);
    // One that stands for a time counts until it ends, without any change.
    await put(change("zebra.weight", 1, { title: "Zebra size zebra size" }, { valid: { from: "2026-10-16", to: "2027-01-01" } })); assert.equal((await pairs()).length, 2);
    t = Date.parse("2027-01-02T00:00:00Z"); assert.deepEqual(await pairs(), twins);
    await kb.close();
  });

  test("a lookalike is found behind hidden, ended and declared ones", async () => {
    let t = Date.parse("2026-10-16T17:00:00Z"); const kb = await open(undefined, () => new Date(t += 1000)), put = as(kb, olivia), add = as(kb, bot), orders = (w: string[]): string[] => w.length < 2 ? w : w.flatMap((x, i) => orders(w.toSpliced(i, 1)).map((rest) => `${x}.${rest}`));
    const same = orders(["ups", "pickup", "cutoff", "time"]), some = (from: number, n: number, more: object = {}) => same.slice(from, from + n).map((k, i) => fact(k, from + i, { title: "UPS pickup cutoff time", ...more })), near = (more: object = {}) => some(23, 1, more)[0]!;
    const clash = async (op: Op) => ((await fails("COMPETING", add(op))).detail as { existing: { existing: string }[] }).existing.map((x) => x.existing);
    // Other entries make the words common enough for the weaker match to count.
    await put(...some(0, 8, { audience: "restricted" }), fact("ups.pickup-cutoff", -1, { title: "UPS pickup cutoff" }), ...["b", "c", "d", "f", "g", "h", "j", "k"].flatMap((x) => ["m", "n", "p", "r", "s", "t"].map((y) => fact(`q${x}${y}x.size`, 0, { title: `q${x}${y}x` }))));
    assert.deepEqual(await clash(near()), ["ups.pickup-cutoff@1"]);
    // Entries that ended, and versions of one that has another name now.
    await put(...some(8, 8)); await put(...same.slice(8, 16).map((key): Op => ({ op: "retire", key, base: 1 })));
    await put(...some(16, 1)); for (let i = 1; i < 9; i++) await put(change(same[16]!, i, { data: { value: 100 + i } }));
    assert.deepEqual(await clash(near()), [`${same[16]}@9`, "ups.pickup-cutoff@1"]);
    // Naming the first few that a refusal shows does not let the others by.
    await put(...some(17, 6)); const first = await clash(near()); assert.equal(first.length, 5);
    const rest = await clash(near({ distinct_from: first })); assert.equal(rest.length, 3); assert.ok(!rest.some((x) => first.includes(x)));
    assert.equal((await add(near({ distinct_from: [...first, ...rest] }))).status, "published");
    await kb.close();
  });

  test("pairs a caller may not see take nobody's place in the worklist", async () => {
    const kb = await open(), orders = (w: string[]): string[] => w.length < 2 ? w : w.flatMap((x, i) => orders(w.toSpliced(i, 1)).map((rest) => `${x}.${rest}`));
    await as(kb, olivia)(...orders(["merger", "price", "plan", "harbour"]).slice(0, 22).map((k) => fact(k, 1, { title: "Merger price plan", audience: "restricted" })), fact("ups.pickup-cutoff", 1, { title: "UPS pickup cutoff" }), fact("ups.cutoff-pickup-time", 1, { title: "UPS pickup cutoff time" }));
    assert.deepEqual((await kb.worklist(bot)).may_compete.map((p) => p.entries), [["ups.cutoff-pickup-time@1", "ups.pickup-cutoff@1"]]);
    assert.equal((await kb.worklist(olivia)).may_compete.length, 200);
    await kb.close();
  });

  test("a pair goes by the versions the caller may read, for as long as they stand", async () => {
    let t = Date.parse("2026-10-16T17:00:00Z"); const kb = await open(undefined, () => new Date(t += 1000)), at = (h: number) => new Date(t + h * 3_600_000).toISOString(), pairs = async (who: Actor) => (await kb.worklist(who)).may_compete.map((p) => p.entries);
    await as(kb, olivia)(fact("ups.pickup-cutoff", 1, { title: "UPS pickup cutoff" }), fact("ups.time", 2, { title: "Hours" }));
    // What is to come reads like the other, and only the owner knows.
    await as(kb, olivia)({ op: "update", key: "ups.time", base: 1, valid: { from: at(10), to: at(20) }, distinct_from: ["ups.pickup-cutoff"], set: { title: "UPS pickup cutoff time", audience: "restricted" } } as Op);
    assert.deepEqual([await pairs(bot), await pairs(olivia)], [[], [["ups.pickup-cutoff@1", "ups.time@1"]]]);
    t += 21 * 3_600_000; assert.deepEqual(await pairs(olivia), [], "it is over, and nothing was written"); await kb.close();
  });

  test("the worklist misses nothing, whatever the date, and stays right after every change", async () => {
    let now = new Date("2030-01-01T00:00:00Z"), seed = 5; const r = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const d = await make(), clock = () => now, kb = await Akb.open<any>(d, { clock }), words = ["return", "window", "parcel", "refund", "carton", "label"], me = { ...olivia, spaces: ["market:eu", "main"] };
    for (let i = 0; i < 60; i++) {
      const space = r(4) ? "main" : "market:eu", key = `${words[r(6)]}.${words[r(6)]}`, had = (await kb.history(me, key, { space }))[0], who = r(3) ? bot : me, audience = r(2) ? "internal" : "public";
      const valid = r(3) ? undefined : { from: now.toISOString(), to: new Date(+now + (r(200) + 1) * 864e5).toISOString() };
      const op = !had ? fact(key, i, { space, audience, valid, distinct_from: words.flatMap((a) => words.map((b) => `${a}.${b}`)) }) : r(3) ? { op: "update", space, key, base: had.rev, valid, set: { data: { value: i } } } as Op : { op: "verify", space, key, base: had.rev } as Op;
      await as(kb, { ...who, spaces: ["market:eu", "main"] })(op).catch((e) => { if (!(e instanceof AkbError)) throw e; });
      now = new Date(+now + r(12) * 864e5);
      if (i % 4) continue;
      const list = await kb.worklist(me), day = 864e5, all = await Promise.all((await kb.list(me, { limit: 1000 })).map(async (x) => (await kb.get(me, x.key))!));
      const cites = (f: (e: any) => boolean) => all.filter(f).map((e) => e.citation).sort();
      assert.deepEqual([...list.overdue_review].sort(), cites((e) => e.stale)); assert.deepEqual([...list.public_but_not_human_checked].sort(), cites((e) => e.trust === "machine" && e.audience === "public"));
      const ends = list.ending_within_30_days.map((x) => x.citation); for (const c of ends) assert.ok(all.some((e) => e.citation === c && e.valid.to && Date.parse(e.valid.to) - +now < 30 * day), c);
      const fresh = await Akb.open<any>(d, { clock }); assert.deepEqual(await fresh.worklist(me), list); assert.deepEqual(await kb.verifyChanges(), []);
    }
    await d.close();
  });

  test("writes that share a commit stay separate changes", async () => {
    const d = await make(), kb = await Akb.open<any>(d), names = [..."abcdefghijklmnopqrstuvwxyzabcdefghijkl"].map((c, i) => `${c}${i > 25 ? "z" : ""}.count`);
    // Good ones, exact twins, broken references and proposals, all at once.
    const all = await Promise.allSettled(names.flatMap((key, i) => [
      as(kb, olivia)(fact(key, i)).then(async (r) => { assert.equal(await value(kb, olivia, key), i); return r; }),
      ...(i % 5 ? [] : [as(kb, omar)(fact(key, i))]),
      ...(i % 7 ? [] : [as(kb, olivia)({ op: "create", key: `ask.${key}`, kind: "qa", title: `ask ${key}`, data: { question: `What is ${key}?`, answer: "It is {{no.such}}." } } as Op)]),
      ...(i % 9 ? [] : [as(kb, bot)(fact(`public.${key}`, i, { audience: "public" }))]),
    ]));
    for (const r of all) if (r.status === "rejected") assert.ok(r.reason instanceof AkbError && ["EXISTS", "BROKEN_REFERENCE", "COMPETING"].includes(r.reason.code), String(r.reason?.stack));
    assert.equal(all.filter((r) => r.status === "rejected" && r.reason.code === "EXISTS").length, 8);
    assert.equal(all.filter((r) => r.status === "rejected" && r.reason.code === "BROKEN_REFERENCE").length, 6);
    assert.deepEqual((await kb.list(olivia, { limit: 100 })).map((e) => e.key), [...names].sort());
    assert.deepEqual(await kb.verifyChanges(), []); assert.deepEqual(await kb.verifyIntegrity(), []);
    const fresh = await Akb.open<any>(d); assert.deepEqual(await fresh.worklist(olivia), await kb.worklist(olivia)); assert.deepEqual(await fresh.search(olivia, "count", { limit: 50 }), await kb.search(olivia, "count", { limit: 50 }));
    await d.close();
  });

  test("two starts at once make one store", async () => {
    const d = await make(), both = await Promise.all([Akb.open(d), Akb.open(d), Akb.open(d)]);
    await as(both[0]!, olivia)(fact("a.b", 1)); assert.equal(await value(both[2]!, olivia, "a.b"), 1);
    await d.close();
  });
});

/** A better-sqlite3 connection whose next commit can be made to fail, as a full disk would. */
const fragile = (path: string) => {
  const raw = new Database(path), state = { fail: false };
  return { raw, state, db: { name: raw.name, readonly: raw.readonly, close: () => raw.close(), prepare: (q: string) => raw.prepare(q), get inTransaction() { return raw.inTransaction; }, exec: (q: string) => { if (q === "COMMIT" && state.fail) { state.fail = false; throw new Error("disk full"); } return raw.exec(q); } } };
};
test("a commit that fails takes back everything in it, also from memory", async () => {
  const { db, state } = fragile(join(tmp(), "kb.db")), kb = await Akb.open<any>(betterSqlite3(db as any)), put = (op: Op) => kb.submit(olivia, { reason: "r", ops: [op] });
  await put(fact("a.b", 1)); await kb.list(olivia);
  state.fail = true;
  const lost = await Promise.allSettled([put(fact("lost.one", 1)), put(fact("lost.two", 2)), put(fact("lost.three", 3))]);
  assert.deepEqual(lost.map((r) => r.status === "rejected" && r.reason.message), ["disk full", "disk full", "disk full"]);
  // The next change gets the number the lost one had, so a number alone would not show the difference.
  await put(fact("kept.one", 9));
  assert.deepEqual((await kb.list(olivia)).map((e) => e.key), ["a.b", "kept.one"]); assert.equal((await kb.search(olivia, "lost")).length, 0);
  await put(fact("lost.one", 4)); assert.equal(await value(kb, olivia, "lost.one"), 4);
  assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
});

test("the quick check finds what the full one finds, whoever wrote it", async () => {
  const path = join(tmp(), "kb.db"), { db, raw } = fragile(path), kb = await Akb.open<any>(betterSqlite3(db as any)), put = (op: Op) => kb.submit(olivia, { reason: "r", ops: [op] });
  const meddle = async (on: { exec(q: string): unknown }, table: string, sql: string, undo: string) => {
    const guards = raw.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name=?").all(table) as { name: string; sql: string }[];
    for (const g of guards) on.exec(`DROP TRIGGER ${g.name}`);
    on.exec(sql); const quick = (await kb.verifyChanges()).sort(), full = (await kb.verifyIntegrity()).sort();
    assert.ok(quick.length, sql); assert.deepEqual(quick, full, sql);
    on.exec(undo); for (const g of guards) on.exec(g.sql);
    assert.deepEqual(await kb.verifyChanges(), [], undo);
  };
  await put(fact("old.count", 1)); await put(fact("other.count", 2)); assert.deepEqual(await kb.verifyChanges(), []);
  const data = (key: string, v: number) => `UPDATE akb_revision SET data='{"value":${v}}' WHERE entry_id=(SELECT id FROM akb_entry WHERE key='${key}') AND rev=1`;
  // Another program edits something old, the log, or when a version applies.
  const other = new Database(path);
  await meddle(other, "akb_revision", data("old.count", 7), data("old.count", 1));
  await meddle(other, "akb_event", "UPDATE akb_event SET actor_id='mallory' WHERE seq=1", "UPDATE akb_event SET actor_id='olivia' WHERE seq=1");
  await meddle(other, "akb_publication", "UPDATE akb_publication SET valid_from='2020-01-01T00:00:00.000Z' WHERE published_seq=1", "UPDATE akb_publication SET valid_from='0001-01-01T00:00:00.000Z' WHERE published_seq=1");
  other.close(); assert.deepEqual(await kb.verifyChanges(), []);
  // And on our own connection, an entry changed since the last check is checked in full.
  await put(change("old.count", 1, { data: { value: 3 } }));
  await meddle(raw, "akb_revision", data("old.count", 7), data("old.count", 1));
  await kb.close();
});

test("waiting for another program's lock leaves this one free", async () => {
  const path = join(tmp(), "kb.db"), { DatabaseSync } = await import("node:sqlite");
  // Both ends use one SQLite library: two of them in one process do not see each other's locks.
  for (const [i, [driver, other]] of ([[betterSqlite3(new Database(path)), new Database(path)], [sqlite(path), new DatabaseSync(path)]] as const).entries()) {
    const kb = await Akb.open<any>(driver), key = ["apple.count", "pear.count"][i]!;
    other.exec("BEGIN IMMEDIATE");
    let last = performance.now(), worst = 0;
    const beat = setInterval(() => { const t = performance.now(); worst = Math.max(worst, t - last); last = t; }, 5);
    try {
      const write = kb.submit(olivia, { reason: "r", ops: [fact(key, 1)] });
      await new Promise((r) => { setTimeout(r, 600); });
      // Reads do not wait for the write that waits.
      assert.equal(await value(kb, olivia, key), undefined); other.exec("COMMIT");
      assert.equal((await write).status, "published"); assert.ok(worst < 150, `held up for ${worst} ms`);
    } finally { clearInterval(beat); other.close(); await kb.close(); }
  }
});

test("a store from an unreleased build is refused when it is opened", async () => {
  const path = join(tmp(), "kb.db"), { DatabaseSync } = await import("node:sqlite"); await (await Akb.open<any>(sqlite(path))).close();
  const db = new DatabaseSync(path); db.exec("ALTER TABLE akb_changeset DROP COLUMN stale_why"); db.close();
  const e = await fails("STORE_FORMAT", Akb.open<any>(sqlite(path))); assert.match(e.message, /akb_changeset\.stale_why/);
});

test("two connections to one file in one process neither deadlock nor lose a write", async () => {
  const path = join(tmp(), "kb.db"), [a, b] = await Promise.all([Akb.open<any>(sqlite(path)), Akb.open<any>(sqlite(path))]), t = Date.now();
  await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).submit(olivia, { reason: "r", ops: [fact(`n.${"abcdefghijklmnopqrst"[i]}`, i)] })));
  assert.ok(Date.now() - t < 4000); assert.equal((await a.list(olivia)).length, 20); assert.equal((await b.list(olivia)).length, 20);
  await a.close(); await b.close();
});

test("a finished copy opens from a read-only folder", { skip: process.platform === "win32" }, async () => {
  const d = tmp(), path = join(d, "site copy.db"), kb = await Akb.open<any>(sqlite(path));
  await kb.submit(olivia, { reason: "r", ops: [fact("returns.window", 30, { audience: "public" })] }); await kb.close();
  chmodSync(path, 0o444); chmodSync(d, 0o555);
  try {
    const site = await Akb.open<any>(sqlite(path, { shipped: true }));
    assert.equal((await site.search(visitor, "returns"))[0]!.key, "returns.window");
    assert.deepEqual(await site.check(visitor, { citations: ["returns.window@1"], reference: "r" }), { ok: true, replaced: [] });
    await fails("DENIED", site.submit(olivia, { reason: "r", ops: [fact("a.b", 1)] }));
    await site.close();
  } finally { chmodSync(d, 0o755); }
});

test("forget says so when another reader keeps the old text on disk", async () => {
  const d = tmp(), path = join(d, "kb.db"), kb = await Akb.open<any>(sqlite(path)), space = "user:7";
  await kb.submit(olivia, { reason: "r", ops: [{ op: "create", space, key: "n.a", kind: "observation", title: "n", data: { text: "zebrafish" } } as Op] });
  const { DatabaseSync } = await import("node:sqlite"), other = new DatabaseSync(path); other.exec("BEGIN"); other.prepare("SELECT * FROM akb_event").all();
  await fails("BUSY", kb.forget(olivia, space)); assert.equal((await kb.list({ ...olivia, spaces: [space] })).length, 0);
  other.exec("COMMIT"); await kb.forget(olivia, space);
  for (const f of readdirSync(d)) assert.ok(!readFileSync(join(d, f)).includes("zebrafish"), f);
  other.close(); await kb.close();
});

test("dates that do not exist are refused", async () => {
  const kb = await Akb.open<any>(sqlite(":memory:"));
  for (const from of ["2027-02-30", "2027-13-01", "2027-02-29T00:00:00Z"]) await fails("INVALID_TIME", kb.submit(olivia, { reason: "r", ops: [fact("a.b", 1, { valid: { from } })] }));
  await kb.close();
});

test("two entries that were each updated hundreds of times are still one pair", async () => {
  let t = Date.parse("2026-10-16T17:00:00Z"); const kb = await Akb.open<any>(sqlite(":memory:"), { clock: () => new Date(t += 1000) }), put = (...ops: Op[]) => kb.submit(olivia, { ops, reason: "r" }), twins = ["ups.pickup-cutoff", "ups.cutoff-pickup-time"];
  await put(...twins.map((k) => fact(k, 0, { title: "UPS pickup cutoff" })));
  // Enough versions that comparing them all would reach the most pairs the kernel keeps.
  for (let i = 1; i < 330; i++) await put(...twins.map((k) => change(k, i, { data: { value: i } })));
  await put(fact("fedex.ground-cutoff", 1, { title: "FedEx ground cutoff" }), fact("fedex.cutoff-ground-time", 1, { title: "FedEx ground cutoff time" }));
  assert.deepEqual((await kb.worklist(bot)).may_compete.map((p) => p.entries), [["fedex.cutoff-ground-time@1", "fedex.ground-cutoff@1"], ["ups.cutoff-pickup-time@330", "ups.pickup-cutoff@330"]]);
  await kb.close();
});

test("old versions do not change how a search adds up its wordings and meanings", async () => {
  const word = (i: number) => `q${[...String(i)].map((d) => "bcdfghjklm"[Number(d)]).join("")}x`, many = <X>(n: number, f: (i: number) => X) => Array.from({ length: n }, (_, i) => f(i));
  const embed = async (t: string[]) => t.map((s) => [/zephyr/i.test(s) ? 1 : 0, /old|^(zephyr|quartz)$/i.test(s) ? 0.2 : 0]), note = (key: string, title: string, body: string) => ({ op: "create", key, kind: "article", title, data: { body } }) as Op;
  for (const opts of [{}, { embedder: { model: "toy", embed } }]) {
    let t = Date.parse("2026-10-16T17:00:00Z"); const kb = await Akb.open<any>(sqlite(":memory:"), { clock: () => new Date(t += 1000), ...opts }), put = (...ops: Op[]) => kb.submit(olivia, { ops, reason: "r" });
    const first = async (how: object) => { if ("embedder" in opts) while (await kb.embedPending()); return (await kb.search(bot, "zephyr", { ...how, limit: 1 })).map((h) => h.key); }, ways = [{ also: ["quartz"] }, { situation: { task: "quartz" } }];
    await put(note("wind.good", "Zephyr quartz", "calm"), note("rock.close", "Quartz quartz", "quartz"), ...many(400, (i) => note(`rest.${word(i)}`, word(i), "calm")));
    for (const how of ways) assert.deepEqual(await first(how), ["wind.good"]);
    // One entry that was about the same thing through many versions, and no longer is.
    await put(note("gone.one", "Zephyr zephyr old", "zephyr")); for (let i = 1; i < 260; i++) await put(change("gone.one", i, { data: { body: `zephyr ${word(i)}` } })); await put(change("gone.one", 260, { title: "Nothing", data: { body: "nothing" } }));
    for (const how of ways) assert.deepEqual(await first(how), ["wind.good"], JSON.stringify(how));
    await kb.close();
  }
});
