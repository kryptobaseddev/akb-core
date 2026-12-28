import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { Akb, sqlite, type Actor } from "../src/index.ts";
import { MOST } from "../src/limits.ts";
import { UNAVAILABLE } from "../src/names.ts";
import { REVIEW_UI } from "../src/review-ui.ts";
import { akbReview } from "../src/review.ts";
import { VERSION } from "../src/version.ts";
import { AkbAgent } from "../src/agent.ts";
import { Submitted, UNDO_RUN_NOTE } from "../src/engine.ts";
import { akbHttp } from "../src/mcp.ts";
import { toolset } from "../src/tools.ts";
import { leave, screenOn } from "./dom.ts";
import { DRIVERS, tmp } from "./drivers.ts";

const who: Record<string, Actor> = {
  olivia: { id: "olivia", kind: "human", roles: ["owner"], audience: "restricted" }, omar: { id: "omar", kind: "human", roles: ["owner"], audience: "restricted" },
  nina: { id: "nina", kind: "human", audience: "internal" }, bot: { id: "bot", kind: "agent", audience: "internal" } };
const screenOf = (kb: Akb<any>) => {
  const handle = akbReview(kb, { base: "/kb", authenticate: (r) => who[r.headers.get("cookie") ?? ""] ?? null });
  const get = async (as: string, path: string) => { const r = await handle(new Request(`https://x.test/kb${path}`, { headers: { cookie: as } })); return { status: r.status, headers: r.headers, body: /json/.test(r.headers.get("content-type")!) ? await r.json() as any : await r.text() }; };
  const post = async (as: string, path: string, body: unknown, headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) => { const r = await handle(new Request(`https://x.test/kb/api${path}`, { method: "POST", headers: { cookie: as, "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) })); return { status: r.status, body: await r.json() as any }; };
  return { handle, get, post };
};
const evidence = [{ type: "document" as const, ref: "memo" }];

for (const [name, open] of Object.entries(DRIVERS)) describe(`the review screen on ${name}`, () => {
  const setup = async () => { const kb = await Akb.open(await open()); await kb.submit(who.olivia!, { reason: "seed", ops: [
    { op: "create", key: "returns.window", kind: "fact", title: "Return window", data: { value: 30, unit: "days" } },
    { op: "create", key: "returns.how-long", kind: "qa", title: "How long to return", audience: "internal", data: { question: "How long?", answer: "{{returns.window}} from delivery." } },
    { op: "create", key: "points.rule", kind: "policy", title: "Points", data: { statement: "1 point per euro.", exceptions: ["Gift cards"] } }] }); return { kb, ...screenOf(kb) }; };

  test("nobody can approve their own change, on the screen or past it", async () => {
    const { kb, get, post } = await setup();
    const { id } = await kb.submit(who.bot!, { reason: "Points memo", evidence, ops: [{ op: "update", key: "points.rule", base: 1, set: { data: { statement: "2 points per euro." } } }] });
    const own = (await get("bot", "/api/pending")).body.changes[0]; assert.deepEqual([own.mine, own.barred], [true, "only a person can review"]);
    const [seen] = (await get("olivia", "/api/pending")).body.changes;
    assert.deepEqual([seen.barred, seen.mine, seen.author, seen.evidence], [null, false, "bot", evidence]);
    assert.deepEqual(seen.entries[0].fields, [{ field: "statement", before: "1 point per euro.", after: "2 points per euro." }]);
    assert.deepEqual((await post("bot", "/review", { id, decision: "approve" })).status, 403);
    assert.deepEqual((await post("nina", "/review", { id, decision: "approve" })).body.error, (await get("nina", "/api/pending")).body.changes[0].barred, "the reason on the screen is the engine's own");
    assert.equal((await post("olivia", "/review", { id, decision: "approve" })).body.status, "published");
    // An owner's own change, where the setting asks for two others.
    await kb.setSchema(who.olivia!, { ...kb.schema.source, name: "team", approval: "team" } as any);
    const mine = await kb.submit(who.olivia!, { reason: "x", ops: [{ op: "update", key: "points.rule", base: 2, set: { data: { statement: "3 points per euro." } } }] });
    assert.deepEqual((await get("olivia", "/api/pending")).body.changes.map((c: any) => [c.id, c.mine, c.barred]), [[mine.id, true, "you cannot review your own change"]]);
    const no = await post("olivia", "/review", { id: mine.id, decision: "approve" }); assert.deepEqual([no.status, no.body.error], [403, "you cannot review your own change"]);
    assert.equal((await post("omar", "/review", { id: mine.id, decision: "approve" })).body.status, "pending");
    assert.deepEqual((await get("omar", "/api/pending")).body.changes.map((c: any) => [c.approved_by, c.barred]), [[["omar"], "you already reviewed this"]]);
    assert.equal((await post("olivia", "/withdraw", { id: mine.id })).body.done, true); assert.deepEqual((await get("olivia", "/api/pending")).body.changes, []);
    await kb.close();
  });

  test("the period an author read is shown, and holds when a reviewer approves", async () => {
    const { kb, get, post } = await setup(), read = { from: null, to: null }, id: string[] = [];
    for (const key of ["points.rule", "returns.window"]) id.push((await kb.submit(who.bot!, { reason: "Memo", evidence, ops: [{ op: "update", key, base: 1, read, set: { audience: "public" } }] })).id);
    await kb.submit(who.olivia!, { reason: "x", ops: [{ op: "retire", key: "points.rule", base: 1, from: "2099-01-01" }] });
    for (const c of (await get("olivia", "/api/pending")).body.changes) assert.ok(c.entries[0].notes.includes("When the author read this, it applied without an end. Approving it will be refused if that has changed.") && !c.entries[0].fields.some((f: any) => f.field === "read"), JSON.stringify(c.entries[0]));
    assert.deepEqual([(await post("olivia", "/review", { id: id[0], decision: "approve" })).body.status, (await post("olivia", "/review", { id: id[1], decision: "approve" })).body.status], ["stale", "published"]);
    await kb.close();
  });

  test("the period that was read is shown only to those who may read that version", async () => {
    const { kb, get } = await setup(), day = "2026-02-03", say = (op: object) => kb.submit(who.olivia!, { reason: "Opened", evidence, ops: [op as never] });
    await say({ op: "create", key: "office.address", kind: "fact", title: "Office address", audience: "restricted", valid: { from: day }, data: { value: "9 Mill Lane" } });
    const old = (await kb.get(who.olivia!, "office.address"))!; assert.match(old.valid.from!, /^2026-02-03/);
    const { id } = await say({ op: "update", key: "office.address", base: 1, read: old.valid, set: { audience: "internal", data: { value: "2 High Street" } } });
    const own = (await kb.published(who.nina!)).find((c) => c.id === id)!, op = own.ops[0]!; assert.deepEqual([op.op, op.op === "update" && op.base, "read" in op], ["update", 1, false]);
    const seen = [await kb.published(who.nina!), await kb.pending(who.nina!), await kb.history(who.nina!, "office.address"), await kb.trace(who.nina!, "office.address"), await kb.get(who.nina!, "office.address"), await kb.worklist(who.nina!), (await get("nina", "/api/published")).body, (await get("nina", "/api/entry?key=office.address")).body];
    for (const [i, x] of seen.entries()) assert.doesNotMatch(JSON.stringify(x), /2026-02-03|Mill Lane|the author read this/, String(i));
    // It is stored as it was sent, and whoever may read the version sees it.
    const full = (await kb.published(who.omar!)).find((c) => c.id === id)!.ops[0]!; assert.deepEqual(full.op === "update" && full.read, old.valid);
    assert.match(JSON.stringify((await get("omar", "/api/published")).body), /2026-02-03/); assert.deepEqual(await kb.verifyIntegrity(), []);
    await kb.close();
  });

  test("a rejection reaches its author with the reason", async () => {
    const { kb, post } = await setup(), { id } = await kb.submit(who.bot!, { reason: "Points memo", evidence, ops: [{ op: "retire", key: "points.rule", base: 1 }] });
    assert.equal((await post("olivia", "/review", { id, decision: "reject", comment: "The memo is about gift cards" })).body.status, "rejected");
    assert.match(await kb.as(who.bot!).todo(), /your changes that were rejected \(1\): Points memo: The memo is about gift cards \(olivia\)/);
    assert.deepEqual((await kb.worklist(who.nina!)).rejected_changes, []);
    await kb.close();
  });

  test("a reviewer sees what else a change touches, and what clashes with it", async () => {
    const { kb, get } = await setup(), say = (n: number, id: string) => kb.submit({ ...who.bot!, id }, { reason: `${n} points`, evidence, ops: [{ op: "update", key: "points.rule", base: 1, set: { data: { statement: `${n} points.` } } }] });
    await say(2, "bot"); await say(3, "bee");
    await kb.submit(who.olivia!, { reason: "x", ops: [{ op: "update", key: "points.rule", base: 1, set: { data: { exceptions: null } } }] });
    const { changes } = (await get("olivia", "/api/pending")).body;
    assert.deepEqual(changes.map((c: any) => c.rivals.map((r: any) => r.author)), [["bee"], ["bot"]]); assert.match(changes[0].entries[0].notes[0], /written for version 1, and what it would change now is version 2/);
    await kb.submit(who.bot!, { reason: "wider", evidence, ops: [{ op: "update", key: "returns.window", base: 1, set: { audience: "public", data: { value: 45 } } }, { op: "supersede", key: "points.rules", kind: "policy", title: "Rules for points", data: { statement: "s" }, replaces: [{ key: "points.rule", base: 2 }] }] });
    const wide = (await get("olivia", "/api/pending")).body.changes.at(-1);
    assert.deepEqual(wide.entries[0].fields, [{ field: "value", before: "30", after: "45" }, { field: "audience", before: "internal", after: "public" }]);
    assert.deepEqual([wide.entries[0].affects, wide.entries[1].notes], [["returns.how-long@1"], ["Replaces points.rule, which will point here."]]);
    await kb.close();
  });

  test("looking back and undoing", async () => {
    const { kb, get, post } = await setup(), { id } = await kb.submit(who.bot!, { reason: "Returns memo", evidence, ops: [{ op: "update", key: "returns.window", base: 1, set: { data: { value: 45 } } }] });
    const { body } = await get("olivia", "/api/published"); assert.deepEqual([body.may_undo, body.next, body.changes.map((c: any) => c.reason)], [true, null, ["Returns memo", "seed"]]);
    assert.deepEqual(body.changes[0].entries[0].fields, [{ field: "value", before: "30", after: "45" }]);
    assert.equal((await get("nina", "/api/published")).body.may_undo, false); assert.equal((await post("nina", "/undo", { id, reason: "x" })).status, 403);
    assert.equal((await post("olivia", "/undo", { id, reason: " " })).status, 400); assert.ok((await post("olivia", "/undo", { id, reason: "typo" })).body.seq);
    assert.equal((await kb.get(who.bot!, "returns.window"))!.data.value, 30); assert.equal((await get("olivia", "/api/published")).body.changes.find((c: any) => c.id === id).undone, true);
    const e = (await get("nina", "/api/entry?key=returns.window")).body; assert.deepEqual([e.entry.citation, e.past.map((p: any) => p.live), e.affects], ["returns.window@1", [false, true], ["returns.how-long@1"]]);
    // What someone may not see is not there, in every list.
    await kb.submit(who.olivia!, { reason: "secret", ops: [{ op: "create", key: "margin.floor", kind: "fact", title: "Margin", audience: "restricted", data: { value: 1 } }] });
    assert.equal((await get("nina", "/api/entry?key=margin.floor")).status, 404); assert.ok(!JSON.stringify((await get("nina", "/api/published")).body).includes("secret"));
    assert.deepEqual((await kb.published(who.bot!)).map((c) => c.id), [id], "an agent sees its own"); assert.deepEqual(await kb.published({ id: "p", kind: "human", audience: "public" }), []);
    // Page by page.
    const all = await kb.published(who.olivia!), some = await kb.published(who.olivia!, { limit: 1 }); assert.deepEqual((await kb.published(who.olivia!, { before: some[0]!.seq })).map((c) => c.id), all.slice(1).map((c) => c.id));
    await kb.close();
  });

  test("a version says from when and until when it holds, and one that was undone says so", async () => {
    const { kb, get } = await setup(), today = new Date().toISOString().slice(0, 10), say = (statement: string, base: number, more: object = {}) => ({ op: "update", key: "points.rule", base, set: { data: { statement } }, ...more }) as never;
    const stands = async (as = "olivia") => (await get(as, "/api/entry?key=points.rule")).body.past.map((p: any) => p.stands), write = (op: never) => kb.submit(who.olivia!, { reason: "x", ops: [op] });
    await write(say("9 points.", 1, { override: true, valid: { from: "2099-01-10", to: "2099-02-01" } })); assert.deepEqual(await stands(), ["starts on 2099-01-10 and ends on 2099-02-01", "in force"]);
    const { id } = await write(say("2 points.", 2)); assert.deepEqual(await stands(), ["in force", "starts on 2099-01-10 and ends on 2099-02-01", `ended on ${today}`]);
    await kb.undo(who.olivia!, id, "typo"); assert.deepEqual(await stands(), ["undone", "starts on 2099-01-10 and ends on 2099-02-01", "in force"]);
    await write(say("Later.", 1, { valid: { from: "2098-01-01" } })); assert.deepEqual((await stands()).slice(0, 1), ["starts on 2098-01-01"]); assert.equal((await stands()).at(-1), "in force until 2098-01-01");
    await write(say("For now.", 4, { override: true, valid: { from: "2020-01-01", to: "2097-01-01" } })); const now = await stands(); assert.deepEqual([now[0], now.at(-1)], ["in force until 2097-01-01", "set aside until 2097-01-01 by version 5"]);
    await kb.close();
  });

  test("what is typed opens the entry of that name, or lists what its words find", async () => {
    const { kb, get } = await setup(), find = async (as: string, words: string) => { const r = await get(as, `/api/find?words=${encodeURIComponent(words)}`); assert.equal(r.status, 200); return r.body; };
    assert.deepEqual(await find("nina", " returns.window "), (await get("nina", "/api/entry?key=returns.window")).body);
    const { matches } = await find("nina", "how long to return"); assert.deepEqual(matches[0], { citation: "returns.how-long@1", space: "main", key: "returns.how-long", title: "How long to return", snippet: "30 days from delivery." });
    assert.deepEqual((await find("nina", "return")).matches.length > 0, true, "a word that could be a name, and is none");
    // Hidden reads like missing, by name and by words, in a space of one's own or not.
    const asks = ["margin.floor", "Margin nobody sells below", "user:9/margin.floor", "nowhere/margin.floor", "nowhere:x/margin.floor"], before = []; for (const a of asks) before.push(await find("nina", a));
    await kb.submit(who.olivia!, { reason: "secret", ops: [{ op: "create", key: "margin.floor", kind: "policy", title: "Margin nobody sells below", audience: "restricted", data: { statement: "Ten." } }] });
    const later = []; for (const a of asks) later.push(await find("nina", a)); assert.deepEqual(later, before); assert.ok((await find("olivia", "margin.floor")).entry);
    assert.equal((await get("nina", `/api/find?words=${"x".repeat(MOST.question + 1)}`)).status, 400);
    await kb.close();
  });

  test("a change of the schema shows what differs once it is merged with the core, waiting and published", async () => {
    const { kb, get, post } = await setup(), shop = (kinds: object, version: string) => ({ akb: "1.0", name: "shop", version, extends: "akb-core", kinds }) as never, supplier = { description: "Who we buy from", fields: { city: { type: "string" } } };
    const fields = async (path: string) => (await get("olivia", path)).body.changes[0].entries[0].fields.map((f: any) => [f.field, f.before === null ? null : typeof f.before]);
    const adopt = async (schema: never) => { const { id } = await kb.setSchema(who.bot!, schema), seen = (await get("olivia", "/api/pending")).body.changes[0].entries[0].fields; assert.equal((await post("olivia", "/review", { id, decision: "approve" })).body.status, "published"); assert.deepEqual((await get("olivia", "/api/published")).body.changes[0].entries[0].fields, seen, "published reads as it did while it waited"); return seen; };
    const first = await adopt(shop({ supplier }, "1.0.0"));
    assert.deepEqual(first.map((f: any) => [f.field, f.before]), [["schema", "akb-core 1.4.0"], ["kind supplier", null]]); assert.match(first[1].after, /city/);
    await adopt(shop({ supplier, price_tier: { fields: { name: { type: "string" } } }, fact: { fields: { source_code: { type: "string" } } } }, "1.1.0"));
    assert.deepEqual(await fields("/api/published"), [["schema", "string"], ["kind fact", "string"], ["kind price_tier", null]]);
    await kb.close();
    // One given when the store was made is in no change.
    const made = await Akb.open(await open(), { schema: shop({ supplier }, "1.0.0") }), s = screenOf(made); await made.setSchema(who.olivia!, shop({}, "2.0.0"));
    const [card] = (await s.get("olivia", "/api/published")).body.changes[0].entries; assert.deepEqual(card.fields, []); assert.match(card.notes[1], /the difference is not shown/);
    await made.close();
  });

  test("reports can be settled, and only real requests from the page change anything", async () => {
    const { kb, handle, get, post } = await setup(), { id } = await kb.submit(who.bot!, { reason: "m", evidence, ops: [{ op: "update", key: "points.rule", base: 1, set: { data: { statement: "2" } } }] }), yes = { id, decision: "approve" };
    await kb.signal(who.bot!, { kind: "wrong", key: "returns.window", note: "<img src=x onerror=alert(1)>" });
    const [report] = (await get("olivia", "/api/attention")).body.reports; assert.equal((await post("olivia", "/settle", { id: report.id })).status, 200); assert.deepEqual((await get("olivia", "/api/attention")).body.reports, []);
    for (const h of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.test" }, { "sec-fetch-site": "same-origin", "content-type": "text/plain" }] as Record<string, string>[]) assert.equal((await post("olivia", "/review", yes, h)).status, 403, JSON.stringify(h));
    assert.equal((await post("", "/review", yes)).status, 401); const out = await get("", ""); assert.equal(out.status, 401); assert.match(out.headers.get("content-type")!, /text\/html/); assert.match(out.body, /<main><h1>Knowledge review<\/h1><p>You are not signed in\./); assert.equal((await get("", "/api/pending")).body.error, "Sign in to review.");
    for (const b of ["{", "null", { ...yes, actor: "omar" }, { id, decision: "publish" }, "x".repeat(60_000)]) assert.equal((await post("olivia", "/review", b)).status, 400);
    for (const p of ["/constructor", "/__proto__", "/pending"]) assert.equal((await post("olivia", p, {})).status, 404); assert.equal((await get("olivia", "/api/constructor")).status, 404); assert.equal((await get("olivia", "/../x")).status, 404);
    assert.equal((await handle(new Request("https://x.test/kbx", { headers: { cookie: "olivia" } }))).status, 404);
    assert.equal((await kb.pending(who.olivia!)).length, 1, "none of that did anything");
    const page = await get("olivia", ""); assert.match(page.headers.get("content-security-policy")!, /default-src 'none'; script-src 'self'/); assert.ok(!/<script(?![^>]*src=)/.test(page.body)); assert.equal(page.body.match(/<main>/g).length, 1);
    await kb.close();
  });
});

for (const [name, open] of Object.entries(DRIVERS)) describe(`what someone may not see, on ${name}`, () => {
  test("no method that takes an id or a key tells it from one that does not exist, or changes it", async () => {
    // Out of sight by audience, and by space. Every caller is one the engine would let act on what they do see.
    for (const { space, audience } of [{ space: "main", audience: "restricted" }, { space: "project:x", audience: "public" }]) {
      const kb = await Akb.open(await open()), boss: Actor = { ...who.olivia!, spaces: ["main", space] }, clerk: Actor = { id: "clerk", kind: "agent", audience: "restricted", spaces: ["main", space] };
      const policy = { kind: "policy" as const, space, audience, title: "Margin", data: { statement: "Never below ten." } };
      const done = await kb.submit(boss, { reason: "seed", run: "night", idempotency_key: "night", ops: [{ op: "create", key: "margin.floor", ...policy }] });
      const waits = await kb.submit(clerk, { reason: "lower", evidence, ops: [{ op: "update", key: "margin.floor", space, base: 1, set: { data: { statement: "Never below five." } } }] });
      const report = await kb.signal({ ...clerk, audience }, { kind: "wrong", key: "margin.floor", space, note: "it is five" });
      assert.equal(waits.status, "pending");
      const real = { key: "margin.floor", report, done: done.id, waits: waits.id, run: "night" }, none = { key: "margin.none", report: crypto.randomUUID(), done: crypto.randomUUID(), waits: crypto.randomUUID(), run: "day" };
      type Ids = typeof real;
      const change = (a: Actor, op: object) => kb.submit(a, { reason: "x", evidence, ops: [op as never] });
      const cited = (x: Ids) => `${space === "main" ? "" : `${space}/`}${x.key}@1`, look = { spaces: [space] };
      const calls: Record<string, (a: Actor, x: Ids) => Promise<unknown>> = {
        closeSignal: (a, x) => kb.closeSignal(a, x.report),
        "closeSignal, on the screen": async (a, x) => { const r = await akbReview(kb, { authenticate: () => a })(new Request("https://x.test/api/settle", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: x.report }) })); return [r.status, await r.json()]; },
        "closeSignal, by tool": async (a, x) => { const call = toolset().tools.find((t) => t.name === "akb_more")!.ready({ do: "close", id: x.report }); return "wrong" in call ? call : call.run(kb, a, undefined, kb.as(a)); },
        withdraw: (a, x) => kb.withdraw(a, x.waits), review: (a, x) => kb.review(a, x.waits, "approve"), "review, one already published": (a, x) => kb.review(a, x.done, "reject"),
        undo: (a, x) => kb.undo(a, x.done, "x"), undoRun: (a, x) => kb.undoRun(a, x.run, "x"),
        submit: (a, x) => change(a, { op: "update", key: x.key, space, base: 1, set: { title: "Mine" } }), "submit, retire": (a, x) => change(a, { op: "retire", key: x.key, space, base: 1 }), "submit, verify": (a, x) => change(a, { op: "verify", key: x.key, space, base: 1 }),
        "submit, supersede": (a, x) => change(a, { op: "supersede", key: "margin.mine", ...policy, audience: "public", replaces: [{ key: x.key, space, base: 1 }] }),
        get: (a, x) => kb.get(a, x.key, { spaces: [space] }), history: (a, x) => kb.history(a, x.key, { space }), trace: (a, x) => kb.trace(a, x.key, { spaces: [space] }),
        check: (a, x) => kb.check(a, { citations: [cited(x)], reference: "x" }),
        list: (a, x) => kb.list(a, { prefix: x.key, ...look }), changes: (a, x) => kb.changes(a, { since: 0, prefix: x.key, ...look }),
        _look: (a, x) => kb._look(a, x.key, { ...look, ahead: true }), _problems: (a, x) => kb._problems(kb._submitAll(a, [{ reason: "x", evidence, ops: [{ op: "retire", key: x.key, space, base: 1 }] }], {}, [])),
        _get: (a, x) => kb._get(a, x.key, look), _endedAt: (a, x) => kb._endedAt(a, x.key, look), _submit: (a, x) => kb._submit(a, { reason: "x", evidence, ops: [{ op: "retire", key: x.key, space, base: 1 }] }, {}),
        _grounds: (a, x) => kb._grounds(a, [{ op: "update", key: x.key, space, base: 7, set: { title: "Mine" } }, { op: "update", key: x.key, space, base: 7, set: { tags: ["t"] } }, { op: "verify", key: x.key, space, base: 7 }, { op: "retire", key: x.key, space, base: 7 }]),
        "_grounds, supersede": (a, x) => kb._grounds(a, [{ op: "supersede", key: "margin.mine", ...policy, space: "main", audience: "public", replaces: [{ key: x.key, space, base: 7 }] }]),
        // Someone who has not read an entry gets back what they came with.
        _moved: async (a, x) => (await kb._moved(a, { space, key: x.key, rev: 1, citations: [cited(x), "margin.other@1"] } as unknown as Entry, new Set())).moved,
        _versions: async (a, x) => (await kb._versions(a, space, x.key)).live, "_versions, at a change": async (a, x) => (await kb._versions(a, space, x.key, { after: 1, at: 1 })).live,
        _edited: async (a, x) => { const { now: _, ...what } = await kb._edited(a, space, x.key); return what; }, "_edited, at a change": async (a, x) => { const { now: _, ...what } = await kb._edited(a, space, x.key, {}, 1); return what; }, _waits: (a) => kb._waits(a, "x"),
        _submitAll: (a, x) => kb._submitAll(a, [{ reason: "x", evidence, ops: [{ op: "verify", key: x.key, space, base: 1 }] }]), _sent: (a, x) => kb._sent(a, [{ key: x.run, sent: x.done }]),
        _marks: async (a, x) => [...await kb._marks(a, space, x.key, 1)], _same: (a, x) => kb._same(a, space, x.key, 1, 1),
        _publishRehearsal: (a, x) => kb._publishRehearsal(a, x.waits),
        // The id is that of the caller's own new report.
        signal: async (a, x) => typeof await kb.signal(a, { kind: "wrong", key: x.key, space, note: "x" }),
        "agent.get": (a, x) => kb.as(a).get(x.key, look), "agent.list": (a, x) => kb.as(a).list({ prefix: x.key, ...look }), "agent.history": (a, x) => kb.as(a).history(x.key, { space }), "agent.check": (a, x) => kb.as(a).check([cited(x)], "x"),
        "agent.submit": (a, x) => kb.as(a).submit({ reason: "x", evidence, ops: [{ op: "verify", key: x.key, space, base: 1 }] }), "agent.signal": async (a, x) => typeof await kb.as(a).signal({ kind: "wrong", key: x.key, space, note: "x" }),
        "agent.read": (a, x) => kb.as(a).read([cited(x)], { ...look, why: true }), "agent.read, a prefix": (a, x) => kb.as(a).read([`${x.key.split(".")[0]}.*`], look), "agent.changes": (a, x) => kb.as(a).changes(0, { prefix: x.key, ...look }),
        "agent.write": (a, x) => kb.as(a).write({ key: cited(x), title: "Mine" } as never, { source: "document:memo" }),
        "agent.promote": (a, x) => kb.as(a).promote(x.key, { key: "margin.mine", value: 1, source: "memo" } as never, { space }),
      };
      const said = async (run: Promise<unknown>, x: Ids) => {
        const out = await run.then((ok) => ({ ok: ok ?? null }), (e) => ({ code: e.code, message: e.message, detail: e.detail ?? null }));
        return Object.values(x).reduce((s, v) => s.replaceAll(v, "it"), JSON.stringify(out));
      };
      const kept = async () => { const { tables: t } = await kb.dump(); return [t.akb_changeset, t.akb_revision, t.akb_publication, t.akb_review, t.akb_verification, t.akb_signal!.filter((s) => s.id === report)]; };
      const before = await kept();
      for (const a of [{ id: "eve", kind: "human", roles: ["owner", "editor"], audience: "public" }, { id: "imp", kind: "agent", audience: "public" }] as Actor[])
        for (const [what, call] of Object.entries(calls)) { const there = await said(call(a, real), real); assert.equal(there, await said(call(a, none), none), `${what} by ${a.id} in ${space}`); assert.doesNotMatch(there, /undefined|TypeError/, what); }
      assert.deepEqual(await kept(), before, "none of that did anything");
      // A new method has to be put to the same test, or be named here.
      const names = (made: object, kind: { prototype: object }) => [...new Set([...Object.getOwnPropertyNames(kind.prototype), ...Object.getOwnPropertyNames(made)])];
      const others = ["constructor", "schema", "dialect", "as", "assertActor", "close", "warm", "head", "searchIndex", "_reconcileRange", "search", "_found", "_passages", "context", "pending", "published", "rehearse", "embedPending", "worklist", "verifyIntegrity", "checkIntegrity", "verifyChanges", "setSchema", "checkpoint", "compare", "dump", /* Lists of what is there, and of what a package installed. */ "_live", "_package", "_recordPackage", /* Whether a caller has a space, which their own list says. */ "_may", /* What an import leaves out of the plan it shows: hidden is told from missing here so that the plan need not tell. */ "_hidden", /* Judges the text of a caller, before it is known whether it may go anywhere. */ "_unmarked",
        /* Erases a whole space, or a key in it, for a host that may: what is there does not matter. */ "forget"];
      assert.deepEqual(names(kb, Akb).filter((m) => !others.includes(m) && !(m in calls)), []);
      const agents = ["constructor", "kb", "actor", "worklist", "todo", "kinds", /* These look things up by words. */ "search", "context", "ask", "editContext", "recall", /* These make entries, and a name that is taken has to be refused. */ "learn", "remember"];
      assert.deepEqual(names(kb.as(boss), AkbAgent).filter((m) => !agents.includes(m) && !(`agent.${m}` in calls)), []);
      // Those who do see it are not kept from it.
      await kb.closeSignal(boss, report); assert.deepEqual((await kb.worklist(boss)).signals.filter((s) => s.id === report), []);
      await kb.close();
    }
  });

  test("the page shows a change to whoever may read the versions it is about", async () => {
    const kb = await Akb.open(await open()), { get } = screenOf(kb), rule = (statement: string) => ({ data: { statement } }), send = (a: Actor, reason: string, op: object) => kb.submit(a, { reason, evidence, ops: [op as never] });
    await send(who.olivia!, "Set up", { op: "create", key: "rate.card", kind: "policy", title: "Rates", audience: "restricted", ...rule("Early words") });
    await send(who.olivia!, "Early edit", { op: "update", key: "rate.card", base: 1, set: rule("Early words, again") }); await send({ ...who.bot!, audience: "restricted" }, "Early draft", { op: "update", key: "rate.card", base: 2, set: rule("Early words, drafted") });
    await send(who.olivia!, "Opened", { op: "update", key: "rate.card", base: 2, set: { audience: "internal", ...rule("Open words") } }); await send(who.bot!, "Late draft", { op: "update", key: "rate.card", base: 3, set: rule("Open words, drafted") });
    const reasons = async (as: string, path: string) => (await get(as, path)).body.changes.map((c: any) => c.reason);
    assert.deepEqual([await reasons("nina", "/api/published"), await reasons("nina", "/api/pending")], [["Opened"], ["Late draft"]]); assert.deepEqual([await reasons("omar", "/api/published"), await reasons("omar", "/api/pending")], [["Opened", "Early edit", "Set up"], ["Early draft", "Late draft"]]);
    const pages = async (as: string) => JSON.stringify(await Promise.all(["published", "pending", "attention", "entry?key=rate.card"].map(async (x) => (await get(as, `/api/${x}`)).body)));
    assert.doesNotMatch(await pages("nina"), /Early/); assert.match(await pages("omar"), /Early words, drafted/);
    const field = async (as: string, path: string) => (await get(as, path)).body.changes.flatMap((c: any) => c.entries[0].fields.filter((f: any) => f.field === "statement").map((f: any) => [f.before, f.after]));
    assert.deepEqual([await field("nina", "/api/published"), await field("nina", "/api/pending")], [[[null, "Open words"]], [["Open words", "Open words, drafted"]]]);
    await kb.close();
  });

  test("someone who sees part of a change can neither undo it nor learn of it", async () => {
    const kb = await Akb.open(await open()), editor: Actor = { id: "ed", kind: "human", roles: ["editor"], audience: "internal" };
    const both = await kb.submit(who.olivia!, { reason: "x", run: "night", ops: [{ op: "create", key: "a.open", kind: "fact", title: "A", data: { value: 1 } }, { op: "create", key: "b.shut", kind: "fact", title: "B", audience: "restricted", data: { value: 2 } }] });
    const rules = await kb.setSchema(who.olivia!, { ...kb.schema.source, name: "shop" });
    for (const { id } of [both, rules]) await assert.rejects(kb.undo(editor, id, "x"), { code: "NOT_FOUND", message: "no published change set with that id to undo" });
    // One that widened a restricted entry shows by now, but what it goes back to does not.
    await kb.submit(who.olivia!, { reason: "x", run: "wide", ops: [{ op: "update", key: "b.shut", base: 1, set: { audience: "internal", data: { value: 3 } } }, { op: "update", key: "a.open", base: 1, set: { data: { value: 4 } } }] });
    assert.equal((await kb.published(editor)).length, 1);
    for (const run of ["night", "wide", "no-such-run"]) assert.deepEqual(await kb.undoRun(editor, run, "x"), { undone: [], skipped: [], note: UNDO_RUN_NOTE });
    const all = await kb.undoRun(who.olivia!, "wide", "x"); assert.deepEqual([all.undone.length, all.skipped, all.note], [1, [], UNDO_RUN_NOTE]); assert.deepEqual((await kb.undoRun(who.olivia!, "night", "x")).undone, [both.id]);
    // Not even that the rules would refuse it: only someone who sees all of it hears that.
    const three = ["c.open", "e.shut", "d.open"];
    await kb.submit(who.olivia!, { reason: "x", ops: three.map((key) => ({ op: "create", key, kind: "fact", title: key, audience: key === "e.shut" ? "restricted" : "internal", data: { value: 1 } })) });
    const { id: wide } = await kb.submit(who.olivia!, { reason: "x", ops: three.map((key) => ({ op: "update", key, base: 1, set: { audience: "internal", data: { value: key } } })) });
    await kb.setSchema(who.olivia!, { ...kb.schema.source, name: "shut", policy: [{ when: { kind: ["fact"] }, then: { deny: true } }] });
    await assert.rejects(kb.undo(editor, wide, "x"), { code: "NOT_FOUND", message: "no published change set with that id to undo" });
    await assert.rejects(kb.undo(who.olivia!, wide, "x"), { code: "DENIED", message: /policy does not allow/ });
    await kb.close();
  });

  test("a card shows the version a change builds on, wherever that stands in time", async () => {
    const kb = await Akb.open(await open()), { get, post } = screenOf(kb), rule = (key: string, statement: string, more: object = {}) => ({ op: "create", key, kind: "policy", title: "Rule", data: { statement }, ...more }) as never;
    const say = (key: string, base: number, statement: string, more: object = {}) => ({ op: "update", key, base, set: { data: { statement } }, ...more }) as never;
    await kb.submit(who.olivia!, { reason: "seed", ops: [
      rule("sale.next", "Next", { audience: "public", pinned: true, tags: ["sale"], valid: { from: "2099-01-01" } }), rule("sale.past", "Past", { audience: "public", tags: ["sale"], valid: { from: "2019-01-01", to: "2020-01-01" } }), rule("sale.now", "Standing", { audience: "public" })] });
    await kb.submit(who.olivia!, { reason: "for a while", ops: [say("sale.now", 1, "Temporary", { override: true, valid: { from: "2020-01-01", to: "2099-01-01" }, set: { audience: "internal", pinned: true, tags: ["short"], data: { statement: "Temporary" } } })] });
    const PINNED = /^Pinned: everyone/, seen: { ops: never[]; want: [audience: string, before: string | null, after: string | null, pinned: boolean][] }[] = [
      { ops: [say("sale.next", 1, "Next, better")], want: [["public", "Next", "Next, better", true]] },
      { ops: [say("sale.past", 1, "Past, better", { valid: { from: "2098-01-01" } })], want: [["public", "Past", "Past, better", false]] },
      // The temporary version is what a reader gets today. The edit is of the standing one, unless it says otherwise.
      { ops: [say("sale.now", 2, "Standing, better")], want: [["public", "Standing", "Standing, better", false]] },
      { ops: [say("sale.now", 3, "Temporary, better", { override: true })], want: [["internal", "Temporary", "Temporary, better", true]] },
      { ops: [rule("sale.new", "One", { audience: "public", pinned: true }), say("sale.new", 1, "Two"), { op: "retire", key: "sale.new", base: 1 } as never], want: [["public", null, "One", true], ["public", "One", "Two", true], ["public", "Two", null, false]] },
      { ops: [{ op: "retire", key: "sale.next", base: 2 } as never], want: [["public", "Next, better", null, false]] },
    ];
    const cards = (c: any) => c.entries.map((e: any) => { const f = e.fields.find((x: any) => x.field === "statement"); return [e.audience, f?.before ?? null, f?.after ?? null, e.notes.some((n: string) => PINNED.test(n))]; });
    for (const { ops, want } of seen) {
      const { id, status } = await kb.submit(who.bot!, { reason: "edit", evidence, ops }); assert.equal(status, "pending");
      const [c] = (await get("olivia", "/api/pending")).body.changes; assert.deepEqual(cards(c), want, "waiting");
      assert.ok(!JSON.stringify(c.entries).includes("written for version"), "what may be approved is not called overtaken");
      assert.equal((await post("olivia", "/review", { id, decision: "approve" })).body.status, "published");
    }
    // Later changes do not alter what an earlier card says.
    const past = (await get("olivia", "/api/published")).body.changes.filter((c: any) => c.reason === "edit").reverse(); assert.deepEqual(past.map(cards), seen.map((s) => s.want), "published");
    // What a reader may not see is not told by the change that came after it.
    await kb.submit(who.olivia!, { reason: "seed", ops: [rule("sale.shut", "Hidden words", { audience: "restricted" })] });
    await kb.submit(who.olivia!, { reason: "open up", ops: [say("sale.shut", 1, "Open words", { set: { audience: "internal", data: { statement: "Open words" } } })] });
    const wide = (await get("nina", "/api/published")).body; assert.ok(!JSON.stringify(wide).includes("Hidden words")); assert.deepEqual(cards(wide.changes.find((c: any) => c.reason === "open up")), [["internal", null, "Open words", false]]);
    // Text that was erased is not there to compare, and the page still opens.
    const boss: Actor = { ...who.olivia!, spaces: ["main", "user:7"] }, note = (statement: string) => ({ kind: "preference", title: "Likes", data: { topic: "reply", value: statement } });
    await kb.submit(boss, { reason: "first", ops: [{ op: "create", key: "reply.style", space: "user:7", ...note("short") } as never] }); await kb.submit(boss, { reason: "second", ops: [{ op: "update", key: "reply.style", space: "user:7", base: 1, set: { title: "Prefers" } }] });
    await kb.forget(boss, "user:7");
    const r = await akbReview(kb, { authenticate: () => boss })(new Request("https://x.test/api/published")); assert.equal(r.status, 200); assert.match(await r.text(), /The text was erased/);
    await kb.close();
  });

  test("a report by a person is settled by a person, and one by an agent by whoever sees it", async () => {
    const kb = await Akb.open(await open()), bee: Actor = { ...who.bot!, id: "bee" }, left = async () => (await kb.worklist(who.nina!)).signals.map((s) => s.note);
    await kb.submit(who.olivia!, { reason: "seed", ops: [{ op: "create", key: "a.b", kind: "fact", title: "A", data: { value: 1 } }] });
    const tell = (a: Actor, note: string) => kb.signal(a, { kind: "wrong", key: "a.b", note });
    const [mine, theirs, hers] = [await tell(who.bot!, "one"), await tell(bee, "two"), await tell(who.nina!, "three")];
    await kb.closeSignal(who.bot!, mine); await kb.closeSignal(who.bot!, theirs); assert.deepEqual(await left(), ["three"]);
    for (const a of [who.bot!, { id: "job", kind: "system", audience: "restricted" } as Actor]) await assert.rejects(kb.closeSignal(a, hers), { code: "DENIED", message: "only a person can settle this report" });
    // An agent's fix goes through and settles what agents reported. The person decides about their own.
    await tell(bee, "four"); await kb.as(who.bot!).write({ key: "a.b@1", value: 2 }, { source: "document:memo" });
    assert.equal((await kb.get(who.nina!, "a.b"))!.data.value, 2); assert.deepEqual(await left(), ["three"]);
    await kb.closeSignal(who.omar!, hers); assert.deepEqual(await left(), []);
    await kb.close();
  });
});

describe("the screen in a page", () => {
  const setup = async (as = "olivia") => {
    const kb = await Akb.open(sqlite(":memory:")), { handle } = screenOf(kb); let answer: (() => Response) | undefined;
    await kb.submit(who.olivia!, { reason: "seed", ops: [{ op: "create", key: "points.rule", kind: "policy", title: "Points", data: { statement: "1 point." } }] });
    const show = () => screenOn("/kb", async (url, init) => answer?.() ?? handle(new Request(`https://x.test${url}`, { ...init, headers: { ...init?.headers as Record<string, string>, cookie: as } })));
    return { kb, show, answerWith: (f?: () => Response) => { answer = f; } };
  };
  after(leave);
  const points = (n: number, reason = `${n} points`) => ({ reason, evidence, ops: [{ op: "update" as const, key: "points.rule", base: 1, set: { data: { statement: `${n} points.` } } }] });

  test("keyboard focus stays on a tab, and otherwise goes to what was opened", async () => {
    const { kb, show, answerWith } = await setup(); await kb.submit(who.bot!, points(2));
    for (let i = 0; i < 21; i++) await kb.submit(who.olivia!, { reason: `bulk ${i}`, ops: [{ op: "create", key: `bulk.n${i}`, kind: "fact", title: `Bulk ${i}`, data: { value: i } }] });
    const s = await show(); await s.says("2 points");
    await s.press("Published"); await s.says("bulk 20"); assert.equal(s.focus()?.textContent, "Published");
    await s.press("Show older"); await s.says("bulk 0"); assert.equal(s.focus()?.tag, "article", "the first of the older ones");
    await s.press(/^Waiting/); await s.says("2 points"); await s.press("points.rule"); await s.says("History"); assert.ok(s.focus()?.contains(s.root.querySelector("article")), "a link leads to what it opened");
    answerWith(() => new Response("boom", { status: 500 })); await s.press("Published"); await s.says("The server answered 500."); answerWith(); await s.press("Try again"); await s.says("bulk 20"); assert.ok(s.focus()?.contains(s.root.querySelector("article")), "trying again leads to the answer");
    await kb.close();
  });

  test("keyboard focus follows an action, and stays where it was when that is refused", async () => {
    const { kb, show, answerWith } = await setup(), boom = () => answerWith(() => new Response("boom", { status: 500 }));
    for (const n of [2, 3]) await kb.submit(who.bot!, points(n));
    for (let i = 0; i < 21; i++) await kb.submit(who.olivia!, { reason: `bulk ${i}`, ops: [{ op: "create", key: `bulk.n${i}`, kind: "fact", title: `Bulk ${i}`, data: { value: i } }] });
    const s = await show(); await s.says("2 points"); boom();
    await s.press("Approve"); await s.says("The server answered 500."); assert.equal(s.focus()?.textContent, "Approve");
    await s.press("Reject…"); assert.equal(s.focus()?.tag, "textarea"); await s.press("Reject"); assert.equal(s.focus()?.tag, "textarea", "a reason is missing");
    s.focus()!.value = "no"; await s.press("Reject"); await s.until("the refusal", () => s.focus()?.textContent === "Reject");
    answerWith(); await s.press("Reject"); await s.says("Rejected. The author will see your reason."); assert.match(s.focus()!.textContent, /^Rejected/);
    await s.press("Approve"); await s.says("Approved and published."); assert.match(s.focus()!.textContent, /^Approved/);
    await s.press("Published"); await s.says("bulk 20"); boom(); await s.press("Show older"); await s.says("The server answered 500."); assert.equal(s.focus()?.textContent, "Show older");
    await kb.close();
  });

  test("a change that was decided elsewhere leaves no buttons and is not counted", async () => {
    const { kb, show } = await setup(), ids = [(await kb.submit(who.bot!, points(2))).id, (await kb.submit(who.bot!, points(3))).id], s = await show(); await s.says("3 points"); assert.ok(s.button("Waiting (2)"));
    await kb.review(who.omar!, ids[0]!, "approve"); await s.press("Approve"); await s.says("Too late: this change set is already published.");
    const [card] = s.root.querySelectorAll("article"); assert.deepEqual(card!.querySelectorAll("button"), []); assert.equal(s.focus()?.textContent, "Too late: this change set is already published."); assert.ok(s.button("Waiting (1)"), s.text());
    await kb.close();
  });

  test("an approval can carry a note, and a mark is explained", async () => {
    const { kb, show, answerWith } = await setup(); await kb.submit(who.bot!, points(2)); const s = await show();
    await s.press("Approve with a note…"); assert.equal(s.focus()?.tag, "textarea"); s.focus()!.value = "Checked with the shop"; await s.press("Approve"); await s.says("Approved and published.");
    assert.equal((await kb.dump()).tables.akb_review![0]!.comment, "Checked with the shop");
    const entry = { op: "update", space: "main", key: "a.b", title: "A", kind: "fact", audience: "internal", notes: [], affects: [], fields: [{ field: "text", before: "Below ten", after: `Below ${UNAVAILABLE}` }] };
    answerWith(() => Response.json({ changes: [{ id: "1", author: "bot", reason: "why", evidence: [], reviews_needed: 1, review_by: [], approved_by: [], created_at: "2026-01-01T00:00:00.000Z", barred: null, rivals: [], entries: [entry] }] }));
    await s.press(/^Waiting/); await s.says("[unavailable] stands where a fact is gone, or is one you may not see.");
    await kb.close();
  });

  test("a long text shows the lines that changed and folds the rest", async () => {
    const { kb, show } = await setup(), text = (n: number, ...changed: number[]) => Array.from({ length: n }, (_, i) => changed.includes(i) ? `Step ${i}: count twice.` : `Step ${i}: look at the shelf.`).join("\n");
    await kb.submit(who.olivia!, { reason: "x", ops: [{ op: "create", key: "shelf.guide", kind: "article", title: "Shelves", data: { body: text(1000) } }] });
    await kb.submit(who.bot!, { reason: "two steps", evidence, ops: [{ op: "update", key: "shelf.guide", base: 1, set: { audience: "public", data: { body: text(1000, 100, 900) } } }] });
    const s = await show(); await s.says("two steps"); const all = (tag: string) => s.root.querySelectorAll(tag).map((e) => e.textContent);
    assert.ok(all("del").join("").length < 60 && all("ins").join("").length < 80, all("del").join("|")); assert.deepEqual(all("summary"), ["98 unchanged lines", "795 unchanged lines", "97 unchanged lines"]); assert.ok(all("details")[1]!.includes("Step 500: look"));
    assert.deepEqual(s.root.querySelectorAll("dd").filter((d) => d.role), []); assert.equal(s.root.querySelectorAll("h1").length, 1);
    // One with too little in common is not marked at all: it says so, and shows both.
    await kb.submit(who.bot!, { reason: "another guide", evidence, ops: [{ op: "update", key: "shelf.guide", base: 1, set: { audience: "public", data: { body: Array.from({ length: 1500 }, (_, i) => `Aisle ${i}`).join("\n") } } }] });
    await s.press(/^Waiting/); await s.says("Too much differs here to mark each change."); const card = s.root.querySelectorAll("article").at(-1)!; assert.deepEqual(card.querySelectorAll("summary").map((e) => e.textContent), ["Before", "After"]);
    assert.ok(![...card.querySelectorAll("del"), ...card.querySelectorAll("ins")].some((e) => /Step|Aisle/.test(e.textContent)));
    await kb.close();
  });

  test("Look up takes words or a name, by keyboard", async () => {
    const { kb, show } = await setup("nina"), s = await show(), ask = async (words: string) => { const [input] = s.root.querySelectorAll("input"); input!.focus(); input!.value = words; s.button("Find")!.press(); };
    await s.press("Look up"); await s.until("the field", () => s.root.querySelector("input")); assert.ok(s.text().includes("Name or words"));
    await ask("points for euro"); await s.says("Closest matches"); assert.ok(s.text().includes("points.rule") && s.text().includes("1 point.")); assert.ok(s.focus(), "focus is not lost");
    await s.press("Points"); await s.says("Version 1, in force"); await ask("points.rule"); await s.says("Version 1, in force");
    await ask("zebra crossing"); await s.says("Nothing you may see is called zebra crossing or matches it.");
    const add = (from: number, to: number) => kb.submit(who.olivia!, { reason: "x", ops: Array.from({ length: to - from }, (_, i) => ({ op: "create" as const, key: `lamp.n${from + i}`, kind: "article" as const, title: `Lantern ${from + i}`, data: { body: `Lantern number ${from + i}.` } })) });
    await add(0, 8); await ask("lantern"); await s.says("Lantern 7"); assert.ok(!s.text().includes("These are the first")); await add(8, 9); await ask("lantern"); await s.says("These are the first 8. Use more exact words, or the full name, to narrow it."); await kb.close();
  });

  test("a sign-in page in place of an answer is said in words", async () => {
    const { kb, show, answerWith } = await setup(); answerWith(() => new Response("<p>Sign in</p>", { headers: { "content-type": "text/html" } }));
    const s = await show(); await s.press("Try again"); await s.says("You may need to sign in again."); assert.doesNotMatch(s.text(), /destructure|undefined|null/);
    await kb.close();
  });

  test("a change that still needs approvals is still counted as waiting", async () => {
    const { kb, show } = await setup("omar"); await kb.setSchema(who.olivia!, { ...kb.schema.source, name: "team", approval: "team" });
    await kb.submit(who.olivia!, points(3)); const s = await show(); await s.press("Approve"); await s.says("It still needs"); assert.ok(s.button("Waiting (1)"), s.text());
    await kb.close();
    const solo = await setup(); await solo.kb.submit(who.bot!, points(2)); const t = await solo.show(); await t.press("Approve"); await t.says("Approved and published."); await t.until("Waiting (0)", () => t.button("Waiting (0)"));
    await solo.kb.close();
  });

  test("a report leads to the entry it is about, in its own space", async () => {
    const { kb, show } = await setup(), bot: Actor = { ...who.bot!, spaces: ["main", "agent:bot"] }; who.keeper = { ...who.omar!, id: "keeper", spaces: ["main", "agent:bot"] };
    for (const space of ["main", "agent:bot"]) await kb.submit(space === "main" ? who.olivia! : bot, { reason: "x", evidence, ops: [{ op: "create", key: "mine.x", space, title: `X of ${space}`, ...(space === "main" ? { kind: "fact", data: { value: 1 } } : { kind: "lesson", data: { when: "asked", do: "answer" } }) } as never] });
    await kb.signal(bot, { kind: "wrong", key: "mine.x", space: "agent:bot", note: "no" });
    const { get } = screenOf(kb); assert.deepEqual((await get("keeper", "/api/attention")).body.reports.map((r: any) => [r.space, r.key]), [["agent:bot", "mine.x"]]);
    const s = await screenOn("/kb", (url, init) => akbReview(kb, { base: "/kb", authenticate: () => who.keeper! })(new Request(`https://x.test${url}`, init)));
    await s.press("Needs attention"); await s.press("agent:bot/mine.x"); await s.says("X of agent:bot"); assert.ok(!s.text().includes("X of main"));
    await kb.close();
  });

  test("every part of every kind of change shows on its card", async () => {
    const { kb } = await setup(), owner: Actor = { ...who.olivia!, spaces: ["main", "project:x"] };
    await kb.submit(owner, { reason: "x", ops: [{ op: "update", key: "points.rule", base: 1, set: { data: { statement: "2 points." } } }, { op: "create", key: "returns.rule", kind: "policy", title: "Returns", data: { statement: "30 days." } }] });
    const card = async (op: object) => {
      // Set in place of what waits, so a part can be tried in ways that would never be let in.
      kb.pending = async () => [{ id: "1", author: "bot", reason: "why", ops: [op as never], evidence: [], reviews_needed: 1, review_by: [], approved_by: [], created_at: "2026-01-01T00:00:00.000Z", barred: null }];
      const s = await screenOn("/kb", (url, init) => akbReview(kb, { base: "/kb", authenticate: () => owner })(new Request(`https://x.test${url}`, init))); await s.press.call(null, "Reject…"); return s.root.querySelector("article")!.textContent;
    };
    /** Two values of each part, the second with words that must show. A new part without a line here fails below. */
    const parts: Record<string, [plain: unknown, other: unknown, shows: RegExp]> = {
      space: [undefined, "project:x", /project:x\/points\.rule/], key: ["points.rule", "returns.rule", /returns\.rule/], base: [2, 1, /written for version 1, and what it would change now is version 2/],
      kind: ["policy", "fact", /fact/], title: ["Points", "Other title", /Other title/], data: [{ statement: "2 points." }, { statement: "9 points." }, /9/], audience: [undefined, "public", /Public: anyone can read this/],
      tags: [undefined, ["loyalty"], /tags.*loyalty/], pinned: [undefined, true, /Pinned: everyone who may read this gets it with every question/], override: [undefined, true, /Overrides the standing version/], correct: [undefined, true, /Corrects the past too/],
      valid: [undefined, { from: "2030-01-01", to: "2031-01-01" }, /Applies from 2030-01-01 until 2031-01-01/], from: [undefined, "2030-01-01", /Stops applying on 2030-01-01/],
      read: [undefined, { from: "2030-01-01", to: "2031-01-01" }, /When the author read this, it applied from 2030-01-01 until 2031-01-01\. Approving it will be refused if that has changed\./],
      distinct_from: [undefined, ["points.other"], /different topic from points\.other/], replaces: [[{ key: "a.a", base: 1 }], [{ key: "returns.rule", base: 1 }], /Replaces returns\.rule/],
    };
    /** The same for the parts inside a part, and for what stands beside the changes. */
    const inner: Record<string, [other: object, shows: RegExp]> = {
      "valid.from": [{ valid: { from: "2030-01-01" } }, /Applies from 2030-01-01\./], "valid.to": [{ valid: { to: "2031-01-01" } }, /Applies until 2031-01-01\./],
      "read.from": [{ read: { from: "2030-01-01", to: null } }, /it applied from 2030-01-01 without an end\./], "read.to": [{ read: { from: null, to: "2031-01-01" } }, /it applied until 2031-01-01\./],
      "replaces.space": [{ space: "project:x", replaces: [{ space: "project:x", key: "a.a", base: 1 }] }, /Replaces project:x\/a\.a/], "replaces.key": [{ replaces: [{ key: "returns.rule", base: 1 }] }, /Replaces returns\.rule/], "replaces.base": [{ replaces: [{ key: "points.rule", base: 1 }] }, /written for version 1 of points\.rule, and what it would change now is version 2/],
    };
    const beside: Record<string, [other: object, shows: RegExp | null]> = {
      reason: [{ reason: "Because of the audit" }, /Because of the audit/], run: [{ run: "night-7" }, /Part of the run night-7/], /* Only keeps a repeated request from counting twice. */ idempotency_key: [{ idempotency_key: "k-1" }, null],
      "evidence.type": [{ evidence: [{ type: "system", ref: "memo" }] }, /system memo/], "evidence.ref": [{ evidence: [{ type: "document", ref: "ledger" }] }, /document ledger/], "evidence.quote": [{ evidence: [{ type: "document", ref: "memo", quote: "as agreed" }] }, /“as agreed”/],
    };
    /** The names of the parts inside a part, through "optional" and "list of". */
    const within = (s: any): string[] => s.shape ? Object.keys(s.shape) : s.element ? within(s.element) : s.unwrap ? within(s.unwrap()) : s.in ? within(s.in) : [];
    const given = (names: string[]) => Object.fromEntries(names.map((n) => { assert.ok(parts[n], `say in \`parts\` how "${n}" shows to a reviewer`); return [n, parts[n]![0]]; }).filter(([, v]) => v !== undefined));
    let tried = 0;
    for (const { shape } of Submitted.shape.ops.element.options) {
      const op = shape.op.value, set = "set" in shape ? Object.keys(shape.set.shape) : [], names = Object.keys(shape).filter((n) => n !== "op" && n !== "set"), plain = { op, ...given(names), ...(set.length ? { set: given(set) } : {}) }, usual = await card(plain);
      for (const n of [...names, ...set]) {
        const [, other, shows] = parts[n]!, text = await card(set.includes(n) ? { ...plain, set: { ...given(set), [n]: other } } : { ...plain, [n]: other });
        assert.match(text, shows, `${op}: ${n}`); assert.doesNotMatch(usual, shows, `${op}: ${n}, when it is not there`); tried++;
        if (n !== "data") for (const sub of within((shape as any)[n] ?? (shape as any).set.shape[n])) { const [with_, says] = inner[`${n}.${sub}`] ?? assert.fail(`say in \`inner\` how "${n}.${sub}" shows`); assert.match(await card({ ...plain, ...with_ }), says, `${op}: ${n}.${sub}`); assert.doesNotMatch(usual, says); tried++; }
      }
    }
    assert.ok(tried > 30, String(tried));
    for (const [n, s] of Object.entries(Submitted.shape)) if (n !== "ops") for (const sub of within(s).length ? within(s).map((x) => `${n}.${x}`) : [n]) {
      const [with_, says] = beside[sub] ?? assert.fail(`say in \`beside\` how "${sub}" shows`), fresh = await setup(); if (!says) continue;
      await fresh.kb.submit(who.bot!, { ...points(2), ...with_ }); const s2 = await fresh.show(); await s2.says("points.rule"); assert.match(s2.text(), says, sub); await fresh.kb.close();
    }
    // Even one nobody thought of. And new text for an entry that is pinned already reaches everyone too.
    assert.match(await card({ op: "verify", key: "points.rule", base: 2, brand_new: "surprise" }), /brand new.*surprise/);
    await kb.submit(owner, { reason: "x", ops: [{ op: "update", key: "returns.rule", base: 1, set: { pinned: true } }] });
    assert.match(await card({ op: "update", key: "returns.rule", base: 2, set: { title: "R" } }), /Pinned: everyone/); assert.doesNotMatch(await card({ op: "update", key: "returns.rule", base: 2, set: { pinned: false } }), /Pinned: everyone/);
    await kb.close();
  });
});

test("a body that is too long is refused without being read to its end", async () => {
  const kb = await Akb.open(sqlite(":memory:")), part = new TextEncoder().encode(" ".repeat(16_384));
  for (const [handle, path, most] of [[akbReview(kb, { authenticate: () => who.olivia! }), "/api/review", 200_000], [akbHttp(kb, { authenticate: () => who.olivia! }), "/mcp", 8_000_000]] as const) {
    let sent = 0;
    const body = new ReadableStream({ pull(c) { if (sent > 5 * most) return c.close(); sent += part.length; c.enqueue(part); } });
    const r = await handle(new Request(`https://x.test${path}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body, duplex: "half" } as RequestInit));
    assert.ok(r.status >= 400 && r.status < 500, String(r.status)); assert.ok(sent < most, `${path} read ${sent}`);
  }
  await kb.close();
});

test("the packaged screen and version are the ones in this folder", async () => {
  const at = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
  assert.equal(REVIEW_UI, at("ui/review.js"), "run npm run generate"); assert.equal(VERSION, JSON.parse(at("package.json")).version, "run npm run generate");
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(REVIEW_UI), "text only ever becomes text");
  // It loads where there is no page, as in server rendering, and shows changes word by word.
  const { words } = await import("../ui/review.js");
  assert.deepEqual(words("You have 30 days to return it.", "You have 45 days to return it, unused."), [{ how: "same", text: "You have " }, { how: "cut", text: "30" }, { how: "add", text: "45" }, { how: "same", text: " days to return " }, { how: "cut", text: "it." }, { how: "add", text: "it, unused." }]);
  for (const [a, b] of [["", "x y"], ["a b c", "a c"], ["same", "same"], ["a a b a", "a b a a"]] as const) { const p = words(a, b); assert.equal(p.filter((x) => x.how !== "add").map((x) => x.text).join(""), a); assert.equal(p.filter((x) => x.how !== "cut").map((x) => x.text).join(""), b); }
});

test("a comparison holds for the longest text, and says when it gives up", async () => {
  const { words } = await import("../ui/review.js"), step = (i: number, more = "") => `Step ${i}: look at shelf ${i} and write down what is missing${more}.`, text = (n: number, more = (_: number) => "") => Array.from({ length: n }, (_, i) => step(i, more(i))).join("\n");
  const side = (p: ReturnType<typeof words>, how: "cut" | "add") => p.filter((x) => x.how !== (how === "cut" ? "add" : "cut")).map((x) => x.text).join(""), n = Math.floor(MOST.data / (step(10_000, " today").length + 1));
  for (const [before, after, most] of [[text(n), text(n, (i) => i === 0 || i === n - 1 ? " today" : ""), 40], ["word ".repeat(MOST.data / 5), `first ${"word ".repeat(MOST.data / 5 - 2)}last`, 40]] as const) {
    const p = words(before, after); assert.ok(p.every((x) => !x.whole)); assert.ok(p.filter((x) => x.how !== "same").map((x) => x.text).join("").length < most * 2); assert.equal(side(p, "cut"), before); assert.equal(side(p, "add"), after);
  }
  const all = [text(n), text(n, () => " today").replaceAll("Step", "Part")] as const, p = words(...all); assert.deepEqual(p.map((x) => [x.how, x.whole]), [["cut", true], ["add", true]]); assert.deepEqual([side(p, "cut"), side(p, "add")], all);
});

test("two values that differ never show as the same, whatever a field holds", async () => {
  const { words } = await import("../ui/review.js"), kb = await Akb.open(sqlite(":memory:")), { get } = screenOf(kb);
  let n = 7; const pick = <T>(list: readonly T[]): T => list[(n = (n * 48_271) % 2_147_483_647) % list.length]!, some = <T>(make: () => T) => Array.from({ length: pick([0, 1, 2, 3]) }, make);
  const word = () => some(() => pick(["a", "b", "1", "true", "null", "- a", "a b", " ", "  ", "\n", "\r\n", "\t", "\u00a0", "\u200b", "\u{e0061}", '"', "\\n", "[]", "{}", ""])).join("");
  const kinds: Record<string, () => unknown> = { string: word, number: () => pick([0, 1, -1, 1.5]), integer: () => pick([0, 1, 2]), boolean: () => pick([true, false]), null: () => null };
  const value = (d: any): unknown => { if (d.enum) return pick(d.enum); const t = pick([d.type ?? "string"].flat()); return t === "array" ? some(() => value(d.items ?? {})) : t === "object" ? Object.fromEntries(Object.entries(d.properties ?? { a: {}, b: {} }).filter(() => pick([true, false])).map(([k, x]) => [k, value(x)])) : (kinds[t as string] ?? assert.fail(`say how to make a ${t}`))(); };
  const fields = [...kb.schema.kinds.values()].flatMap((k) => Object.values(k.fields)), types = [...new Map(fields.map((d) => [JSON.stringify([d.type, d.enum, d.items, d.properties]), d])).values(), { type: ["array", "string", "number", "boolean", "object"] }];
  const pairs: [unknown, unknown][] = [[["a", "b"], ["a\nb"]], [["a", "b"], ["a\n- b"]], ["1", 1], [[], undefined], ["", undefined], ["a", "a\n"], ["a b", "a  b"], [["1"], [1]], ["- a", ["a"]]];
  for (const d of types) for (let i = 0; i < 150; i++) pairs.push([pick([() => value(d), () => undefined])(), value(d)], [value(d), value(d)]);
  const one = (v: unknown) => ({ title: "T", audience: "internal", tags: [], pinned: false, data: v === undefined ? {} : { it: v } });
  kb.pending = async () => [{ id: "1", author: "bot", reason: "why", ops: pairs.map(() => ({ op: "update", key: "a.b", base: 1, set: {} })) as never, evidence: [], reviews_needed: 1, review_by: [], approved_by: [], created_at: "2026-01-01T00:00:00.000Z", barred: null }];
  kb._grounds = async () => pairs.map(([a, b]) => ({ kind: "fact", before: one(a), after: one(b), stale: [] }) as never);
  const { entries } = (await get("olivia", "/api/pending")).body.changes[0], told = /[^\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u; let differ = 0;
  for (const [i, [a, b]] of pairs.entries()) {
    const [f] = entries[i].fields, say = JSON.stringify([a, b, f]);
    if (isDeepStrictEqual(a, b)) { assert.equal(f, undefined, say); continue; }
    differ++; assert.ok(f, say); assert.ok((f.before === null || f.after === null ? [f.before ?? f.after] : words(f.before, f.after).filter((p) => p.how !== "same").map((p) => p.text)).some((t: string) => told.test(t)), say);
  }
  assert.ok(differ > 1000, String(differ)); assert.deepEqual(entries[0].fields, [{ field: "it", before: "- a\n- b", after: "- a\n  b" }]);
  await kb.close();
});

test("the React wrapper makes the element in the browser only, with request on it before src", async () => {
  // A stand-in for React. The real one sets the props of an element in their order, before the element is in the page and loads.
  const react = "export const createElement = (tag, props) => ({ tag, props: Object.entries(props) }); export const useSyncExternalStore = (_, here, server) => globalThis.document ? here() : server();";
  const hooks = registerHooks({ resolve: (name, context, next) => name === "react" ? { url: `data:text/javascript,${encodeURIComponent(react)}`, shortCircuit: true } : next(name, context) });
  const { AkbReview } = await import("../ui/react.js"); hooks.deregister();
  const request = (url: string, init?: RequestInit) => fetch(url, init);
  assert.equal(AkbReview({ src: "/kb", request }), null, "made by a server it would load without the headers of request");
  Object.assign(globalThis, { document: {} });
  try {
    assert.deepEqual(AkbReview({ src: "/kb", request, id: "screen" }), { tag: "akb-review", props: [["id", "screen"], ["request", request], ["src", "/kb"]] });
    const made: { props: [string, unknown][] } = AkbReview({ src: "/kb" }) as never; assert.equal(typeof made.props[0]![1], "function", "without request it is fetch, also after it had one");
  } finally { Reflect.deleteProperty(globalThis, "document"); }
});

test("akb review serves this machine only, to whoever has the address it printed", async (t) => {
  const d = tmp(), kb = await Akb.open(sqlite(join(d, "akb.db")));
  await kb.submit(who.olivia!, { reason: "seed", ops: [{ op: "create", key: "a.b", kind: "fact", title: "A", data: { value: 1 } }] }); await kb.close();
  const p = spawn(process.execPath, ["--no-warnings", fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "review", "--as", "omar"], { cwd: d }); t.after(() => p.kill());
  const url = await new Promise<string>((ok, no) => { let s = ""; p.stdout.on("data", (c) => { s += c; const m = /http:\S+/.exec(s); if (m) ok(m[0]); }); p.on("exit", () => no(new Error(s))); }), at = new URL(url).origin;
  assert.equal((await fetch(`${at}/`)).status, 401); assert.equal((await fetch(`${at}/?key=wrong`)).status, 401);
  const first = await fetch(url, { redirect: "manual" }), cookie = first.headers.get("set-cookie")!; assert.equal(first.status, 303); assert.match(cookie, /HttpOnly; SameSite=Strict/);
  const r = await fetch(`${at}/api/published`, { headers: { cookie: cookie.split(";")[0]! } }); assert.equal(((await r.json()) as any).changes[0].reason, "seed");
});
