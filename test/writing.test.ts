import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Write } from "../src/agent.ts";
import { Akb, AkbError, akbTools, importBundle, type Actor, type Op } from "../src/index.ts";
import { DRIVERS } from "./drivers.ts";

// What an agent writes is never lost, mixed with another's work or shown to more people without a word.
const owner: Actor = { id: "olivia", kind: "human", roles: ["owner"], audience: "restricted", spaces: ["user:42", "market:eu", "main"] }, omar: Actor = { ...owner, id: "omar" };
const bot = (id: string, more: Partial<Actor> = {}): Actor => ({ id, kind: "agent", audience: "internal", ...more });
const memo = { source: "document:memo" };
const code = (c: string, re?: RegExp) => (e: unknown) => { assert.ok(e instanceof AkbError); assert.equal(e.code, c, e.message); if (re) assert.match(e.message, re); return true; };
const fact = (key: string, value: string | number, unit?: string, more: Partial<Extract<Op, { op: "create" }>> = {}) => ({ op: "create", kind: "fact", key, title: key.replaceAll(".", " "), data: { value, ...(unit ? { unit } : {}) }, ...more }) as Op;
const guide = (key: string, body: string, data: object = {}, more: object = {}) => ({ op: "create", kind: "article", key, title: key.replaceAll(".", " "), data: { body, ...data }, ...more }) as Op;
const answer = (key: string, question: string, says: string) => ({ op: "create", kind: "qa", key, title: question, data: { question, answer: says } }) as Op;

for (const [name, open] of Object.entries(DRIVERS)) describe(`writing on ${name}`, () => {
  const setup = async (...ops: Op[]) => {
    let t = Date.parse("2026-12-01T10:00:00Z");
    const kb = await Akb.open(await open(), { clock: () => new Date(t += 1000) }), set = (...o: Op[]) => kb.submit(owner, { ops: o, reason: "set up" });
    if (ops.length) await set(...ops);
    return { kb, set, value: async (key: string, at?: string) => (await kb.get(owner, key, { at }))?.data.value };
  };
  const moved = (key: string, base: number, data: object, more: object = {}) => ({ op: "update", key, base, set: { data }, ...more }) as Op;

  test("ask gives nothing from a space the caller has no access to", async () => {
    const { kb } = await setup(fact("secret.margin", 62, "percent"), guide("eu.guide", "How prices work in Europe", { depends_on: ["secret.margin"] }, { space: "market:eu" }));
    assert.doesNotMatch((await kb.as(bot("eu", { spaces: ["market:eu"] })).ask("prices europe")).text, /62 percent/);
    assert.match((await kb.as(bot("both", { spaces: ["market:eu", "main"] })).ask("prices europe")).text, /62 percent/);
    await kb.close();
  });

  test("a report goes to what replaced the entry, and one that nobody will see says so", async () => {
    const { kb, set } = await setup(fact("a.old", 30, "days"), fact("pay.day", 5, undefined, { space: "market:eu" }));
    await set({ ...fact("a.fresh", 31, "days"), op: "supersede", replaces: [{ key: "a.old", base: 1 }] } as Op);
    const more = akbTools(kb, bot("a", { spaces: ["market:eu", "main"] })).find((t) => t.name === "akb_more")!, report = async (key: string) => { const r = await more.execute({ do: "report", problem: "wrong", note: "bad", key }); assert.ok(r.ok); return r.result; };
    assert.equal(await report("a.old@1"), "Reported. Readers now see the mark on a.fresh until it is changed or confirmed.");
    assert.deepEqual((await kb.get(bot("b"), "a.fresh"))!.flagged, ["wrong"]);
    assert.equal(await report("a.frsh"), "Reported, but no reader sees it: a.frsh names nothing that applies now.");
    // A key that names its space is about the entry there.
    await kb.signal(owner, { kind: "unclear", key: "market:eu/pay.day@1", note: "gross?" });
    assert.deepEqual((await kb.get(owner, "pay.day"))!.flagged, ["unclear"]);
    await kb.close();
  });

  test("an answer whose embedded value may have moved is not called current", async () => {
    const { kb, set } = await setup(fact("a.one", 30, "days"), answer("q.one", "How long to return?", "You have {{a.one}}.")), a = kb.as(bot("a"));
    assert.equal(await a.read(["q.one@1"]), "Still current: q.one@1.");
    await set(moved("a.one", 1, { value: 45 }));
    assert.equal(await a.read(["q.one@1"]), "[q.one@1 + a.one@2, checked, verbatim] How long to return? You have 45 days.\nchanged in it: a.one@2 30 days → 45 days");
    // Whoever names the value as it is now has seen it.
    assert.equal(await a.read(["q.one@1", "a.one@2"]), "Still current: q.one@1, a.one@2.");
    // Back at what it said first, but someone may have read it in between.
    await set(moved("a.one", 2, { value: 30 }));
    assert.match(await a.read(["q.one@1"]), /changed in it: a\.one@3 45 days → 30 days/);
    await kb.close();
  });

  test("a report stays open until the text it is about is gone", async () => {
    const both = bot("a", { spaces: ["market:eu", "main"] }), { kb } = await setup(fact("a.one", 30, "days"), fact("a.one", 40, "days", { space: "market:eu" })), a = kb.as(both), open = async () => (await kb.worklist(both)).signals.map((s) => `${s.space} ${s.key}`);
    for (const space of ["market:eu", "main"]) await kb.signal(both, { kind: "wrong", key: "a.one", space, note: "no" });
    await a.write({ key: "a.one@1", value: "45 days", from: "2027-02-01" }, memo);
    assert.match(await a.read(["a.one"], { spaces: ["main"] }), /reported wrong/);
    // The old text comes back when a temporary one ends, and so would the mark.
    await a.write({ key: "a.one@1", value: "20 days", temporary: true, from: "2026-12-01", to: "2026-12-24" }, memo);
    assert.deepEqual(await open(), ["market:eu a.one", "main a.one"]);
    assert.match(await a.todo(), /market:eu\/a\.one wrong: no/);
    await kb.close();
    // Fixed in one space, it is still open in the other.
    const two = await setup(fact("a.one", 30, "days"), fact("a.one", 40, "days", { space: "market:eu" })), b = two.kb.as(both);
    for (const space of ["market:eu", "main"]) await two.kb.signal(both, { kind: "wrong", key: "a.one", space, note: "no" });
    assert.match((await b.write({ key: "a.one@1", value: "31 days" }, memo)).text, /\nReport closed: wrong\./);
    assert.deepEqual((await two.kb.worklist(both)).signals.map((s) => s.space), ["market:eu"]);
    await two.kb.close();
  });

  test("a call with a bad note, or a bad change, publishes nothing at all", async () => {
    const { kb } = await setup(), plain = kb.as(bot("a")), a = kb.as(bot("a", { spaces: ["agent:a", "main"] })), head = await kb.head();
    const change = { key: "returns.window", value: "30 days" }, note = { data: { text: "remember this" } };
    await assert.rejects(plain.write([change, note], memo), code("INVALID", /no private space/));
    await assert.rejects(a.write([change, { data: { nothing: "of use" } }], memo), code("INVALID"));
    await assert.rejects(a.write([change, note, { data: { topic: "tone", value: "warm", more: 1 } }], memo), code("INVALID"));
    // The note is right and the change is not.
    await assert.rejects(a.write([note, { key: "returns.window", data: { valu: 30 } }], memo), code("INVALID"));
    assert.equal(await kb.head(), head);
    assert.deepEqual([(await kb.list(owner)).length, (await a.recall("remember this")).length], [0, 0]);
    assert.equal((await a.write([change, note, { data: { topic: "tone", value: "cold" } }, { data: { topic: "tone", value: "warm" } }], memo)).text, "Published returns.window@1 = 30 days.\nNoted in agent:a.\nNoted in agent:a.");
    assert.equal((await a.recall("tone"))[0]!.data.value, "warm");
    // What a reviewer must see waits, and the note, which no reviewer may read, does not.
    assert.match((await a.write([{ key: "rule.one", data: { statement: "No refunds." } }, note], memo)).text, /^Waiting for review by owner: rule\.one.*\nNoted in agent:a\.$/);
    assert.equal((await kb.pending(omar)).length, 1);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("an amount is kept as it was written", async () => {
    const { kb, value } = await setup(), a = kb.as(bot("a")), says = async (key: string, ...values: string[]) => { let text = ""; for (const [i, value] of values.entries()) text = (await a.write({ key: i ? `${key}@${i}` : key, value }, memo)).text; return text; };
    assert.equal(await says("x.one", "30 days", "2 weeks (14 days)"), "Published x.one@2 = 2 weeks (14 days) (was 30 days).");
    assert.equal(await says("ship.fee", "5.50 EUR", "free"), "Published ship.fee@2 = free (was 5.5 EUR).");
    assert.equal(await says("ship.days", "3 days", "4"), "Published ship.days@2 = 4 days (was 3 days).");
    assert.equal(await says("hotline", "0800 hotline"), "Published hotline@1 = 0800 hotline.");
    await says("account.no", "12345678901234567890 main"); assert.equal(await value("account.no"), "12345678901234567890 main");
    // "4 pm" has no unit to lose.
    assert.equal(await says("ups.cutoff", "4 pm", "5 pm"), "Published ups.cutoff@2 = 5 pm (was 4 pm).");
    // Text in the same call gets the fact with its unit, not its number beside the unit.
    await a.write({ key: "how.long", kind: "qa", title: "How long?", data: { question: "How long?", answer: "It takes {{ship.days}} at most." } }, memo);
    await a.write([{ key: "ship.days@2", value: 60 }, { key: "how.long@1", data: { answer: "It takes 60 days at the very most." } }], memo);
    assert.equal((await kb.get(owner, "how.long"))!.data.answer, "It takes 60 days at the very most.");
    assert.deepEqual((await kb.get(owner, "how.long"))!.citations, ["how.long@2", "ship.days@3"]);
    await kb.close();
  });

  test("a caller without main can write in its own space, embedded facts included", async () => {
    const { kb, set } = await setup(fact("a.one", 30, "days"), fact("a.two", 5, "kg", { space: "market:eu" }), { ...answer("q.one", "How long?", "You have {{a.one}}."), space: "market:eu" } as Op), eu = kb.as(bot("eu", { spaces: ["market:eu"] }));
    assert.match((await eu.write({ key: "market:eu/a.two@1", value: "6 kg" }, memo)).text, /^Published market:eu\/a\.two@2 = 6 kg/);
    // The fact has a mark for it instead of a name, and a name of its own choosing is not taken for that. In words the tie stays.
    await assert.rejects(eu.write({ key: "market:eu/q.one@1", data: { answer: "You have {{a.one}} at most." } }, memo), code("CONFLICT", /answer has \[unavailable market:eu\/q\.one@1 #1\], a fact you cannot see/));
    await eu.write({ key: "market:eu/q.one@1", data: { answer: "You have 30 days at most." } }, memo);
    assert.equal((await eu.get("q.one"))!.data.answer, "You have 30 days at most."); assert.equal((await kb.get(owner, "q.one", { raw: true }))!.data.answer, "You have {{a.one}} at most.");
  // It sees the value move, and not the name of what it has no access to.
  await set(moved("a.one", 1, { value: 45 }));
  assert.equal(await eu.read(["market:eu/q.one@2"]), "[market:eu/q.one@2, verbatim] How long? You have 45 days at most.\nchanged in it: a fact kept elsewhere 30 days → 45 days");
    await kb.close();
  });

  test("an edit merged with someone else's keeps the facts in the text, seen or not", async () => {
    const { kb, set } = await setup(fact("a.main", 30, "days"), fact("a.eu", 5, "kg", { space: "market:eu" }), guide("eu.note", "Within {{a.main}}. Up to {{a.eu}}.", { summary: "Old" }, { space: "market:eu" })), who = bot("eu", { spaces: ["market:eu"] });
    const stored = async () => { const { body, summary } = (await kb.get(owner, "eu.note", { raw: true }))!.data; return [body, summary]; }, note = (rev: number) => `[unavailable market:eu/eu.note@${rev} #1]`;
    const theirs = (base: number, summary: string) => set({ op: "update", key: "eu.note", space: "market:eu", base, set: { data: { summary } } });
    // In words, as they are read.
    const a = kb.as(who); assert.match(await a.read(["market:eu/eu.note"]), /Within 30 days\. Up to 5 kg\./); await theirs(1, "Two");
    assert.match((await a.write({ key: "market:eu/eu.note@1", data: { body: "Within 30 days, always. Up to 5 kg." } }, memo)).text, /^Published market:eu\/eu\.note@3 .*\nKept a change made since you read/);
    assert.deepEqual(await stored(), ["Within {{a.main}}, always. Up to {{a.eu}}.", "Two"]);
    // As they are stored, where the one they cannot see has a mark that names the version it was read in.
    const raw = (await kb.get(who, "eu.note", { raw: true }))!.data.body as string; assert.equal(raw, `Within ${note(3)}, always. Up to {{a.eu}}.`); await theirs(3, "Three");
    await a.write({ key: "market:eu/eu.note@3", data: { body: raw.replace("always", "mostly") } }, memo);
    assert.deepEqual(await stored(), ["Within {{a.main}}, mostly. Up to {{a.eu}}.", "Three"]);
    // Neither is lost without a word, and neither refusal says more than the reader knows. What should go is named.
    await theirs(5, "Four"); const less = (body: string, ...distinct_from: string[]) => a.write({ key: "market:eu/eu.note@5", data: { body }, ...(distinct_from.length ? { distinct_from } : {}) }, memo);
    await assert.rejects(less(`Within ${note(5)}.`), code("CONFLICT", /body has \{\{a\.eu\}\}, now 5 kg, and yours has not/));
    await assert.rejects(less("Up to {{a.eu}}."), (e: unknown) => code("CONFLICT", /body has \[unavailable market:eu\/eu\.note@6 #1\], a fact you cannot see, and yours has not/)(e) && !/a\.main/.test((e as Error).message));
    await less("Up to {{a.eu}}.", note(6)); assert.deepEqual(await stored(), ["Up to {{a.eu}}.", "Four"]);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("what was cut short, listed or shown in part does not count as read", async () => {
    const steps = Array.from({ length: 60 }, (_, i) => `Tighten bolt ${String.fromCharCode(97 + i % 26)}${String.fromCharCode(97 + Math.floor(i / 26))} by hand`), long = Array.from({ length: 60 }, (_, i) => `## Part ${String.fromCharCode(97 + i % 26)}${String.fromCharCode(97 + Math.floor(i / 26))}\nClean bench ${i + 1} before you begin.`).join("\n\n");
    const { kb, set } = await setup({ op: "create", kind: "procedure", key: "press.setup", title: "Press setup", data: { goal: "Set up the press", steps } } as Op, guide("press.manual", long), fact("press.force", 1, "kg", { title: "Force for tin and not for steel" }));
    const over: Record<string, Write> = { "press.setup": { key: "press.setup", data: { steps: ["Do it"] } }, "press.manual": { key: "press.manual", data: { body: "Do it" } }, "press.force": { key: "press.force", value: "2 kg" } };
    type Agent = ReturnType<typeof kb.as>;
    const views: [string, (a: Agent) => Promise<unknown>, string[]][] = [
      ["a list with little room", (a) => a.ask("press setup", { budget: 60 }), ["press.setup"]], ["one part of a list", (a) => a.read(["press.setup"], { budget: 100, part: 2 }), ["press.setup"]], ["the last part of a list", (a) => a.read(["press.setup"], { budget: 100, part: 99 }), ["press.setup"]],
      ["passages", (a) => a.ask("press manual part ca"), ["press.manual"]], ["one part of a text", (a) => a.read(["press.manual"], { budget: 100 }), ["press.manual"]], ["what was found", (a) => a.read(["press.manual"], { find: "part ca", budget: 60 }), ["press.manual"]],
      ["names", (a) => a.read(["press.*"]), Object.keys(over)], ["weaker matches", (a) => a.ask("press", { part: 2 }), Object.keys(over)], ["what changed", (a) => a.changes(0), Object.keys(over)],
    ];
    for (const [view, look, keys] of views) for (const key of keys) { const a = kb.as(bot("a")); await look(a); await assert.rejects(a.write(over[key]!, memo), code("CONFLICT", /says something else|already says/), `${key} after ${view}`); }
    // A long difference is cut as well, and then the version of now is not known either.
    const a = kb.as(bot("a")); await a.read(["press.manual"], { budget: 100_000 }); await set(moved("press.manual", 1, { body: long.replaceAll("Clean bench 1", "Clean table 1") }));
    assert.match(await a.read(["press.manual@1"], { budget: 100 }), /changed since press\.manual@1: body:\n- Clean bench 1 /); await assert.rejects(a.write(over["press.manual"]!, memo), code("CONFLICT"));
    // Read in full, it may be replaced.
    for (const [key, change] of Object.entries(over)) { const b = kb.as(bot("b")); await b.read([key], { budget: 100_000 }); assert.match((await b.write(change, memo)).text, /^Published/); }
    await kb.close();
  });

  test("several additions to one list in one call are all kept", async () => {
    const steps = { op: "create", kind: "procedure", key: "pack.glass", title: "Pack glass", data: { goal: "g", steps: ["one"], escalate_when: ["x"] } } as Op;
    const { kb, set } = await setup(steps), a = kb.as(bot("a")), list = async (key: string, f: string, at?: string) => (await kb.get(owner, key, { at }))!.data[f];
    await a.write([{ key: "pack.glass@1", add: { escalate_when: ["wet"] } }, { key: "pack.glass", add: { escalate_when: ["late"] }, asked_as: ["wrap a vase"] }, { key: "pack.glass@1", title: "Packing glass", asked_as: ["box a bowl"] }], memo);
    assert.deepEqual([await list("pack.glass", "escalate_when"), await list("pack.glass", "phrasings")], [["x", "wet", "late"], ["wrap a vase", "box a bowl"]]);
    assert.equal((await kb.history(owner, "pack.glass")).length, 2, "one change, one revision");
    // On a new entry the list it starts with counts as well.
    await a.write([{ key: "pack.wood", kind: "procedure", data: { goal: "h", steps: ["one"] }, add: { steps: ["two"] } }, { key: "pack.wood", add: { steps: ["three"] } }], memo);
    assert.deepEqual(await list("pack.wood", "steps"), ["one", "two", "three"]);
    // Two that contradict each other are a mistake, not an order.
    await assert.rejects(a.write([{ key: "pack.glass@2", title: "A" }, { key: "pack.glass@2", title: "B" }], memo), code("INVALID", /gives title twice/));
    await assert.rejects(a.write([{ key: "pack.glass@2", end: true }, { key: "pack.glass@2", title: "B" }], memo), code("INVALID", /end takes only from/));
    // An addition builds on the version in force on its day, not on today's.
    await set({ op: "update", key: "pack.glass", base: 2, valid: { from: "2027-01-01" }, set: { data: { escalate_when: ["new"] } } });
    await a.write({ key: "pack.glass@3", add: { escalate_when: ["more"] }, from: "2027-02-01" }, memo);
    assert.deepEqual(await list("pack.glass", "escalate_when", "2027-03-01"), ["new", "more"]);
    await assert.rejects(a.write([{ key: "pack.glass@2", add: { escalate_when: ["a"] } }, { key: "pack.glass@4", add: { escalate_when: ["b"] } }], memo), code("INVALID", /need a call each/));
    await kb.close();
  });

  test("a change made on an old version never undoes who may read an entry, or its tags", async () => {
    const { kb } = await setup(guide("guide.one", "Body.", {}, { audience: "public", tags: ["x"] }), guide("guide.two", "Body.")), a = kb.as(owner), b = kb.as(omar), agent = kb.as(bot("c"));
    await a.read(["guide.one"]);
    await b.write({ key: "guide.one@1", audience: "internal", tags: ["x", "hold"] });
    for (const key of ["guide.one@1", "guide.one"]) await assert.rejects(a.write({ key, audience: "public", data: { summary: "Short" } }), code("CONFLICT", /now guide\.one@2: audience: public → internal; tags: x → hold,x\nYours would make it: summary: Short; audience: internal → public/));
    // Tags are added to those it has now, and only those the caller saw are taken away.
    assert.match((await agent.write({ key: "guide.one@1", tags: ["mine"] }, memo)).text, /^Published guide\.one@3 \(was @2\)\.\nKept a change made since you read guide\.one@1: audience: public → internal; tags/);
    // What it does not touch is kept, and the reply says what that was.
    assert.match((await agent.write({ key: "guide.one@1", data: { summary: "Short" } }, memo)).text, /^Published guide\.one@4 \(was @3\)\.\nKept a change made since you read guide\.one@1: audience: public → internal; tags/);
    assert.deepEqual([(await kb.get(owner, "guide.one"))!.audience, (await kb.get(owner, "guide.one"))!.tags], ["internal", ["hold", "mine"]]);
    // To send the same tags again says nothing new, so it cannot confirm what the caller has not read.
    await assert.rejects(agent.write({ key: "guide.one@1", tags: ["x"] }, memo), code("CONFLICT", /tags: x → hold,mine/));
    // Nobody makes public what they have not read, and it can be sent again on purpose.
    await agent.write({ key: "guide.two@1", data: { body: "Body. The margin is 62 percent." } }, memo);
    await assert.rejects(a.write({ key: "guide.two@1", audience: "public" }), code("CONFLICT", /62 percent/));
    assert.equal((await kb.get(owner, "guide.two"))!.audience, "internal");
    await a.write({ key: "guide.two@2", audience: "public" });
    // Text written for the readers it had does not go to the new ones either.
    await assert.rejects(b.write({ key: "guide.two@1", data: { summary: "Mind the margin" } }), code("CONFLICT", /audience: internal → public/));
    // Going back to what fewer people could read needs a word as well.
    await assert.rejects(a.write({ key: "guide.two@3", restore: 2 }), code("CONFLICT", /guide\.two@2 was for internal readers and guide\.two is for public now/));
    await a.write({ key: "guide.two@3", restore: 2, audience: "internal" });
    await kb.close();
  });

  test("only what was shown whole, as it stands today, counts as read", async () => {
    const long = Array.from({ length: 40 }, (_, i) => `## Part ${i}\n\nThis tells about subject${i} and what to do with it in the workshop.`).join("\n\n");
    const { kb, set, value } = await setup(fact("returns.window", 30, "days"), guide("guide.long", long), fact("fee.late", 45, "EUR", { valid: { from: "2027-02-01" } })), body = { data: { body: "Call us." } };
    await set(moved("returns.window", 1, { value: 45 }, { valid: { from: "2027-01-01" } }));
    for (const look of [(a: ReturnType<typeof kb.as>) => a.ask("returns window", { at: "2027-02-01" }), (a: ReturnType<typeof kb.as>) => a.read(["returns.window"], { at: "2027-02-01" }), (a: ReturnType<typeof kb.as>) => a.read(["returns.window@1"])]) {
      const a = kb.as(bot("a")); await look(a);
      await assert.rejects(a.write({ key: "returns.window", value: "60 days" }, memo), code("CONFLICT", /returns\.window@1 until 2027-01-01 already says: 30 days/));
    }
    for (const look of [(a: ReturnType<typeof kb.as>) => a.ask("subject7"), (a: ReturnType<typeof kb.as>) => a.read(["guide.long"], { find: "subject7" })]) {
      const a = kb.as(bot("a")); assert.match(JSON.stringify(await look(a)), /tokens in all/);
      await assert.rejects(a.write({ key: "guide.long", ...body }, memo), code("CONFLICT"));
    }
    // Adding to an entry, or changing one field of it, does not show the rest.
    const a = kb.as(bot("a")); await a.write({ key: "guide.long", asked_as: ["workshop rules"] }, memo);
    await assert.rejects(a.write({ key: "guide.long", ...body }, memo), code("CONFLICT"));
    await assert.rejects(a.write({ key: "guide.long" }, memo), code("CONFLICT", /Name the revision you read/), "nor can it be confirmed");
    const b = kb.as(bot("b")); await b.read(["returns.window"]); await b.write({ key: "returns.window", value: "31 days" }, memo); assert.equal(await value("returns.window"), 31);
    // What is scheduled is shown before anything takes its place.
    await assert.rejects(b.write({ key: "fee.late", value: "30 EUR" }, memo), code("CONFLICT", /fee\.late@1 from 2027-02-01 already says: 45 EUR/));
    await assert.rejects(b.write({ key: "returns.window@3", value: "60 days", from: "2026-12-15" }, memo).then(() => b.write({ key: "returns.window@1", value: "61 days", from: "2026-12-20" }, memo)), code("CONFLICT"));
    assert.equal(await value("fee.late", "2027-03-01"), 45);
    await kb.close();
  });

  test("a scheduled version is shown before a dated change takes its place, and is edited where it stands", async () => {
    const { kb, set, value } = await setup(fact("a.one", 30, "days"));
    await set(moved("a.one", 1, { value: 40 }, { valid: { from: "2027-03-01" } })); const a = kb.as(bot("a"));
    await assert.rejects(a.write({ key: "a.one@1", value: "35 days", from: "2027-02-01" }, memo), code("CONFLICT", /^a\.one@2 from 2027-03-01 already says: 40 days\nThis would replace that too\. If it should, write to a\.one@1 with replaces: \["a\.one@2"\]\.$/));
    // Up to that day nothing is lost.
    assert.equal((await a.write({ key: "a.one@1", value: "35 days", from: "2027-02-01", to: "2027-03-01" }, memo)).text, "Published a.one@3 = 35 days from 2027-02-01 until 2027-03-01 (was 30 days).");
    assert.equal((await a.write({ key: "a.one@2", value: "41 days" }, memo)).text, "Published a.one@4 = 41 days from 2027-03-01 (was 40 days).");
    assert.deepEqual([await value("a.one"), await value("a.one", "2027-02-10"), await value("a.one", "2027-04-01")], [30, 35, 41]);
    assert.equal((await a.write({ key: "a.one@4", end: true }, memo)).text, "Ended a.one@4 (41 days), from 2027-03-01.");
    assert.equal(await value("a.one"), 30);
    // For whoever did not write it, that is.
    await assert.rejects(kb.as(bot("b")).write({ key: "a.one@1", end: true }, memo), code("CONFLICT", /a\.one@3 from 2027-02-01 until 2027-03-01 already says: 35 days/));
    assert.equal((await a.write({ key: "a.one@3", end: true, from: "2026-12-10" }, memo)).text, "Ended a.one@3 (35 days), a.one@1 (30 days), from 2026-12-10.");
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("text written from an old value of a fact is not published as words", async () => {
    const { kb, set } = await setup(fact("returns.window", 30, "days"), answer("returns.how-long", "How long to return?", "You have {{returns.window}} from delivery.")), a = kb.as(bot("a")), raw = async () => (await kb.get(owner, "returns.how-long", { raw: true }))!.data.answer;
    await a.read(["returns.how-long"]);
    await set(moved("returns.window", 1, { value: 45 }));
    const old = { answer: "You have 30 days from delivery. Keep the box." };
    await assert.rejects(a.write({ key: "returns.how-long@1", data: old }, memo), code("CONFLICT", /^returns\.how-long: answer has \{\{returns\.window\}\}, now 45 days, and yours has not\./));
    await assert.rejects(a.learn({ key: "returns.how-long", data: old, source: "memo" }), code("CONFLICT"));
    await a.write({ key: "returns.how-long@1", data: { answer: "You have 45 days from delivery. Keep the box." } }, memo);
    assert.equal(await raw(), "You have {{returns.window}} from delivery. Keep the box.");
    // It can go when that is what is meant.
    await a.write({ key: "returns.how-long@2", data: { answer: "Ask us." }, distinct_from: ["returns.window"] }, memo);
    assert.equal(await raw(), "Ask us.");
    await kb.close();
  });

  test("a reply says what happened, from when, and whether it lasts", async () => {
    const { kb, value } = await setup(fact("a.one", 30, "days"), fact("b.one", 5, "kg"), answer("q.one", "How long?", "You have {{a.one}}.")), a = kb.as(bot("a")), write = async (...c: Parameters<typeof a.write>[0][]) => (await a.write(c.flat(), memo)).text;
    assert.equal(await write({ key: "a.one@1", value: "45 days", from: "2027-02-01" }), "Published a.one@2 = 45 days from 2027-02-01 (was 30 days).\nFrom 2027-02-01 shown in q.one@1.");
    assert.equal(await write({ key: "b.one@1", value: "9 kg", temporary: true, to: "2027-01-05" }), "Published b.one@2 = 9 kg temporarily until 2027-01-05 (was 5 kg).");
    // The lasting value is another version, also when it says the same.
    assert.equal(await write({ key: "b.one@1", value: "9 kg" }), "Published b.one@3 = 9 kg once b.one@2 ends on 2027-01-05 (was 5 kg).");
    assert.equal(await value("b.one", "2027-02-01"), 9);
    assert.equal(await write({ key: "b.one@2", value: "9 kg" }), "Published b.one@2 temporarily until 2027-01-05 (confirmed).");
    // Several things at once, an end among them.
    assert.equal(await write({ key: "c.one", value: "1 m" }, { key: "b.one@3", end: true }), "Published c.one@1 = 1 m. Ended b.one@3 (9 kg), b.one@2 (9 kg).");
    // Whoever ended it may bring it back. Whoever does not know hears of it first.
    const b = kb.as(bot("b")), again = { key: "b.one@3", value: "7 kg" };
    await assert.rejects(b.write({ ...again, key: "b.one@2" }, memo), code("CONFLICT", /^b\.one@3 has ended\. It said: 9 kg\nTo bring it back, write to b\.one@3\.$/));
    assert.equal(await write(again), "Published b.one@4 = 7 kg (had ended).");
    assert.match(await write({ key: "rule.one", kind: "policy", data: { statement: "No refunds." }, from: "2027-01-01" }), /^Waiting for review by owner: rule\.one from 2027-01-01\. Readers see no change until then\.$/);
    await kb.close();
  });

  test("a call sent again answers as it did the first time, and does nothing", async () => {
    const { kb, set } = await setup(fact("a.one", 30, "days"), fact("a.two", 5, "kg"), fact("a.three", 1, "m"), fact("a.four", 7, "km"), answer("q.one", "How long?", "It takes some days.")), who = bot("a", { spaces: ["agent:a", "main"] }), a = kb.as(who);
    const once = async (id: string, ...changes: Write[]) => {
      const how = { ...memo, idempotency_key: id }, first = await a.write(changes, how), head = await kb.head(), [answered] = first.text.split("\n");
      // From this session and from a new one, which was shown nothing.
      for (const by of [a, kb.as(who)]) { const r = await by.write(changes, how); assert.equal(r.text, answered); assert.deepEqual([r.result!.id, r.result!.citations, r.result!.repeated], [first.result!.id, first.result!.citations, true]); }
      assert.equal(await kb.head(), head);
      return answered;
    };
    assert.equal(await once("new", { key: "n.one", value: "1 h" }), "Published n.one@1 = 1 h.");
    assert.equal(await once("plain", { key: "a.one@1", value: "45 days" }), "Published a.one@2 = 45 days (was 30 days).");
    assert.equal(await once("later", { key: "a.two@1", value: "6 kg", from: "2027-02-01" }), "Published a.two@2 = 6 kg from 2027-02-01 (was 5 kg).");
    assert.equal(await once("brief", { key: "a.three@1", value: "2 m", temporary: true, to: "2027-01-05" }), "Published a.three@2 = 2 m temporarily until 2027-01-05 (was 1 m).");
    assert.equal(await once("under", { key: "a.three@1", value: "3 m" }), "Published a.three@3 = 3 m once a.three@2 ends on 2027-01-05 (was 1 m).");
    assert.equal(await once("same", { key: "a.one@2" }), "Published a.one@2 (confirmed).");
    assert.equal(await once("many", { key: "q.one@1", data: { answer: "Ask." } }, { key: "a.three@3", end: true }), "Published q.one@2 (was @1). Ended a.three@3 (3 m), a.three@2 (2 m).");
    assert.equal(await once("back", { key: "a.three", value: "4 m" }), "Published a.three@4 = 4 m (had ended).");
    assert.equal(await once("swap", { key: "road.length", value: "8 km", replaces: ["a.four@1"] }), "Published road.length@1 = 8 km replacing a.four@1.");
    assert.equal(await once("wait", { key: "rule.one", kind: "policy", data: { statement: "No refunds." }, from: "2027-01-01" }), "Waiting for review by owner: rule.one from 2027-01-01. Readers see no change until then.");
    // What someone did since is added, not mixed in.
    await set(moved("a.one", 2, { value: 60 }));
    for (const by of [a, kb.as(who)]) assert.equal((await by.write({ key: "a.one@1", value: "45 days" }, { ...memo, idempotency_key: "plain" })).text, "Published a.one@2 = 45 days (was 30 days).\nChanged since: a.one@3 = 60 days.");
    assert.equal((await kb.get(owner, "a.one"))!.rev, 3);
    // Only other content is a different change.
    const other = (c: Write, how: object = {}) => assert.rejects(a.write(c, { ...memo, idempotency_key: "plain", ...how }), code("IDEMPOTENCY_CONFLICT", /used for a different change/));
    await other({ key: "a.one@1", value: "46 days" }); await other({ key: "a.one@1", value: "45 days" }, { why: "another" }); await other({ key: "a.one@1", value: "45 days" }, { source: "document:other" }); await other({ data: { text: "x" } });
    // Twice at the same moment is still once.
    const [x, y] = await Promise.all([0, 1].map(() => kb.as(who).write({ key: "a.one@3", value: "61 days" }, { ...memo, idempotency_key: "both" })));
    assert.equal(x!.text.split("\n")[0], y!.text.split("\n")[0]); assert.equal((await kb.history(owner, "a.one")).length, 4);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("a call sent again says what became of a change that waited, or was undone", async () => {
    const { kb } = await setup(fact("a.one", 30, "days")), rule = (key: string) => ({ key, kind: "policy", data: { statement: key } }), again = async (key: string) => (await kb.as(bot("a")).write(rule(key), { ...memo, idempotency_key: key })).text;
    for (const [key, decision, says] of [["rule.one", "reject", "Sent before and rejected then: rule.one. Nothing was done now."], ["guide.rule", "approve", "Published guide.rule@1."]] as const) {
      const { result } = await kb.as(bot("a")).write(rule(key), { ...memo, idempotency_key: key });
      await kb.review(owner, result!.id, decision, "so"); assert.equal(await again(key), says);
    }
    const how = { ...memo, idempotency_key: "k" }, { result } = await kb.as(bot("a")).write({ key: "a.one@1", value: "45 days" }, how);
    await kb.undo(owner, result!.id, "wrong");
    assert.equal((await kb.as(bot("a")).write({ key: "a.one@1", value: "45 days" }, how)).text, "Sent before and undone since: a.one. Nothing was done now.");
    await kb.close();
  });

  test("of several change sets filed at once, a later one builds on what an earlier one published", async () => {
    const { kb, value } = await setup(fact("a.one", 30, "days")), sub = (base: number, data: object, more: object = {}) => ({ reason: "r", ops: [moved("a.one", base, data, more)] });
    const [, , third] = await kb._submitAll(owner, [sub(1, { value: 45 }), sub(2, { value: 60 }, { valid: { from: "2027-02-01" } }), sub(2, { unit: "weeks" })]);
    assert.deepEqual(third!.citations, ["a.one@4"]); assert.deepEqual((await kb.get(owner, "a.one"))!.data, { value: 45, unit: "weeks" });
    assert.equal(await value("a.one", "2027-03-01"), 60);
    // If one is refused, none is filed.
    await assert.rejects(kb._submitAll(owner, [sub(4, { value: 1 }), sub(4, { value: 2 })]), code("STALE_BASE")); assert.equal(await value("a.one"), 45);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("a call sent again tells nothing of an entry that was closed to the caller since", async () => {
    const { kb, set } = await setup(fact("a.one", 30, "days"), fact("a.two", 5, "kg")), how = { ...memo, idempotency_key: "k" }, call: Write[] = [{ key: "a.one@1", value: "45 days" }, { key: "a.two@1", end: true }], send = async () => (await kb.as(bot("a")).write(call, how)).text;
    assert.equal(await send(), "Published a.one@2 = 45 days (was 30 days). Ended a.two@1 (5 kg).");
    await set({ op: "update", key: "a.one", base: 2, set: { audience: "restricted", data: { value: 60 } } } as Op);
    // Neither the values nor that it had ended, which is not so.
    const said = await send(); assert.match(said, /^Published a\.one@2\. Ended a\.two@1 \(5 kg\)\.\nChanged since: nothing in force under a\.one\.$/);
    await kb.close();
  });

  test("a call with changes and notes sent again files none of them twice", async () => {
    const who = bot("a", { spaces: ["agent:a", "user:42", "main"] }), { kb } = await setup(fact("a.one", 30, "days")), how = { ...memo, idempotency_key: "k" };
    const call: Write[] = [{ key: "a.one@1", value: "45 days" }, { key: "b.one", value: "2 kg" }, { data: { text: "ask twice" } }, { data: { topic: "tone", value: "cold" } }, { data: { topic: "tone", value: "warm" } }, { data: { text: "likes tea" }, space: "user:42" }];
    const says = "Published a.one@2 = 45 days (was 30 days), b.one@1 = 2 kg.\nNoted in agent:a.\nNoted in agent:a.\nNoted in user:42.";
    assert.equal((await kb.as(who).write(call, how)).text, says);
    const count = async () => (await kb.list({ ...owner, spaces: ["agent:a", "user:42", "main"] })).length, had = await count();
    assert.equal((await kb.as(who).write(call, how)).text, says); assert.equal(await count(), had);
    // A note that differs makes the call a different one.
    await assert.rejects(kb.as(who).write(call.with(2, { data: { text: "ask once" } }), how), code("IDEMPOTENCY_CONFLICT")); await assert.rejects(kb.as(who).write(call.slice(0, 3), how), code("IDEMPOTENCY_CONFLICT"));
    // Erasing a note takes its hash along. That it was sent is still known, and it is not stored again.
    const salts = (await kb.dump()).tables.akb_changeset!.map((r) => JSON.parse(String(r.options)).salt);
    await kb.forget(owner, "user:42");
    assert.equal((await kb.as(who).write(call, how)).text, says.replace("Noted in user:42.", "Sent before and erased since: your note in user:42.")); assert.equal(await count(), had - 1);
    const kept = (await kb.dump()).tables.akb_changeset!.filter((r) => r.erased === 1); assert.equal(kept.length, 1); assert.doesNotMatch(String(kept[0]!.options), /sent/); assert.ok(!salts.includes(JSON.parse(String(kept[0]!.options)).salt), "nor is the salt it was made with");
    // Notes alone are filed once as well.
    const note: Write[] = [{ data: { text: "one" } }, { data: { text: "two" } }], alone = { idempotency_key: "n" }, first = await kb.as(who).write(note, alone), size = await count();
    assert.deepEqual(await kb.as(who).write(note, alone), first); assert.equal(await count(), size);
    // One on its own as well, however often its space is erased.
    const tea: Write = { data: { text: "likes tea" }, space: "user:42" }, once = { idempotency_key: "tea" }; await kb.as(who).write(tea, once);
    for (let i = 0; i < 2; i++) { await kb.forget(owner, "user:42"); assert.equal((await kb.as(who).write(tea, once)).text, "Sent before and erased since: your note in user:42."); assert.equal(await count(), size); }
    assert.doesNotMatch(JSON.stringify((await kb.dump()).tables.akb_changeset), /"tea"/);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("a change that starts in the past keeps what was done since", async () => {
    let t = Date.parse("2026-12-01T10:00:00Z");
    const kb = await Akb.open(await open(), { clock: () => new Date(t += 1000) }), to = (d: string) => { t = Date.parse(d + "T10:00:00Z"); };
    await kb.submit(owner, { ops: [guide("guide.one", "Old body.", { summary: "Old" }, { audience: "public", tags: ["x"] })], reason: "r" }); to("2026-12-10");
    await kb.submit(owner, { ops: [moved("guide.one", 1, { body: "The margin is 62 percent." }, { set: { audience: "internal", tags: ["x", "hold"], data: { body: "The margin is 62 percent." } } })], reason: "r" }); to("2026-12-20");
    const says = async (at?: string) => { const e = (await kb.get(owner, "guide.one", { at }))!; return [e.data.body, e.data.summary, e.audience, e.tags.join()]; }, now = (summary: string) => ["The margin is 62 percent.", summary, "internal", "hold,x"];
    const a = kb.as(omar); await a.read(["guide.one"]);
    assert.equal((await a.write({ key: "guide.one@2", data: { summary: "By write" }, from: "2026-12-05" })).text, "Published guide.one@3 from 2026-12-05 (was @2).");
    assert.deepEqual(await says(), now("By write")); assert.deepEqual(await says("2026-12-06"), now("By write"), "the period is as asked"); assert.equal((await says("2026-12-03"))[0], "Old body.");
    await a.submit({ ops: [moved("guide.one", 3, { summary: "By submit" }, { valid: { from: "2026-12-03" } })], reason: "r" }); assert.deepEqual(await says(), now("By submit"));
    // A day that has begun is in the past as well.
    await a.submit({ ops: [moved("guide.one", 4, { summary: "Today" }, { valid: { from: "2026-12-20" } })], reason: "r" }); assert.deepEqual(await says(), now("Today"));
    // A package states all of it, so nothing comes from an older version either.
    await importBundle(kb, owner, { akb: "1.0", package: { name: "shop", version: "1.0.0" }, entries: [{ key: "guide.one", kind: "article", title: "guide one", data: { body: "Packed." }, valid: { from: "2026-12-02" } }] }, { conflicts: "theirs" });
    assert.deepEqual((await says()).slice(0, 3), ["Packed.", undefined, "internal"]);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });
  test("a change takes the place only of versions its author was shown", async () => {
    const says = (key: string) => new RegExp("\\nThis would replace that too\\. If it should, write to " + key.replace(".", "\\.") + "\\.$");
    const { kb, set, value } = await setup(fact("a.one", 10), guide("guide.one", "Body."), fact("b.one", 1), fact("c.one", 5)), who = bot("a");
    await set(moved("a.one", 1, { value: 16 }, { valid: { from: "2027-03-01" } }), moved("b.one", 1, { value: 2 }, { valid: { from: "2027-03-01" } })); await set(moved("a.one", 2, { value: 12 }));
    const a = kb.as(who);
    for (const c of [{ value: 26, from: "2027-01-01" }, { end: true }]) await assert.rejects(kb.as(who).write({ key: "a.one@3", ...c }, memo), code("CONFLICT", /^a\.one@2 from 2027-03-01 already says: 16\nThis would replace that too\. If it should, write to a\.one@3 with replaces: \["a\.one@2"\]\.$/));
    assert.equal(await value("a.one", "2027-04-01"), 16);
    // Once told, the same call goes through. So does naming it, for a caller that keeps no session.
    const c = { key: "a.one@3", value: 26, from: "2027-01-01" }; await assert.rejects(a.write(c, memo)); await a.write(c, memo); assert.equal(await value("a.one", "2027-04-01"), 26);
    await kb.as(who).write({ key: "b.one@1", value: 3, from: "2027-01-01", replaces: ["b.one@2"] }, memo); assert.equal(await value("b.one", "2027-04-01"), 3);
    // A temporary text nobody showed is not made public, nor the lasting one under it changed.
    await set(moved("guide.one", 1, { summary: "The margin is 62 percent" }, { override: true, valid: { to: "2027-03-01" } }), moved("c.one", 1, { value: 6 }, { override: true, valid: { to: "2027-01-10" } }));
    const ed = kb.as(omar); await ed.write({ key: "guide.one@1", data: { body: "New." }, temporary: false });
    await assert.rejects(ed.write({ key: "guide.one@3", audience: "public", temporary: true, data: { body: "Holiday." } }), code("CONFLICT", /62 percent/)); assert.equal((await kb.get(owner, "guide.one"))!.audience, "internal");
    await assert.rejects(a.write({ key: "c.one@2", value: 7, from: "2027-01-05" }, memo), code("CONFLICT", says("c.one@1"))); await a.write({ key: "c.one@1", value: 7, from: "2027-01-05" }, memo);
    // Taking over from an entry ends all of it.
    await set(fact("d.one", 1)); await set(moved("d.one", 1, { value: 2 }, { valid: { from: "2027-03-01" } })); const over = { key: "size.box", value: 9, replaces: ["d.one@1"] };
    await assert.rejects(a.write(over, memo), code("CONFLICT", /^d\.one@2 from 2027-03-01 says: 2\nThis would/)); assert.match((await a.write(over, memo)).text, /replacing d\.one@2\./);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("ask and read say when a scheduled change begins and what it changes, and nothing where there is none", async () => {
    const long = `Long. ${Array.from({ length: 80 }, (_, i) => `Sentence ${i} says more.`).join(" ")}`, from = (day: string, more: object = {}) => ({ valid: { from: day }, ...more });
    const { kb, set, value } = await setup(fact("a.one", 30, "days"), fact("b.one", 5), guide("g.one", "Short."), guide("g.two", "Short."), fact("c.one", 7), fact("e.one", 1, "eur", { valid: { from: "2027-02-01" } }));
    await set(moved("a.one", 1, { value: 40 }, from("2027-03-01")), moved("g.one", 1, { body: long }, from("2027-03-01")), moved("c.one", 1, { value: 8 }, from("2027-03-01", { set: { audience: "restricted", data: { value: 8 } } })));
    await set(moved("g.two", 1, { summary: "Closed" }, { override: true, valid: { from: "2027-01-05", to: "2027-01-10" } }));
    const read = (...k: string[]) => kb.as(bot("r")).read(k), says = "\nFrom 2027-03-01 a.one@2: 30 days → 40 days";
    assert.ok((await read("a.one")).endsWith(`30 days${says}`), await read("a.one"));
    assert.ok((await kb.as(bot("r")).ask("a one")).text.includes(says)); assert.equal(await read("a.one@1"), `a.one@1 still stands, but: until 2027-03-01${says}`);
    assert.match(await read("g.two"), /\nFrom 2027-01-05 until 2027-01-10 g\.two@2: summary: Closed$/, "that it reads as today after that needs no word");
    assert.doesNotMatch(await read("b.one"), /From/); assert.doesNotMatch(await read("a.one"), /g\.one/); assert.equal(await read("b.one@1"), "Still current: b.one@1.");
    // Nor is anything said of what the caller may not read. Another day and an old version are asked for as they are.
    assert.doesNotMatch(await read("c.one"), /From|8/); assert.doesNotMatch(await kb.as(bot("r")).read(["a.one"], { at: "2027-01-01" }), /From/);
    assert.equal(await read("e.one"), "e.one: nothing applies today.\nFrom 2027-02-01 e.one@1: 1 eur");
    // What was shown may be replaced, and what was clipped may not: it is told without its number, and where to read it.
    const a = kb.as(bot("a")), clipped = await a.read(["a.one", "g.one"]); assert.match(clipped, /\nFrom 2027-03-01: .*… ?\(read g\.one at 2027-03-01\)$/); assert.doesNotMatch(clipped, /g\.one@2/);
    await a.write({ key: "a.one", value: "35 days", from: "2027-01-01" }, memo); assert.equal(await value("a.one", "2027-04-01"), 35);
    await assert.rejects(a.write({ key: "g.one", data: { body: "Mine." }, from: "2027-01-01" }, memo), code("CONFLICT", /g\.one/));
    await a.read(["g.one"], { at: "2027-03-01" }); await a.write({ key: "g.one", data: { body: "Mine." }, from: "2027-01-01" }, memo);
    await kb.close();
  });

  test("a scheduled entry read at its day and then ended by another is not written to unseen", async () => {
    const { kb, set } = await setup(fact("a.one", 5, undefined, { valid: { from: "2027-02-01" } })), a = kb.as(bot("a"));
    await a.read(["a.one"], { at: "2027-02-02" }); await set({ op: "retire", key: "a.one", base: 1 } as Op);
    await assert.rejects(a.write({ key: "a.one@1", value: 6 }, memo), code("CONFLICT", /a\.one@1 has ended\. It said: 5\n/)); await a.write({ key: "a.one@1", value: 6 }, memo);
    await kb.close();
  });

  test("a refusal names every problem of the call, and one corrected try succeeds", async () => {
    const { kb, set, value } = await setup(fact("a.one", 1), fact("in.one", 7), fact("out.one", 7), guide("uses.one", "It is {{out.one}}.")), a = kb.as(bot("a")), told = async (p: Promise<unknown>) => { const e: unknown = await p.then(() => assert.fail("accepted"), (x: unknown) => x); assert.ok(e instanceof AkbError); return { codes: (e.all ?? [e]).map((x) => x.code), text: e.message, detail: e.detail }; };
    await set(moved("a.one", 1, { value: 2 })); const head = await kb.head();
    const bad: Write[] = [{ key: "a.one@1", value: 3 }, { key: "x.gone", kind: "article", data: { body: "See {{no.such}}." } }, { key: "x.leak", kind: "article", audience: "public", data: { body: "It is {{in.one}}." } }, { key: "out.one@1", end: true }, { key: "x.release-2.0", value: 1 }];
    const all = await told(a.write(bad, memo)); assert.deepEqual([...all.codes].sort(), ["AUDIENCE_LEAK", "BROKEN_REFERENCE", "BROKEN_REFERENCE", "CONFLICT", "VERSIONED_NAME", "VERSIONED_NAME"], all.text);
    for (const re of [/a\.one@2/, /x\.gone uses \{\{no\.such\}\}/, /x\.leak is readable by public/, /uses\.one uses \{\{out\.one\}\}/]) assert.match(all.text, re);
    assert.equal(await kb.head(), head); assert.equal(await value("a.one"), 2);
    assert.match((await a.write([{ key: "a.one@2", value: 3 }, { key: "x.gone", kind: "article", data: { body: "See {{a.one}}." } }, { key: "x.leak", kind: "article", data: { body: "It is {{in.one}}." } }, { key: "x.release", value: 1 }], memo)).text, /^Published a\.one@3/);
    // The library says the same of what is submitted and learned, with each problem on its own in the detail.
    const sent = await told(kb.submit(owner, { reason: "r", ops: [guide("y.one", "{{no.such}}"), guide("y.two", "{{no.other}}"), moved("a.one", 1, { value: 9 })] }));
    assert.deepEqual(sent.codes, ["STALE_BASE", "BROKEN_REFERENCE", "BROKEN_REFERENCE"], sent.text); assert.equal((sent.detail as { problems: unknown[] }).problems.length, 3);
    // One problem reads as it always did.
    const one = await told(kb.submit(owner, { reason: "r", ops: [guide("y.one", "{{no.such}}")] })); assert.deepEqual([one.codes, (one.detail as { problems?: unknown }).problems], [["BROKEN_REFERENCE"], undefined]);
    // Many are cut short.
    const many = await told(kb.submit(owner, { reason: "r", ops: Array.from({ length: 30 }, (_, i) => guide(`z.k${"abcdefghijklmnopqrstuvwxyzABCD"[i]!.toLowerCase()}${i < 26 ? "" : "x"}`, "{{no.such}}")) })); assert.equal(many.codes.length, 21); assert.match(many.text, /more problems like these$/);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("what a caller wrote, or loses nothing by, is not refused", async () => {
    const later = { valid: { from: "2027-03-01" } }, { kb, set, value } = await setup(fact("a.one", 1), fact("b.one", 1), fact("c.one", 1), fact("d.one", 1)), a = kb.as(bot("a"));
    // Its own text, right after learn, now and later.
    await a.learn({ key: "n.one", value: 5, source: "memo" }); await a.write({ key: "n.one", value: 6 }, memo); await a.learn({ key: "a.one", value: 2, source: "memo" }); await a.write({ key: "a.one", value: 3 }, memo); assert.equal(await value("a.one"), 3);
    await a.learn({ key: "b.one", value: 2, source: "memo", ...later }); await a.write({ key: "b.one@1", value: 4, from: "2027-01-01" }, memo); assert.equal(await value("b.one", "2027-04-01"), 4);
    // Learned over something that is not in the reply: nobody was shown that.
    await set({ op: "update", key: "c.one", base: 1, valid: later.valid, set: { data: { value: 8 } } } as Op); await a.learn({ key: "c.one", value: 2, source: "memo" });
    await assert.rejects(a.write({ key: "c.one", value: 3, from: "2027-01-01" }, memo), code("CONFLICT", /already says: 8/));
    // A scheduled version that says the same, and a tag set meanwhile, lose nothing.
    await set(moved("d.one", 1, { value: 8 }, later)); await kb.as(bot("b")).write({ key: "d.one@1", value: 8, from: "2027-01-01" }, memo); assert.equal(await value("d.one", "2027-04-01"), 8);
    await set({ op: "update", key: "n.one", base: 2, set: { tags: ["checked"] } } as Op); assert.equal((await kb.as(bot("b")).write({ key: "n.one@2" }, memo)).text, "Published n.one@3 (confirmed).\nKept a change made since you read n.one@2: tags: → checked");
    // Any other change still stops it.
    await set(moved("n.one", 3, { value: 7 })); await assert.rejects(kb.as(bot("b")).write({ key: "n.one@3" }, memo), code("CONFLICT", /6 → 7/));
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });

  test("learn says who can read the entry", async () => {
    const { kb } = await setup(fact("a.open", 1, undefined, { audience: "public" })), a = kb.as(bot("a")), learn = async (key: string, more: object = {}) => (await a.learn({ key, value: 2, source: "memo", ...more })).audience;
    assert.deepEqual([await learn("n.one"), await learn("n.two", { audience: "public" })], ["internal", "public"]);
    assert.equal((await kb.as(omar).learn({ key: "a.open", value: 2, source: "memo" })).audience, "public");
    await kb.close();
  });

  test("a refusal tells everything at once, so the second call succeeds", async () => {
    const { kb, set, value } = await setup(fact("a.one", 10), fact("b.one", 1), answer("q.one", "How long?", "You have {{a.one}} days.")), a = kb.as(bot("a"));
    await set(moved("a.one", 1, { value: 16 }, { valid: { from: "2027-03-01" } }), moved("b.one", 1, { value: 2 }));
    await assert.rejects(a.write({ key: "a.one", value: 26, from: "2027-01-01" }, memo), code("CONFLICT", /write it to a\.one@1 with replaces: \["a\.one@2"\]\. If you cannot tell, report a conflict\.\nIt would also replace this:\na\.one@2 from 2027-03-01 already says: 16$/));
    await a.write({ key: "a.one@1", value: 26, from: "2027-01-01" }, memo); assert.equal(await value("a.one", "2027-04-01"), 26);
    // To confirm an old version is refused with what it says now.
    await assert.rejects(a.write({ key: "b.one@1" }, memo), code("CONFLICT", /It is now b\.one@2: 1 → 2\n/)); assert.equal((await a.write({ key: "b.one@2" }, memo)).text, "Published b.one@2 (confirmed).");
    // Ended: the revision to bring back is named, and that works, as does the key alone. Whoever read the newest before it ended is told first.
    const x = kb.as(bot("x")); await set({ op: "retire", key: "b.one", base: 2 } as Op, fact("c.one", 5)); await x.read(["c.one"]); await set({ op: "retire", key: "c.one", base: 1 } as Op);
    for (const [read, back] of [["b.one@1", "b.one@2"], ["c.one@1", "c.one"]] as const) { await assert.rejects(x.write({ key: read, value: 7 }, memo), code("CONFLICT", /has ended\. It said: \d\nTo bring it back, write to [bc]\.one@\d\.$/)); await x.write({ key: back, value: 7 }, memo); }
    assert.deepEqual([await value("b.one"), await value("c.one")], [7, 7]);
    await kb.close();
  });
  test("without a session, doing what a refusal says succeeds at the next try", async () => {
    const later = { valid: { from: "2027-03-01" } }, holiday = { override: true, valid: { to: "2027-01-10" } }, ended = { op: "retire", key: "a.one", base: 1 } as Op;
    const two = [moved("a.one", 1, { value: 16 }, later)], three = [...two, moved("a.one", 1, { value: 12 }, holiday)], who = bot("a"), over = { key: "size.box", value: 9 };
    for (const [ops, change, says] of [
      [[ended], { key: "a.one", value: 5, audience: "public" }, /has ended/], [[moved("a.one", 1, { value: 2 }), { ...ended, base: 2 }], { key: "a.one@1", value: 5 }, /has ended/],
      [two, { ...over, replaces: ["a.one@1"] }, /replaces: \["a\.one@1","a\.one@2"\]/], [two, { ...over, replaces: ["a.one@2"] }, /says: 10\n/], [three, { ...over, replaces: ["a.one@1"] }, /says: 12\n/], [[moved("a.one", 1, { value: 2 })], { ...over, replaces: ["a.one@1"] }, /says: 2\n/],
      [two, { key: "a.one", value: 5, from: "2027-01-01" }, /already says/], [three, { key: "a.one@3", value: 5, from: "2027-01-01" }, /already says/], [three, { key: "a.one@3", end: true }, /already says/], [two, { key: "a.one@2", end: true, from: "2027-01-01" }, /already says/],
      [[moved("a.one", 1, { value: 2 })], { key: "a.one@1", value: 5 }, /changed after/], [[moved("a.one", 1, { value: 2 })], { key: "a.one@1" }, /changed after/], [three, { key: "a.one", end: true }, /Name the revision/],
    ] as [Op[], Write, RegExp][]) {
      const { kb, set } = await setup(fact("a.one", 10)); for (const op of ops) await set(op);
      const told = await kb.as(who).write(change, memo).then((r) => assert.fail(r.text), (e: Error) => e.message), to = /(?:write (?:it )?to|you read:) (a\.one@\d)/.exec(told)?.[1], also = /replaces: (\[[^\]]*\])/.exec(told)?.[1];
      assert.match(told, says); assert.match((await kb.as(who).write({ ...change, ...(to ? { key: to } : {}), ...(also ? { replaces: JSON.parse(also) } : {}) }, memo)).text, /^(Published|Ended|Waiting)/, told);
      await kb.close();
    }
  });
  test("a refusal gives the number of a version only with all that the version says", async () => {
    const later = { valid: { from: "2027-03-01" } }, holiday = { override: true, valid: { to: "2027-01-10" } }, who = bot("a"), stop = (base: number) => ({ op: "retire", key: "a.one", base }) as Op, other = { kind: "qa", title: "How many boxes?", data: { question: "How many boxes?", answer: "Five boxes" } };
    for (const long of [false, true]) {
      const text = (n: number) => `Text number ${n} ${long ? `${"goes on for a while and ".repeat(20)}ends in ${n}` : ""}`.trim(), one = (n: number, base: number, more: object = {}) => moved("a.one", base, { body: text(n) }, more), body = { data: { body: "Mine." } };
      const plain: Op[] = [], edited = [one(2, 1)], two = [one(2, 1, later)], three = [one(2, 1), one(3, 2, later), one(4, 2, holiday)], ended = [stop(1)], gone = [one(2, 1), stop(2)], over = { key: "size.box", ...other };
      const cases: [Op[], Write][] = [
        [three, { key: "a.one@1", ...other }], [plain, { key: "a.one", ...other }], [ended, { key: "a.one", ...other }], [gone, { key: "a.one@1", ...other }],
        ...[plain, edited, two, three].flatMap((ops): [Op[], Write][] => [[ops, { key: "a.one@99", ...body }], [ops, { key: "a.one@99" }], [ops, { key: "a.one@99", end: true }], [ops, { key: "a.one@99", ...body, from: "2027-02-01" }], [ops, { key: "a.one" }], [ops, { key: "a.one", end: true }], [ops, { key: "a.one", ...body }], [ops, { key: "a.one", ...body, from: "2027-02-01" }]]),
        ...[edited, three].flatMap((ops): [Op[], Write][] => [[ops, { key: "a.one@1", ...body }], [ops, { key: "a.one@1" }], [ops, { key: "a.one@1", end: true }], [ops, { ...over, replaces: ["a.one@1"] }]]),
        [three, { key: "a.one@4", ...body, from: "2027-01-05" }], [three, { key: "a.one@4", end: true }], [three, { key: "a.one@1", tags: ["x"], from: "2027-02-01" }], [two, { key: "a.one@2", end: true, from: "2027-01-01" }], [two, { ...over, replaces: ["a.one@2"] }],
        [gone, { key: "a.one@1", ...body }], [gone, { key: "a.one@99", ...body }], [ended, { key: "a.one", ...body, audience: "public" }],
        [[one(2, 1, { set: { audience: "restricted", data: { body: "Hidden text." } } })], { key: "a.one@1", ...body }],
        [[{ ...guide("b.one", text(5)), op: "supersede", replaces: [{ key: "a.one", base: 1 }] } as Op], { key: "a.one@1", ...body }], [plain, { key: "a-one", kind: "article", ...body }],
      ];
      // The rule does not depend on the database, so one of them runs every case.
      for (const [ops, change] of name === "sqlite" ? cases : cases.filter((_, i) => i % 9 === 0)) {
        const { kb, set } = await setup(guide("a.one", text(1))); for (const op of ops) await set(op);
        const told = await kb.as(who).write(change, memo).then(() => "", (e: Error) => e.message), label = JSON.stringify([long, ops.length, change, told]), given = new Set([change.key, ...change.replaces ?? []]);
        assert.ok(told, label); assert.doesNotMatch(told, /Hidden/); if (long && /[Rr]ead [a-z]/.test(told)) assert.ok(told.length < 700, label);
        for (const [cited, key, rev] of told.matchAll(/([a-z]+[.-][a-z]+)@(\d+)/g)) if (!given.has(cited)) assert.ok(told.includes(text(key === "b.one" ? 5 : Number(rev))), `${cited} without its text: ${label}`);
        // In one session the same call may pass the second time, but only over versions whose text was told. To be told where to read is not to have read.
        const twin = await setup(guide("a.one", text(1))); for (const op of ops) await twin.set(op);
        const one_ = twin.kb.as(who), newest = (await twin.kb.history(owner, "a.one"))[0]!.rev; await assert.rejects(one_.write(change, memo));
        const reply = await one_.write(change, memo).then((r) => r.text, () => "");
        if (reply) assert.doesNotMatch(told, /[Rr]ead [ab]\.one/, label);
        for (const rev of [...[...reply.matchAll(/@(\d+)/g)].map((m) => Number(m[1])).filter((n) => n <= newest), ...(reply.includes("(had ended)") ? [newest] : [])]) if (!reply.startsWith("Published size.box@1") || rev > 1) assert.ok(given.has(`a.one@${rev}`) || told.includes(text(rev)), `${reply} after ${label}`);
        await twin.kb.close();
        // What is hidden from the caller looks missing, and there is nothing to follow.
        if (/^no entry a\.one/.test(told)) { await kb.close(); continue; }
        // Then it is followed by a caller without a session, who reads what it is told to read.
        const found: string[] = [];
        if (/[Rr]ead [ab]\.one/.test(told)) for (const [, key, at] of told.slice(told.search(/[Rr]ead [ab]\.one/)).split(", ")[0]!.matchAll(/([ab]\.one)(?: at (\S+))?/g)) found.push(/^\[([ab]\.one@\d+)/.exec(await kb.as(who).read([key!], { at }))![1]!);
        else for (const [cited] of told.matchAll(/[ab]\.one@\d+/g)) if (!given.has(cited)) found.push(cited);
        const to = /(?:write (?:it )?to|Change that instead:?|then change that) ?([ab]\.one@\d+)?/.exec(told), also = /replaces: (\[[^\]]*\])/.exec(told)?.[1], all = also ? JSON.parse(also) as string[] : [...change.replaces ?? [], ...found];
        const next: Write = /create a new key/.test(told) ? { ...change, key: "size.box", replaces: all } : change.key === "size.box" || /send this again/.test(told) ? { ...change, replaces: all } : { ...change, key: to?.[1] ?? found[0]!, ...(also || found.length > 1 ? { replaces: also ? all : found.slice(1) } : {}) };
        assert.match(await kb.as(who).write(next, memo).then((r) => r.text, (e: Error) => `refused: ${e.message}`), /^(Published|Ended|Waiting)/, `${JSON.stringify(next)} after ${label}`);
        await kb.close();
      }
    }
  });
  test("in one session, what has ended comes back only once its text was shown or named", async () => {
    const long = (n: number) => `Margin ${n} ${"goes on and ".repeat(40)}ends.`, a = bot("a"), stop = (base: number) => ({ op: "retire", key: "g.one", base }) as Op, body = { data: { body: "Mine." } };
    for (const [first, change] of [["", { key: "g.one", ...body, audience: "public" }], ["", { key: "g.one@1", tags: ["x"] }], ["g.one", { key: "g.one", tags: ["x"] }], ["g.one@1", { key: "g.one@1", tags: ["x"] }]] as [string, Write][]) {
      const { kb, set } = await setup(guide("g.one", long(1))), me = kb.as(a); if (first === "g.one") await me.read([first]);
      await set(moved("g.one", 1, { body: long(2) })); await set(stop(2)); if (first === "g.one@1") await me.read([first]);
      let told = ""; for (const _ of [1, 2, 3]) await assert.rejects(me.write(change, memo), (e: Error) => { told = e.message; return /^g\.one has ended\. To bring it back:\nRead g\.one at \S+, then write to the revision it gives\.$/.test(told); }, JSON.stringify(change));
      const at = /at (\S+),/.exec(told)![1]!; assert.match(await me.read(["g.one"], { at }), /Margin 2/); assert.match((await me.write(change, memo)).text, /^(Published|Waiting)/);
      await kb.close();
    }
    // Whoever read it before it ended knows the text, and is told once that it ended.
    const { kb, set } = await setup(guide("g.one", long(1))), me = kb.as(a); await me.read(["g.one"]); await set(stop(1));
    await assert.rejects(me.write({ key: "g.one@1", ...body }, memo), code("CONFLICT", /has ended/)); assert.match((await me.write({ key: "g.one@1", ...body }, memo)).text, /^Published g\.one@2/);
    await kb.close();
  });
  test("what has ended comes back with its newest text, and where two could be meant the caller is asked which", async () => {
    const SECOND = moved("g.one", 1, { body: "Second." }, { valid: { from: "2027-02-01" } }), TEMP = moved("g.one", 1, { body: "Second." }, { override: true, valid: { from: "2026-11-01", to: "2027-02-01" } }), end = { op: "retire", key: "g.one", base: 2 } as Op, tag = { tags: ["x"] };
    for (const [second, when] of [[SECOND, "from 2027-02-01"], [TEMP, "temporarily from 2026-11-01 until 2027-02-01"]] as const) {
      const made = async () => { const s = await setup(guide("g.one", "First.", { summary: "S" })); await s.set(second); await s.set(end); return { ...s, says: async () => (await s.kb.get(owner, "g.one"))?.data.body }; };
      const both = `g.one has ended, and either of two texts could come back.\ng.one@2 ${when} said: body: Second.; summary: S\ng.one@1 until 2026-12-01 said: body: First.; summary: S\nWrite to g.one@2, or to g.one@1 with replaces: ["g.one@2"].`, asks = (e: Error) => { assert.equal(e.message, both); return true; };
      // What names no version is asked, by `write` and by `learn`, and so is what names the older one without knowing of the newer.
      const one = await made(); for (const key of ["g.one", "g.one@1"]) await assert.rejects(one.kb.as(omar).write({ key, ...tag }), asks);
      await assert.rejects(one.kb.as(omar).learn({ key: "g.one", data: { summary: "T" }, source: "memo" }), asks); assert.equal(await one.says(), undefined);
      // The version that is named comes back, and no other.
      await one.kb.as(omar).write({ key: "g.one@2", ...tag }); assert.equal(await one.says(), "Second."); await one.kb.close();
      const two = await made(); await two.kb.as(omar).write({ key: "g.one@1", replaces: ["g.one@2"], ...tag }); assert.equal(await two.says(), "First."); await two.kb.close();
      const told = await made(), a = told.kb.as(omar); await assert.rejects(a.write({ key: "g.one", ...tag }), asks); await a.write({ key: "g.one@1", ...tag }); assert.equal(await told.says(), "First."); await told.kb.close();
      // Nothing is asked where the change says all that they differ in.
      const whole = await made(); await whole.kb.as(omar).write({ key: "g.one", data: { body: "Mine." } }); assert.equal(await whole.says(), "Mine."); await whole.kb.close();
      for (const [base, body] of [[1, "First."], [2, "Second."]] as const) {
        const { kb, set, says } = await made(), op = { op: "update", key: "g.one", base, set: tag } as const; assert.equal((await kb._grounds(owner, [op]))[0]!.before?.data.body, body);
        const { id } = await set(op); assert.equal(await says(), body); await kb.undo(owner, id, "no"); assert.equal(await says(), undefined);
        await assert.rejects(kb.as(omar).write({ key: "g.one", ...tag }), asks); await kb.close();
      }
    }
  });
  test("what was taken back does not come back with an entry that has ended", async () => {
    const { kb, set } = await setup(guide("g.one", "First.")), { id } = await set(moved("g.one", 1, { body: "Second." })); await kb.undo(owner, id, "no"); await set({ op: "retire", key: "g.one", base: 1 } as Op);
    const a = kb.as(omar); await assert.rejects(a.write({ key: "g.one@2", tags: ["x"] }), code("CONFLICT", /^g\.one@1 has ended\. It said: body: First\.\nTo bring it back, write to g\.one@1\.$/));
    await a.write({ key: "g.one@1", tags: ["x"] }); assert.equal((await kb.get(owner, "g.one"))!.data.body, "First.");
    // Whoever may not read the newest text learns nothing of the entry, and cannot bring back an older one.
    await set(guide("g.three", "First."), moved("g.three", 1, {}, { valid: { from: "2027-02-01" }, set: { audience: "restricted" } })); await set({ op: "retire", key: "g.three", base: 2 } as Op);
    await assert.rejects(kb.submit(bot("b"), { reason: "x", evidence: [{ type: "document", ref: "memo" }], ops: [{ op: "update", key: "g.three", base: 1, set: { tags: ["x"] } }] }), code("NOT_FOUND"));
    const made = await set(guide("g.two", "Gone.")); await kb.undo(owner, made.id, "no");
    await assert.rejects(a.write({ key: "g.two@7", data: { body: "New." } }), code("CONFLICT", /^g\.two@1 was taken back, and nothing of what it said is left\. To use the name again, write all of it to g\.two@1\.$/));
    await a.write({ key: "g.two@1", data: { body: "New." } }); assert.equal((await kb.get(owner, "g.two"))!.data.body, "New.");
    await kb.close();
  });
  test("learn says when it replaced other text, never that it was not read, and what a scheduled version said", async () => {
    const long = "Goes on and ".repeat(40), { kb, set } = await setup(fact("a.one", 1), guide("g.one", "First."), guide("g.two", "First.")), learn = async (a: ReturnType<typeof kb.as>, l: object) => (await a.learn({ source: "memo", ...l } as Parameters<typeof a.learn>[0])).note, a = kb.as(omar), later = { valid: { from: "2027-01-01" }, data: { body: "Mine." } };
    await set(moved("g.one", 1, { body: "Second." }, { valid: { from: "2027-02-01" } }), moved("g.two", 1, { body: long }, { valid: { from: "2027-02-01" } }));
    assert.equal(await learn(a, { key: "a.one", value: 2 }), "replaced other text: see previous");
    // Its own text it knows, and what is new, the same or only added to replaces nothing.
    for (const l of [{ key: "a.one", value: 3 }, { key: "a.one", value: 3 }, { key: "n.one", value: 1 }]) assert.equal(await learn(a, l), undefined);
    assert.equal(await learn(kb.as(omar), { key: "a.one", phrasings: ["how many"] }), undefined);
    const b = kb.as(omar); await b.read(["a.one"]); assert.equal(await learn(b, { key: "a.one", value: 4 }), undefined);
    assert.equal(await learn(kb.as(omar), { key: "g.one", ...later }), "replaced other text: see previous; g.one@2 from 2027-02-01, which said: body: Second.");
    // One too long to show is told by where to read it, without its number.
    const told = /^replaced other text: see previous; g\.two from 2027-02-01, which read shows with known: (\d+) and at: (\S+)$/.exec((await learn(kb.as(omar), { key: "g.two", ...later }))!); assert.ok(told);
    assert.match(await kb.as(omar).read(["g.two"], { known: Number(told[1]), at: told[2] }), /Goes on and Goes on/);
    // Each call of the full tools is a session of its own, which cannot know what another one read.
    const tools = akbTools(kb, bot("bot"), { tools: "full" }), use = async (tool: string, args: object) => { const r = await tools.find((t) => t.name === tool)!.execute(args); assert.ok(r.ok); return r.result as { note?: string; previous?: { data: object } }; };
    await use("akb_get", { key: "a.one" });
    const { note, previous } = await use("akb_learn", { key: "a.one", value: 5, source: [{ type: "document", ref: "memo" }], reason: "memo" });
    assert.deepEqual([note, previous?.data], ["replaced other text: see previous", { value: 4, phrasings: ["how many"] }]);
    await kb.close();
  });
  test("learn gives no number of a text too long to show either", async () => {
    const long = `The margin ${"goes on and ".repeat(40)}ends.`, { kb } = await setup(guide("guide.one", long, { summary: "Short" })), wide = { key: "guide.one", audience: "public", data: { summary: "Mine" } }, a = kb.as(omar);
    await assert.rejects(a.learn({ ...wide, source: "memo" }), code("CONFLICT", /^guide\.one is for internal readers\. Read guide\.one\.\nIf public readers may see what you leave of that, write it to the revision it gives with audience\.$/));
    await assert.rejects(a.learn({ ...wide, source: "memo" }), code("CONFLICT", /Read guide\.one/)); await a.read(["guide.one"]); assert.match((await a.write({ ...wide, key: "guide.one@1" })).text, /^Published guide\.one@2/);
    await kb.close();
  });
  test("a correction of what has ended does not claim to apply", async () => {
    const { kb, value } = await setup(fact("a.one", 10, "days")), a = kb.as(bot("a")), how = { ...memo, idempotency_key: "k" }, c = { key: "a.one", value: "12 days", correct: true };
    await a.write({ key: "a.one@1", end: true }, memo); const says = "Corrected only the past: a.one@2 = 12 days (was 10 days). It had ended and does not apply now; to bring it back, write to it without correct.";
    assert.equal((await a.write(c, how)).text, says); assert.equal((await kb.as(bot("a")).write(c, how)).text, says);
    assert.deepEqual([await value("a.one"), await value("a.one", "2026-12-01T10:00:02Z")], [undefined, 12]);
    assert.equal((await a.write({ key: "a.one@2" }, memo)).text, "Published a.one@3 = 12 days (had ended)."); assert.equal(await value("a.one"), 12);
    // Dates that have passed are said to have.
    assert.equal((await a.write({ key: "a.one@3", value: "9 days", from: "2026-11-01", to: "2026-11-20" }, memo)).text, "Published a.one@4 from 2026-11-01 until 2026-11-20, which is over (was 12 days).");
    await kb.close();
  });
  test("one call can say what holds now and later, and is refused if one would undo the other", async () => {
    const { kb, value } = await setup(fact("a.one", 10)), a = kb.as(bot("a")), at = (key: string) => Promise.all([undefined, "2027-01-10", "2027-04-01"].map((t) => value(key, t)));
    const now = { value: "30 days" }, later = { value: "45 days", from: "2027-01-01" };
    // A new entry, in either order.
    for (const [key, list] of [["n.one", [now, later]], ["m.one", [later, now]]] as const) {
      const how = { ...memo, idempotency_key: key }, call = list.map((c) => ({ key, ...c })), { text } = await a.write(call, how);
      assert.equal(text, "Published " + key + "@1 = 30 days until 2027-01-01, " + key + "@2 = 45 days from 2027-01-01."); assert.deepEqual(await at(key), [30, 45, 45]);
      assert.equal((await kb.as(bot("a")).write(call, how)).text, text);
    }
    await a.write([{ key: "t.one", value: 6 }, { key: "t.one", value: 7, temporary: true, from: "2027-01-05", to: "2027-01-15" }], memo); assert.deepEqual(await at("t.one"), [6, 7, 6]);
    await a.write([{ key: "a.one@1", value: 29, from: "2027-02-01" }, { key: "a.one@1", value: 28 }], memo); assert.deepEqual(await at("a.one"), [28, 28, 29]);
    // Two that overlap: neither is done, and both are named.
    const b = kb.as(bot("b")); await b.read(["t.one"]); const head = await kb.head();
    await assert.rejects(b.write([{ key: "t.one@1", value: 29, from: "2027-02-01" }, { key: "t.one@1", value: 30, from: "2027-01-20" }], memo), code("CONFLICT", /^t\.one: this call says 29 from 2027-02-01 and 30 from 2027-01-20, which overlap\. Give one a `to` or send only one\.$/));
    await assert.rejects(b.write([{ key: "z.one", value: 1, from: "2027-02-01" }, { key: "z.one", value: 2, from: "2027-01-01" }], memo), code("CONFLICT", /which overlap/));
    await assert.rejects(b.write([{ key: "a.one@3", end: true, from: "2027-03-01" }, { key: "a.one@3", value: 5, from: "2027-04-01" }], memo), code("CONFLICT", /an end from 2027-03-01/)); assert.equal(await kb.head(), head);
    for (const c of [{ tags: ["x"], from: "2026-11-01" }, { end: true, from: "2026-12-01" }]) await assert.rejects(b.write([{ key: "a.one@2", value: 5 }, { key: "a.one@2", ...c, replaces: ["a.one@3"] }], memo), code("CONFLICT", /which overlap/));
    await assert.rejects(b.write([{ key: "a.one@2", tags: ["x"] }, { key: "a.one@2", end: true }], memo), code("INVALID", /end takes only from/));
    assert.equal((await a.write([{ key: "u.one", value: 4, to: "2027-01-05" }, { key: "u.one", value: 5 }], memo)).text, "Published u.one@1 = 5 from 2027-01-05, u.one@2 = 4 until 2027-01-05."); assert.deepEqual(await at("u.one"), [4, 5, 5]);
    await a.write([{ key: "v.one", value: 1, temporary: true, from: "2027-01-05", to: "2027-01-15" }, { key: "v.one", value: 2, temporary: true }, { key: "v.one", value: 3 }], memo); assert.deepEqual(await at("v.one"), [2, 1, 2]);
    // To edit a temporary version and confirm it is one change.
    assert.equal((await b.write([{ key: "v.one@2", value: 8 }, { key: "v.one@2", temporary: true }], memo)).text.split(" (")[0], "Published v.one@4 = 8 temporarily");
    // What it says is the last that stood before that day, not the first.
    await a.write([{ key: "p.one", value: 1, to: "2027-01-05" }, { key: "p.one", value: 2, from: "2027-01-05", to: "2027-01-15" }], memo); assert.equal((await kb.as(omar).write({ key: "p.one@2", value: 3, from: "2027-02-01" })).text, "Published p.one@3 = 3 from 2027-02-01 (was 2).");
    await a.write([{ key: "w.one", value: 1, to: "2027-01-15" }, { key: "w.one", value: 2, temporary: true, to: "2027-01-15" }], memo); assert.equal((await kb.as(omar).write({ key: "w.one@1", value: 3, from: "2027-02-01" })).text, "Published w.one@3 = 3 from 2027-02-01 (was 1).");
    await assert.rejects(b.write({ key: "p.one", value: 4, to: "2026-11-01" }, memo), code("INVALID_TIME"));
    await b.write([{ key: "t.one@1", value: 29, from: "2027-02-01" }, { key: "t.one@1", value: 30, from: "2027-01-20", to: "2027-02-01" }], memo); assert.deepEqual([await value("t.one", "2027-01-25"), await value("t.one", "2027-04-01")], [30, 29]);
    assert.deepEqual(await kb.verifyIntegrity(), []); await kb.close();
  });
  test("learn tells when it applies and what it replaced, and shows nobody more than was read", async () => {
    const { kb, set } = await setup(fact("a.one", 10, undefined, { valid: { from: "2027-02-01" } }), fact("b.one", 30), guide("guide.one", "Body.", { summary: "The margin is 62 percent" })), a = kb.as(bot("a")), learn = async (l: object) => { const r = await a.learn({ source: "memo", ...l } as Parameters<typeof a.learn>[0]); return [r.from?.slice(0, 10) ?? null, r.until?.slice(0, 10) ?? null, r.temporary, r.replaced.join()]; };
    assert.deepEqual(await learn({ key: "n.one", value: 1 }), [null, null, false, ""]);
    assert.deepEqual(await learn({ key: "a.one", value: 12 }), ["2027-02-01", null, false, "a.one@1"], "it had only a version to come");
    assert.deepEqual(await learn({ key: "o.one", value: 1, valid: { from: "2026-10-01", to: "2026-11-01" } }), ["2026-10-01", "2026-11-01", false, ""], "a time that is over");
    await set(moved("b.one", 1, { value: 45 }, { override: true, valid: { to: "2027-01-10" } }), moved("b.one", 1, { value: 31 }, { valid: { from: "2027-03-01" } }));
    assert.deepEqual(await learn({ key: "b.one", value: 60 }), ["2026-12-01", "2027-01-10", true, "b.one@2"]);
    assert.deepEqual(await learn({ key: "b.one", value: 61, valid: { from: "2027-02-01" } }), ["2027-02-01", null, false, "b.one@1,b.one@3"]);
    assert.deepEqual((await learn({ key: "b.one", value: 60 })).at(-1), "", "to confirm replaces nothing");
    // What it leaves of the old text would be shown to more people.
    const open_ = { key: "guide.one", kind: "article", audience: "public", data: { body: "New." }, source: "memo" };
    await assert.rejects(kb.as(owner).learn(open_), code("CONFLICT", /^guide\.one@1 is for internal readers and says: body: Body\.; summary: The margin is 62 percent\nIf public readers may see what you leave of that, write it to guide\.one@1 with audience\.$/));
    await kb.as(owner).learn({ ...open_, data: { body: "New.", summary: "All of it is new" } }); assert.equal((await kb.get(owner, "guide.one"))!.audience, "public");
    await kb.close();
  });
  test("topics that differ only in their signs are kept apart in either order", async () => {
    const { kb } = await setup(), a = kb.as(bot("a", { spaces: ["agent:a"] }));
    for (const topic of ["C++", "C", "C#", "C"]) await a.remember({ topic, value: topic });
    assert.deepEqual((await kb.list(a.actor)).map((e) => e.title).sort(), ["C", "C#", "C++"]);
    await assert.rejects(a.remember({ topic: "the C", value: "x" }).then(() => a.write({ data: { topic: "C the", value: "y" } })), code("COMPETING"));
    await kb.close();
  });
  test("contending batches keep one source, every independent edit and no part of a rejected write", async () => {
    const { kb, value } = await setup(fact("returns.window", 30, "days"),
      guide("staff.reserve", "Secret allowance for returns: 30 days.", {}, { audience: "restricted" }),
      answer("returns.when", "When can I return it?", "Within {{returns.window}}."));
    try {
      const reader = kb.as(bot("desk")), initial = await reader.ask("returns window");
      assert.ok(initial.citations.includes("returns.window@1"));
      const drafts = "boots jackets socks pants tents bags poles ropes gloves maps vests shoes".split(" ").map((item, i) => ({
        actor: bot(`desk${i}`), days: 40 + i, key: `receipt.${item}`,
        options: { source: `document:letter-${i}`, idempotency_key: `batch-${i}` },
      }));
      const send = (d: typeof drafts[number]) => kb.as(d.actor).write([
        { key: d.key, value: d.days }, { key: "returns.window@1", value: d.days },
      ], d.options);
      const results = await Promise.allSettled(drafts.map(send));
      assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
      const winner = drafts[results.findIndex(r => r.status === "fulfilled")]!;
      const known = await kb.head();
      for (const [i, r] of results.entries()) {
        assert.equal(await value(drafts[i]!.key), r.status === "fulfilled" ? winner.days : undefined);
        if (r.status === "rejected") {
          assert.ok(r.reason instanceof AkbError);
          assert.ok(["STALE_BASE", "CONFLICT"].includes(r.reason.code), r.reason.message);
        }
      }
      assert.equal(await value("returns.window"), winner.days);
      assert.equal((await send(winner)).result?.repeated, true);
      assert.equal(await kb.head(), known);
      assert.equal((await kb.check(bot("desk"), { citations: initial.citations, reference: "draft" })).ok, false);
      // A concurrent commit can overtake the plan. Only retry the independent additions.
      await Promise.all(drafts.map(async d => {
        for (let attempt = 1; ; attempt++) {
          try { return await kb.as(d.actor).write({ key: "returns.when", asked_as: [`request ${d.key}`] }, memo); }
          catch (e) { if (!(e instanceof AkbError && e.code === "STALE_BASE") || attempt >= drafts.length) throw e; }
        }
      }));
      const answerNow = await kb.get(owner, "returns.when");
      assert.deepEqual([...answerNow!.data.phrasings as string[]].sort(), drafts.map(d => `request ${d.key}`).sort());
      assert.equal(answerNow!.data.answer, `Within ${winner.days} days.`);
      await reader.write({ key: "returns.window@2", value: 60 }, { source: "document:correction" });
      const then = await reader.read(["returns.window"], { why: true, known });
      assert.ok(then.includes(`from ${winner.options.source};`), then);
      assert.doesNotMatch(then, /correction/);
      assert.match(await reader.read(["returns.window"], { why: true }), /from document:correction;/);
      assert.doesNotMatch(JSON.stringify([initial, then, ...results.map(r => r.status === "fulfilled" ? r.value.text : r.reason.message), await reader.ask("returns window")]), /staff\.reserve|Secret allowance/);
      assert.deepEqual(await kb.verifyIntegrity(), []);
    } finally { await kb.close(); }
  });

  test("a past version names its own source, date and reports", async () => {
    let t = 0;
    const kb = await Akb.open(await open(), { clock: () => new Date(t += 1000) }), on = (day: string) => { t = Date.parse(`${day}T08:00:00Z`); };
    const put = (day: string, ref: string, ...ops: Op[]) => { on(day); return kb.submit(owner, { ops, reason: `${ref} says so`, evidence: [{ type: "document", ref }] }); };
    await put("2026-11-01", "Handbook", fact("price.match", 7, "days")); await put("2026-11-02", "Handbook", guide("guide.early", "Within {{price.match}}.", { depends_on: ["price.match"] }));
    on("2026-11-05"); await kb.submit(omar, { ops: [{ op: "verify", key: "price.match", base: 1 }], reason: "asked" });
    on("2026-11-10"); const report = await kb.signal(bot("b"), { kind: "unclear", key: "price.match", note: "which days?" }); on("2026-11-25"); await kb.closeSignal(owner, report);
    await put("2026-12-01", "Leaflet", guide("guide.late", "Within {{price.match}}.", { depends_on: ["price.match"] }));
    const { seq } = await put("2026-12-14", "Price memo", moved("price.match", 1, { value: 14 }));
    on("2026-12-15"); await kb.submit(omar, { ops: [{ op: "verify", key: "price.match", base: 2 }], reason: "asked" });
    on("2026-12-20"); await kb.signal(bot("b"), { kind: "wrong", key: "price.match", note: "no" }); on("2026-12-25");
    const a = kb.as(bot("b")), then = { at: "2026-11-20", known: "2026-11-20" }, came = "from document:Handbook; written 2026-11-01 by olivia", why = (o: object) => a.read(["price.match"], { ...o, why: true });
    assert.equal(await why(then), `[price.match@1, checked, reported unclear] 7 days\n${came}; reported unclear 2026-11-10 by b, not verified: "which days?"; confirmed 2026-11-05 by omar\nused by: guide.early@1`);
    assert.equal(await why({ known: seq! - 1 }), `[price.match@1, checked] 7 days\n${came}; confirmed 2026-11-05 by omar\nused by: guide.early@1, guide.late@1`);
    assert.match(await why({ known: 1 }), /^\[price\.match@1, checked\] 7 days\nfrom document:Handbook; written 2026-11-01 by olivia$/);
    // Of that day, but with all that is known today: what came later is told, and not as if it were still to come.
    const today = await why({ at: "2026-11-20" }); assert.match(today, /^\[price\.match@1,.*reported wrong\] 7 days\nfrom document:Handbook; written 2026-11-01/); assert.match(today, /\n@2 2026-12-14 olivia: 7 days → 14 days/);
    assert.match(await why({}), /^\[price\.match@2, .*\nfrom document:Price memo; written 2026-12-14 .*confirmed 2026-12-15 by omar/);
    const past = await kb.trace(bot("b"), "price.match", then); assert.deepEqual([past!.citation, past!.reason, past!.shown_in], ["price.match@1", "Handbook says so", ["guide.early@1"]]);
    assert.deepEqual((await kb.history(owner, "price.match", { known: "2026-11-20" })).map((r) => [r.rev, r.live]), [[1, true]]); assert.deepEqual((await kb.history(owner, "price.match")).map((r) => [r.rev, r.live]), [[2, true], [1, false]]);
    assert.deepEqual((await kb.list(owner, { known: "2026-11-20" })).map((e) => e.marks), [["price.match reported unclear"], ["reported unclear"]]);
    // Overdue is said of the day that was asked about, not of today.
    on("2027-12-01"); assert.equal((await kb.get(owner, "price.match", then))!.stale, false); assert.equal((await kb.get(owner, "price.match"))!.stale, true);
    // Who may read the past is still decided today.
    await put("2027-12-02", "Memo", ...["price.match", "guide.early", "guide.late"].map((key) => ({ op: "update", key, base: key === "price.match" ? 2 : 1, set: { audience: "restricted" } }) as Op)); assert.equal(await kb.trace(bot("b"), "price.match", then), null); assert.deepEqual(await kb.history(bot("b"), "price.match", { known: "2026-11-20" }), []);
    await kb.close();
  });

  test("one text is taken for a list of one", async () => {
    const { kb } = await setup(fact("ups.cutoff", "4 pm"), { op: "create", kind: "procedure", key: "release.merge", title: "Merging", data: { steps: ["Ask the lead"], triggers: [{ commands: ["gh pr merge"] }] } } as Op);
    const tools = akbTools(kb, bot("a", { spaces: ["agent:a", "main"] })), use = async (name: string, args: object) => { const r = await tools.find((x) => x.name === name)!.execute(args); assert.ok(r.ok, JSON.stringify(r)); return r.result; };
    for (const args of [{ doing: "cmd:gh pr merge 12" }, { q: "courier", also: "ups cutoff" }]) { const [[f, v]] = Object.entries(args).slice(-1) as [[string, string]]; assert.equal(await use("akb_ask", args), await use("akb_ask", { ...args, [f]: [v] })); }
    assert.match(String(await use("akb_ask", { doing: "cmd:gh pr merge 12" })), /Ask the lead/);
    assert.equal(await use("akb_read", { keys: "ups.cutoff" }), "[ups.cutoff@1, checked] 4 pm");
    // A list sent as JSON text is that list. Any other text is one text, brackets or not.
    const two = ["ups.cutoff", "release.merge"]; assert.equal(await use("akb_read", { keys: JSON.stringify(two) }), await use("akb_read", { keys: two }));
    for (const text of ["[ups.cutoff]", "[1, 2]", '["a", 2]', '{"a": 1}', "12"]) assert.equal(await use("akb_read", { keys: text }), await use("akb_read", { keys: [text] }), text);
    assert.equal(await use("akb_write", { changes: [{ key: "ups.phone", value: "555", tags: "ups", asked_as: "whom to call", distinct_from: "ups.cutoff" }], source: "document:memo" }), "Published ups.phone@1 = 555.");
    assert.deepEqual((await kb.get(owner, "ups.phone"))!.tags, ["ups"]);
    assert.match(String(await use("akb_write", { changes: [{ key: "ups.line", value: "556", replaces: "ups.phone@1", distinct_from: "ups.cutoff" }], source: "document:memo" })), /^Published ups\.line@1 = 556 replacing ups\.phone@1/);
    const no = await tools[0]!.execute({ doing: 5 }); assert.ok(!no.ok); assert.deepEqual((tools[0]!.input_schema as any).properties.doing.type, "array");
    await kb.close();
  });

  test("ask says which words of a question no entry has, and nothing of hidden ones", async () => {
    const lands = ["austria", "denmark", "finland", "norway", "poland", "spain", "sweden", "italy", "france", "greece"].map((l) => fact(`shipping.${l}.time`, 3, "days")), said: string[][] = [];
    for (const hidden of ["drone", "zeppelin"]) {
      const { kb } = await setup(...lands, guide("shipping.orders", "We hand all orders to the courier for delivery."), fact(`secret.${hidden}`, `by ${hidden}`, undefined, { audience: "restricted" })), a = kb.as(bot("a")), ask = async (q: string, also?: string[]) => (await a.ask(q, { also })).text;
      const line = /^Nothing in force mentions: (.*)\. If nothing here answers you, report it: akb_more report, problem gap\.$/m, gone = async (q: string, also?: string[]) => line.exec(await ask(q, also))?.[1];
      const one = await ask("rule for shipping orders by drone"); assert.match(one, /\nNothing in force mentions: drone\. .*\nAlso: /); assert.doesNotMatch(one, /has more/); assert.match(await ask("shipping time days"), /part 2 has more/);
      // Forms, slips, common words and numbers are not missing, and neither is one that only says in another way what is known.
      for (const q of ["shipped", "shiping order", "how much is allowed for shipping", "shipping 45 days", "delivering orders"]) assert.equal(await gone(q, ["order delivery"]), undefined, q);
      assert.equal(await gone("shipping deadline", ["shipping time"]), undefined); assert.equal(await gone("shipping deadline"), "deadline");
      assert.equal(await gone("orders by drone", ["drone delivery", "courier delivery"]), "drone"); assert.equal(await gone("orders by drone", ["orders by unmanned aircraft"]), "drone");
      // What is only scheduled is not in force yet, and is found on its day.
      await kb.submit(owner, { reason: "plan", ops: [fact("shipping.airship", "by airship", undefined, { valid: { from: "2027-03-01" } })] });
      assert.equal(await gone("shipping airship"), "airship"); assert.doesNotMatch((await a.ask("shipping airship", { at: "2027-03-02" })).text, /Nothing in force mentions/);
      said.push([one, await ask("shipping zeppelin"), await ask("drone"), await ask("shipping time days")]);
      assert.equal(/Nothing in force mentions/.test((await kb.as(owner).ask(`shipping ${hidden}`)).text), false);
      await kb.close();
    }
    assert.deepEqual(said[0], said[1]);
  });

  test("a unit written behind a fact that brings it is pointed out", async () => {
    const { kb } = await setup(fact("a.window", 45, "days")), a = kb.as(bot("a")), write = async (key: string, body: string) => (await a.write({ key, kind: "article", title: key, data: { body } }, memo)).text;
    assert.equal(await write("b.one", "Within {{a.window}} days."), 'Published b.one@1.\n{{a.window}} already brings its unit, so this reads "45 days days".');
    assert.equal(await write("c.two", "Within {{a.window}}, in daylight. {{a.window}} dayshift."), "Published c.two@1.");
    await kb.close();
  });
});
