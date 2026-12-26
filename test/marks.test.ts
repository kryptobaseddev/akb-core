import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Akb, akbTools, sqlite, type Actor, type Op } from "../src/index.ts";
import { Passages, cost, split, tame } from "../src/brief.ts";
import { BRIEF } from "../src/limits.ts";
import { DRIVERS } from "./drivers.ts";

const owner: Actor = { id: "olga", kind: "human", roles: ["owner"], audience: "restricted" };
const bot: Actor = { id: "bot", kind: "agent", audience: "internal" }, site: Actor = { id: "site", kind: "agent", audience: "public" };
const fact = (key: string, value: number, unit: string, more: { title?: string; data?: object; audience?: string } = {}): Op => ({ op: "create", kind: "fact", key, title: more.title ?? key.replaceAll(".", " "), ...(more.audience ? { audience: more.audience } : {}), data: { value, unit, ...more.data } });
const qa = (key: string, question: string, answer: string, more: object = {}): Op => ({ op: "create", kind: "qa", key, title: question, data: { question, answer, ...more } });
const upd = (key: string, base: number, data: object, valid?: { from?: string; to?: string }, override = false): Op => ({ op: "update", key, base, set: { data: { ...data } }, ...(valid ? { valid } : {}), ...(override ? { override } : {}) });
const HOLIDAY = { from: "2026-12-01", to: "2026-12-24" };

for (const [name, open] of Object.entries(DRIVERS)) describe(`what a reader is warned of on ${name}`, () => {
  const setup = async (...ops: Op[]) => {
    let t = Date.parse("2026-12-01T10:00:00Z");
    const kb = await Akb.open(await open(), { clock: () => new Date(t += 1000) }), set = (...o: Op[]) => kb.submit(owner, { ops: o, reason: "set up" });
    if (ops.length) await set(...ops);
    return { kb, set, agent: kb.as(bot), wait: (ms: number) => { t += ms; } };
  };

  test("an empty change list makes no claim about erased entries or schema changes", async () => {
    const { kb, agent } = await setup(), space = "user:42", key = "reply.style";
    try {
      const reader = kb.as({ ...bot, spaces: [space] }), person = { ...owner, spaces: [space, "main"] };
      await kb.submit(person, { reason: "set up", ops: [{ op: "create", space, key, kind: "preference", title: "Reply style", data: { topic: "Reply style", value: "short" } }] });
      assert.match(await reader.read([key]), /short/);
      const before = await kb.head();
      await kb.forget(person, space, key);
      const erased = await kb.head();
      assert.ok(erased > before);
      for (const a of [reader, agent]) assert.equal(await a.changes(before), `No entry changes or reports to show.\n#${erased}`);
      const adopted = await kb.setSchema(person, { akb: "1.0", name: "shop", version: "1.0.0", extends: "akb-core" });
      assert.equal(adopted.status, "published");
      assert.equal(await agent.changes(erased), `No entry changes or reports to show.\n#${adopted.seq}`);
    } finally { await kb.close(); }
  });

  test("neither a warning nor what changed names what a reader may not know", async () => {
    const { kb, set } = await setup(fact("open.fee", 1, "kg"), fact("shut.fee", 2, "kg"), qa("fee.sum", "What is the fee?", "It is {{shut.fee}}."), fact("gone.fee", 7, "kg")), head = await kb.head(), away: Actor = { id: "away", kind: "agent", audience: "internal", spaces: ["market:eu"] };
    await kb.submit({ ...owner, spaces: ["market:eu", "main"] }, { reason: "x", ops: [{ ...qa("fee.eu", "What is the fee there?", "It is {{open.fee}}."), space: "market:eu" }] });
    const start = await kb.head(), seen = await kb.as(away).changes(0), at = seen.split("#").at(-1)!;
    await kb.signal(owner, { kind: "wrong", key: "open.fee", note: "no" }); await kb.signal(bot, { kind: "wrong", key: "open.fee", note: "no" });
    // Someone who sees the value of a fact but has no access to where it is kept hears that it is doubted, and not its name.
    assert.deepEqual((await kb.get(away, "fee.eu"))!.marks, ["a fact kept elsewhere reported wrong"]);
    await set(upd("open.fee", 1, { value: 5 }), upd("fee.sum", 1, { answer: "It is {{open.fee}}." }), { op: "update", key: "shut.fee", base: 1, set: { audience: "restricted" } }, { op: "update", key: "gone.fee", base: 1, set: { audience: "restricted" } });
    const eu = [JSON.stringify(await kb.changes(away, { since: start })), await kb.as(away).changes(at), await kb.as(away).read(["market:eu/fee.eu@1"]), JSON.stringify(await kb.check(away, { citations: ["market:eu/fee.eu@1"], reference: "r" }))];
    for (const text of eu) { assert.doesNotMatch(text, /open\.fee/); assert.match(text, /5 kg|a fact kept elsewhere/); }
    // What someone could read and may no longer read is not told of, and text that showed it is told of without it.
    const staff = [JSON.stringify(await kb.changes(bot, { since: head })), await kb.as(bot).changes(head), await kb.as(bot).read(["fee.sum@1"])];
    for (const text of staff) { assert.doesNotMatch(text, /shut\.fee|gone\.fee|2 kg|7 kg/); assert.match(text, /It is 5 kg/); }
    assert.match(staff[0]!, /It is \[unavailable\]\./); await kb.close();
  });

  test("a warning on an entry shows in every view of it", async () => {
    const { kb, set, agent } = await setup(fact("ship.limit", 30, "kg", { title: "Weight limit" }), fact("ship.base", 1, "kg"), { op: "create", kind: "article", key: "ship.guide", title: "Guide to shipping", data: { body: "Text", depends_on: ["ship.base"] } });
    const head = await kb.head();
    await set(upd("ship.limit", 1, { value: 99 }, HOLIDAY, true), upd("ship.base", 1, { value: 2 }));
    await kb.signal(bot, { kind: "wrong", key: "ship.limit", note: "no" });
    const limit = ["temporary", "until 2026-12-24", "reported wrong"], guide = ["basis changed: ship.base@2"];
    for (const [key, marks] of [["ship.limit", limit], ["ship.guide", guide]] as const) {
      const said = marks.join(", ");
      assert.deepEqual((await kb.get(bot, key))!.marks, marks);
      assert.deepEqual((await kb.list(bot, { prefix: key }))[0]!.marks, marks);
      assert.deepEqual((await kb.search(bot, key)).find((h) => h.key === key)!.marks, marks);
      for (const text of [await agent.read([key]), (await agent.ask(key.replace(".", " "))).text, await agent.read(["ship.*"]), (await kb.context(bot, { query: key })).text]) assert.ok(text.includes(said), `${said} in ${text}`);
    }
    assert.match(await agent.read(["ship.limit@2", "ship.guide@1"]), /^ship\.limit@2 still stands, but: temporary, until 2026-12-24, reported wrong\nFrom 2026-12-24 ship\.limit@1: 99 kg → 30 kg\nship\.guide@1 still stands, but: basis changed: ship\.base@2$/);
    assert.equal(await agent.read(["ship.limit@1"]), "[ship.limit@2, checked, temporary, until 2026-12-24, reported wrong] changed since ship.limit@1: 30 kg → 99 kg\nFrom 2026-12-24 ship.limit@1: 99 kg → 30 kg");
    assert.match(await agent.changes(head), /^~ ship\.limit@2 \[temporary, until 2026-12-24, reported wrong\] 30 kg → 99 kg$/m);
    assert.match(await agent.read(["ship.base"]), /^\[ship\.base@2, checked\] /, "nothing is added where nothing is unusual");
    assert.deepEqual((await kb.list(bot, { prefix: "ship.base" }))[0], { citation: "ship.base@2", key: "ship.base", space: "main", kind: "fact", title: "ship base" });
    await kb.close();
  });

  test("results that are only named show their warnings", async () => {
    const kinds = ["glass", "metal", "paper", "wood", "stone"], { kb, agent } = await setup(...kinds.map((x, i) => fact(`ship.limit-${x}`, 10 + i, "kg", { title: `Shipping weight limit for ${x}` })));
    for (const x of kinds) await kb.signal(owner, { kind: "wrong", key: `ship.limit-${x}`, note: "no" });
    // The report was written by someone who may read more, so this caller does not hear of it.
    assert.doesNotMatch((await agent.ask("shipping weight limit")).text, /reported/);
    for (const x of kinds) await kb.signal(bot, { kind: "wrong", key: `ship.limit-${x}`, note: "no" });
    assert.match((await agent.ask("shipping weight limit")).text.split("Also:")[1]!, /ship\.limit-\w+@1 \[reported wrong\] 1\d kg/);
    await kb.close();
  });

  test("text shows what is wrong with the facts in it, unless the reader may not see them there", async () => {
    const { kb, set, agent } = await setup(fact("a.one", 30, "days", { audience: "public" }), fact("a.two", 5, "days"), qa("q.one", "How long to return?", "You have {{a.one}}.", { notes: "Staff get {{a.two}}." }));
    await kb.signal(bot, { kind: "wrong", key: "a.one", note: "contract says 14" });
    await set(upd("a.two", 1, { value: 6 }, HOLIDAY, true), { op: "update", key: "q.one", base: 1, set: { audience: "public" } });
    assert.match(await agent.read(["q.one"]), /^\[q\.one@2 \+ a\.one@1 \+ a\.two@2, checked, public, verbatim, a\.one reported wrong, a\.two temporary until 2026-12-24\]/);
    assert.match(await agent.read(["q.one@2"]), /still stands, but: a\.one reported wrong, a\.two temporary/);
    assert.equal((await kb.get(site, "q.one"))!.marks, undefined);
    assert.equal((await kb.list(site, { prefix: "q" }))[0]!.marks, undefined);
    await kb.close();
  });

  test("a version read before its time says when it starts", async () => {
    const { kb, set, agent } = await setup(fact("a.one", 30, "days"));
    await set(upd("a.one", 1, { value: 45 }, { from: "2027-01-01" }));
    assert.match(await agent.read(["a.one"], { at: "2027-03-01" }), /^\[a\.one@2, checked, from 2027-01-01\]/);
    assert.match(await agent.read(["a.*"], { at: "2027-03-01" }), /a\.one@2 \[from 2027-01-01\] 45 days/);
    await kb.close();
  });

  test("what changed since a revision names every field of a fact", async () => {
    const { kb, set, agent } = await setup(fact("fee.late", 5, "EUR", { data: { subject: "late return", attribute: "fee" } }));
    await set(upd("fee.late", 1, { value: 9, subject: "late return of furniture" }));
    assert.match(await agent.read(["fee.late@1"]), /5 EUR → 9 EUR; subject: late return → late return of furniture$/);
    await kb.close();
  });

  test("catching up tells of what is different on any date", async () => {
    const { kb, set, agent } = await setup(fact("a.one", 30, "days"), fact("b.two", 5, "kg"), fact("c.three", 7, "km")), since = async (n: number) => (await agent.changes(n)).split("\n").slice(0, -1);
    let head = await kb.head();
    const end = await set({ op: "retire", key: "a.one", base: 1, from: "2027-01-01" });
    assert.deepEqual(await since(head), ["- a.one@1 no longer applies from 2027-01-01 (30 days)"]);
    const [c] = (await kb.changes(bot, { since: head })).changes; assert.deepEqual([c!.what, c!.before!.citation, c!.after, c!.from], ["scheduled", "a.one@1", null, "2027-01-01T00:00:00.000Z"]);
    let mid = await kb.head(); await kb.undo(owner, end.id, "it stays");
    assert.deepEqual(await since(mid), ["a.one@1 stays after 2027-01-01: 30 days"]); assert.deepEqual(await since(head), ["No entry changes or reports to show."]);
    // Every scheduled version, each beside the one before it.
    head = await kb.head();
    const plan = await set(upd("b.two", 1, { value: 6 }, { from: "2027-01-01", to: "2027-02-01" }), upd("b.two", 1, { value: 9 }, { from: "2027-02-01" }), upd("c.three", 1, { value: 8 }, HOLIDAY, true));
    assert.deepEqual(await since(head), ["b.two@2 [until 2027-02-01] from 2027-01-01: 5 kg → 6 kg", "b.two@3 from 2027-02-01: 6 kg → 9 kg", "~ c.three@2 [temporary, until 2026-12-24] 7 km → 8 km"]);
    // A plan that was dropped is news to whoever knew of it.
    mid = await kb.head(); await kb.undo(owner, plan.id, "no");
    assert.equal((await since(mid))[0], "b.two@1 stays after 2027-01-01: 5 kg"); assert.deepEqual(await since(head), ["No entry changes or reports to show."]);
    await kb.close();
  });

  test("catching up tells of a past that was rewritten", async () => {
    const { kb, set } = await setup({ ...fact("a.one", 30, "days"), valid: { from: "2026-01-01" } }), head = await kb.head();
    await set({ ...upd("a.one", 1, { value: 14 }, { from: "2026-02-01", to: "2026-03-01" }), correct: true });
    assert.match(await kb.as(bot).changes(head), /^a\.one@2 \[until 2026-03-01\] from 2026-02-01: 30 days → 14 days$/m);
    await kb.close();
  });

  test("nothing is called current that reads differently, though it is the same version", async () => {
    const { kb, set, agent, wait } = await setup(fact("ret.window", 30, "days"), fact("ret.fee", 5, "euro"), qa("ret.how-long", "How long to return?", "You have {{ret.window}} and pay {{ret.fee}}.")), was = await agent.ask("how long to return"), cited = "ret.how-long@1";
    const check = (...citations: string[]) => kb.check(bot, { citations, reference: "m" }), before = [cited, "ret.window@1", "ret.fee@1"];
    assert.equal(await agent.read([cited]), `Still current: ${cited}.`); assert.ok((await check(cited)).ok);
    for (const c of before) assert.ok(was.citations.includes(c));
    await set(upd("ret.window", 1, { value: 14 }));
    const now = "[ret.how-long@1 + ret.window@2 + ret.fee@1, checked, verbatim] How long to return? You have 14 days and pay 5 euro.\nchanged in it: ret.window@2 30 days → 14 days";
    assert.equal(await agent.read([cited]), now); assert.equal(await agent.read([cited], { reference: "m2" }), now);
    assert.deepEqual(await check(cited), { ok: false, replaced: [{ cited, now: cited, moved: ["ret.window@2"] }] });
    assert.deepEqual((await check(...was.citations)).replaced, [{ cited: "ret.window@1", now: "ret.window@2" }], "the fact says it, once");
    // Citing the fact beside it says which value was meant.
    assert.ok((await check(...(await agent.ask("how long to return")).citations)).ok); assert.equal(await agent.read([cited, "ret.window@2"]), `Still current: ${cited}, ret.window@2.`);
    assert.match(await agent.read([cited, "ret.window@1"]), /You have 14 days and pay 5 euro\.\nchanged in it/);
    // Back at the first value: whoever read it in between has the other one.
    await set(upd("ret.window", 2, { value: 30 })); assert.match(await agent.read([cited]), /changed in it: ret\.window@3 14 days → 30 days$/);
    // A date changes it as well as a hand does.
    await set({ op: "update", key: "ret.how-long", base: 1, set: { data: { answer: "Up to {{ret.window}}." } } }); assert.equal(await agent.read(["ret.how-long@2"]), "Still current: ret.how-long@2.");
    assert.match(await agent.read([cited]), /How long to return\? Up to 30 days\.\nchanged since ret\.how-long@1/);
    await set(upd("ret.window", 3, { value: 60 }, { from: "2026-12-10", to: "2026-12-24" }, true)); assert.equal(await agent.read(["ret.how-long@2"]), "Still current: ret.how-long@2.");
    wait(25 * 86_400_000);
    assert.match(await agent.read(["ret.how-long@2"]), /Up to 30 days\.\nchanged in it: ret\.window@3 60 days → 30 days$/);
    // A fact that took the place of the one cited is told of by that citation alone.
    await set(fact("old.fee", 5, "euro"), qa("old.answer", "What is the fee?", "It is {{old.fee}}.")); const { citations } = await agent.ask("what is the fee", { kind: "qa" });
    await set({ op: "supersede", kind: "fact", key: "new.price", title: "New price", data: { value: 7, unit: "euro" }, replaces: [{ key: "old.fee", base: 1 }] });
    assert.deepEqual((await check(...citations)).replaced, [{ cited: "old.fee@1", now: "new.price@1" }]);
    // Nothing of a change that was undone is left in what stands, but someone may have read it.
    await set({ op: "update", key: "ret.how-long", base: 2, set: { data: { answer: "Within {{ret.window}}." } } }); const { id } = await set({ ...upd("ret.window", 3, { value: 45 }), correct: true });
    await kb.undo(owner, id, "no"); assert.match(await agent.read(["ret.how-long@3"]), /Within 30 days\.\nchanged in it: ret\.window@\d 45 days → 30 days$/);
    await kb.close();
  });

  test("changes spell out every text that is new, or name it with where to read it", async () => {
    const many = Array.from({ length: 60 }, (_, i) => qa(`q.n${String.fromCharCode(97 + i % 26)}${i < 26 ? "a" : i < 52 ? "b" : "c"}`, `What about ${i} of them?`, `It is {{a.one}}, counted from the day on which the parcel left the warehouse. ${`Then number ${i} says a thing. `.repeat(6)}`));
    const { kb, set, agent } = await setup(fact("a.one", 30, "days"), ...many), head = await kb.head(); await set(upd("a.one", 1, { value: 14 }));
    const said = await agent.changes(head, { limit: 100 }), lines = said.split("\n");
    assert.ok(cost(said) < BRIEF.read + 500, String(cost(said))); assert.match(said, /~ q\.naa@1 answer:\n- It is 30 days, .*\n\+ It is 14 days, /);
    const rest = lines.find((l) => l.startsWith("New text too"))!.match(/q\.\w+@1/g)!; assert.equal(lines.filter((l) => l.startsWith("~ q.")).length + rest.length, 60);
    for (const r of rest) assert.match(await agent.read([r]), /It is 14 days, /);
    assert.match(await agent.changes(head), /^and 11 more; limit 61 shows all, or narrow it with a key$/m);
    await kb.close();
  });

  test("a value that applied for a while in between is told", async () => {
    for (const override of [true, false]) {
      let now = Date.parse("2026-12-01T10:00:00Z");
      const kb = await Akb.open(await open(), { clock: () => new Date(now += 1000) }), agent = kb.as(bot);
      await kb.submit(owner, { reason: "x", ops: [fact("ret.window", 30, "days"), qa("ret.how-long", "How long to return?", "You have {{ret.window}}.")] });
      await kb.submit(owner, { reason: "x", ops: [upd("ret.window", 1, { value: 60 }, { from: "2026-12-10", to: "2026-12-24" }, override)] });
      now = Date.parse("2026-12-15T10:00:00Z"); const { text, head } = await agent.ask("ret window"); assert.match(text, /60 days/);
      now = Date.parse("2026-12-26T10:00:00Z");
      for (const since of [head, "2026-12-15T10:00:00Z"]) assert.match(await agent.changes(since), /^~ ret\.window@\d 60 days → 30 days$/m, String(since));
      await kb.close();
    }
  });

  test("catching up takes names as read does, and a fact elsewhere counts where it is shown", async () => {
    const { kb, set, agent } = await setup(fact("a.one", 30, "days"), qa("q.one", "How long to return?", "You have {{a.one}}."), fact("q.two", 1, "kg")), start = await kb.head();
    for (const prefix of ["a.*", "a", "a.one", "a.one@1", "*"]) assert.match(await agent.changes(0, { prefix }), /^\+ a\.one@1 30 days$/m, prefix);
    await assert.rejects(agent.changes(0, { prefix: "Return window" }), /"Return window" is not a key/);
    const more = akbTools(kb, bot).find((t) => t.name === "akb_more")!;
    assert.match(String((await more.execute({ do: "changes", since: 0, key: "a.one@1" }) as { result: string }).result), /a\.one@1 30 days/);
    await set(upd("a.one", 1, { value: 45 }));
    assert.equal(await agent.changes(start, { prefix: "q.*" }), `~ q.one@1 answer: You have 30 days. → You have 45 days.\n#${await kb.head()}`);
    assert.match(await agent.changes(start), /^~ a\.one@2 30 days → 45 days\n~ q\.one@1 answer: You have 30 days\. → You have 45 days\.$/m, "its own text is new as well");
    await kb.close();
  });

  test("a line that names an entry outside main says where it is", async () => {
    const { kb } = await setup(fact("mine.x", 1, "kg")), own: Actor = { ...bot, spaces: ["agent:bot", "market:eu", "main"] }, agent = kb.as(own);
    await kb.submit({ ...owner, spaces: ["market:eu", "main"] }, { reason: "x", ops: [{ ...fact("mine.x", 2, "kg"), space: "market:eu" }, { ...qa("q.eu", "How heavy?", "Up to {{mine.x}}."), space: "market:eu" }] });
    await kb.signal(own, { kind: "wrong", key: "mine.x", space: "market:eu", note: "n" }); await kb.signal(own, { kind: "unclear", key: "mine.x", note: "m" });
    assert.match(await agent.todo(), /reported \(2\): market:eu\/mine\.x wrong: n .*; mine\.x unclear: m /);
    assert.match(await agent.read(["market:eu/q.eu"]), /, market:eu\/mine\.x reported wrong\]/);
    await assert.rejects(kb.submit({ ...owner, spaces: ["market:eu"] }, { reason: "x", ops: [{ op: "update", space: "market:eu", key: "mine.x", base: 7, set: { data: { value: 3 } } }] }), /^AkbError: market:eu\/mine\.x is at revision 1/);
    await kb.close();
  });

  test("a long text in any script stays within the budget, and says what was left out", async () => {
    const page = (key: string, body: string): Op => ({ op: "create", kind: "article", key, title: key.replace(".", " "), data: { body } });
    const texts = { zh: "退货政策说明。".repeat(5000), solid: "x".repeat(40_000), emoji: "😀".repeat(20_000), words: "word ".repeat(8000).trim(), headings: "## 退货 政策\n".repeat(4000), title: `# ${"长".repeat(30_000)}` };
    const { kb, set, agent } = await setup(...Object.entries(texts).map(([k, body]) => page(`g.${k}`, body))), head = await kb.head();
    for (const k of Object.keys(texts)) {
      const asked = (await agent.ask(`g ${k}`)).text, read = await agent.read([`g.${k}`]);
      assert.ok(asked.length < 5000, `${k}: ${asked.length}`); assert.match(asked, /tokens in all/, k); assert.ok(asked.isWellFormed(), k);
      assert.ok(read.length < 8000, `${k}: ${read.length}`); assert.match(read, /part 1 of \d+; use part or find/, k);
    }
    await set({ op: "update", key: "g.zh", base: 1, set: { data: { body: "换货政策说明。".repeat(5000) } } }, { op: "update", key: "g.solid", base: 1, set: { data: { body: "y".repeat(40_000) } } });
    assert.match(await agent.read(["g.solid@1"]), /changed since g\.solid@1: .*tokens in all\)/s); assert.ok((await agent.read(["g.solid@1"])).length < 10_000);
    assert.ok((await agent.changes(head)).length < 3000);
    await kb.close();
  });
});

test("the time to read a text grows with its length and not faster, however blank it is", async () => {
  const kb = await Akb.open(sqlite(":memory:")), agent = kb.as(bot), blank = (n: number) => `Start.${"\n".repeat(n)}End.`, sizes = { short: 50_000, long: 499_000 };
  for (const [k, n] of Object.entries(sizes)) await kb.submit(owner, { reason: "x", ops: [{ op: "create", kind: "article", key: `page.${k}`, title: `A ${k} page`, data: { body: blank(n) } }] });
  // The longest an entry may hold, and ten times the text. Were each line looked at from every line before it, that would take a hundred times as long.
  const best = async (run: () => unknown) => { let least = Infinity; for (let i = 0; i < 3; i++) { const from = performance.now(); await run(); least = Math.min(least, performance.now() - from); } return least; };
  for (const [what, run] of [["read", (k: keyof typeof sizes) => agent.read([`page.${k}`])], ["tame", (k: keyof typeof sizes) => tame(blank(sizes[k]))]] as const) {
    const short = await best(() => run("short")), long = await best(() => run("long"));
    assert.ok(long < 40 * Math.max(short, 0.5), `${what}: ${long} ms against ${short} ms`);
  }
  assert.equal(tame("\n\n \u00a0[x.y@4, checked] a\n\n[z] b"), "\n\n \u00a0\\[x.y@4, checked] a\n\n[z] b");
  await kb.close();
});

test("a long text cut into parts loses nothing", () => {
  const say = (t: string) => split(t).reduce((all, p, i) => `${all}${i ? p.glue ?? " " : ""}${p.text}`, "");
  for (const t of ["x".repeat(5001), "😀".repeat(3000), Array.from({ length: 900 }, (_, i) => `word${i}`).join(" "), `Short one. ${"y".repeat(2000)} and more. The end.`]) {
    assert.equal(say(t), t); assert.ok(split(t).every((p) => cost(p.text) <= BRIEF.piece && p.text.isWellFormed()));
  }
  assert.deepEqual(split("# Not refundable\n\n# Refundable\n\nCards"), [{ under: "", text: "# Not refundable" }, { under: "Refundable", heads: "# Refundable", text: "Cards" }]);
  assert.deepEqual(split("# Install\n\n## Linux\n\nGlibc\n\n## Windows\n\n### Needs\n\nVersion 11").map((p) => [p.under, p.heads, p.text]), [["Install > Linux", "# Install\n## Linux", "Glibc"], ["Install > Windows > Needs", "## Windows\n### Needs", "Version 11"]]);
  const guide = `# Install\n\n## Linux\n\n### Needs\n\nGlibc 2.31.\n\n## Windows\n\n### Needs\n\nVersion 11. ${"Other words about nothing much. ".repeat(80)}`;
  assert.match(new Passages().best(guide, ["windows install"], BRIEF.passage).text, /Install > Windows > Needs: Version 11\./, "headings lead to their text");
  const { text } = new Passages().best("z".repeat(3000), ["nothing like it"], BRIEF.passage);
  assert.match(text, /^z+ …$/, "parts of one word are not pulled apart");
});
