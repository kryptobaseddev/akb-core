// What a caller may not read must not show, not even in a refusal. Two stores that differ only in that are asked everything, and must answer alike.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Akb, AkbAgent, AkbError, akbTools, evaluate, exportBundle, importBundle, sqlite, type Actor, type Driver, type Op } from "../src/index.ts";
import { akbPublic } from "../src/public.ts";
import { akbReview } from "../src/review.ts";
import { DRIVERS } from "./drivers.ts";

const SPACES = ["main", "market:eu", "user:42"], evidence = [{ type: "document" as const, ref: "m" }], EU = { space: "market:eu" };
const owner: Actor = { id: "olga", kind: "human", roles: ["owner"], audience: "restricted", spaces: SPACES };
const CALLERS: Actor[] = [
  { id: "staff", kind: "agent", audience: "internal", spaces: ["market:eu", "main"] }, { id: "eu", kind: "agent", audience: "internal", spaces: ["market:eu"] }, { id: "guest", kind: "agent", audience: "public", spaces: ["market:eu", "main"] },
  { id: "ed", kind: "human", roles: ["editor"], audience: "internal", spaces: ["market:eu", "main"] }, { id: "olaf", kind: "human", roles: ["owner"], audience: "internal", spaces: ["market:eu", "main"] },
];
const fact = (key: string, value: number, more: object = {}) => ({ op: "create", kind: "fact", key, title: key.replaceAll(".", " "), data: { value, unit: "days" }, ...more }) as Op;
const edit = (key: string, base: number, set: object, more: object = {}) => ({ op: "update", key, base, set, ...more }) as Op;
const page = (key: string, data: object, more: object = {}) => ({ op: "create", kind: "article", key, title: key.replaceAll(".", " "), data: { body: `About ${key}`, ...data }, ...more }) as Op;
const schema = (version: string, more: object = {}) => ({ akb: "1.0" as const, name: "shop", version, extends: "akb-core" as const, policy: [{ when: { audience: ["board"], actor: ["agent" as const] }, then: { review: 2, by: ["owner"] } }], audiences: { board: { includes: ["internal"] }, restricted: { includes: ["internal", "board"] } }, kinds: { memo: { fields: { body: { type: "string" }, see: { "x-akb-relation": "link" } } }, own: { inline: true, spaces: ["user"], fields: { value: { type: "string" } } }, diary: { spaces: ["user"], fields: { value: { type: "string" }, see: { "x-akb-relation": "link" } } }, ...more } });
const pack = (version: string, ...entries: object[]) => ({ akb: "1.0", package: { name: "pack", version }, entries }) as any, item = (key: string, more: object = {}) => ({ key, kind: "fact", title: key, data: { value: 1 }, ...more });

/** What is hidden: its names start with `h`, only `audience` reads it, it says `value`, and there are `more` entries of it. */
type Secret = { h: string; audience: string; value: number; more: number };
/** The time, set by hand: how often a store looks at the clock is nothing a caller is told. */
let t = 0;
/** A store with much that is hidden and much that touches it. */
async function store(driver: Driver, { h, audience, value, more }: Secret) {
  t = Date.parse("2026-12-01T10:00:00Z");
  const kb = await Akb.open<any>(driver, { clock: () => new Date(t), schema: schema("1.0.0") }), shut = { audience }, extra = Array.from({ length: more }, (_, i) => `${h}.${"abcdefgh"[i]}`), put = (...ops: Op[]) => { t += 1000; return kb.submit(owner, { reason: "set up", evidence, run: "night", ops }); };
  await put(fact("a.open", 1, { audience: "public" }), fact("a.staff", 2), fact("a.eu", 3, EU), fact(`${h}.old`, value, shut), fact(`${h}.plain`, value, shut), fact(`${h}.later`, value, { ...shut, valid: { from: "2027-03-01" } }), fact(`${h}.tied`, value), ...extra.map((k) => fact(k, value, shut)));
  await put({ ...fact("a.new", 5), op: "supersede", replaces: [{ key: `${h}.old`, base: 1 }] } as Op);
  await put(page("d.guide", { body: `On {{${h}.old}} and {{a.staff}}`, depends_on: [`${h}.old`] }), page("d.open", { body: "It is {{a.open}}" }, { audience: "public" }), page("d.eu", { body: "In {{a.staff}}, {{a.eu}}", depends_on: ["a.staff"] }, EU),
    { op: "create", kind: "memo", key: "m.link", title: "Link", data: { body: "b", see: [`${h}.tied`, "a.open"] } }, { op: "create", kind: "memo", key: "m.old", title: "Old", data: { body: "b", see: [`${h}.old`] } }, ...["page", ...extra.map((k) => `page.${k.at(-1)}`)].map((k) => page(`${h}.${k}`, { body: "Uses {{a.staff}} and {{a.open}}", depends_on: ["a.staff"] }, shut)));
  // Each in a change of its own, which everyone inside may see but for what it says of something hidden.
  await put(fact(`${h}.since`, value)); await put(edit(`${h}.since`, 1, { audience })); await put(page("d.alone", { body: `Alone on {{${h}.old}}`, depends_on: [`${h}.old`] })); await put(edit("d.alone", 1, { title: "Still alone" }));
  await put(edit(`${h}.tied`, 1, { audience })); await put(edit("a.staff", 1, { data: { value: 4 } }), edit(`${h}.plain`, 1, { title: `${h} plain again` }));
  await importBundle(kb, owner, pack("1.0.0", item("p.open"), item("p.gone"), item(`${h}.pack`, shut), ...extra.map((k) => item(`${k}.pack`, shut))));
  await kb.submit(owner, { reason: "one person", ops: [{ op: "create", space: "user:42", kind: "preference", key: `${h}.taste`, title: "Taste", data: { topic: `${h} taste`, value: "tea" } }] });
  for (const [key, note] of [[`${h}.plain`, `${h} is wrong`], ["a.staff", `not what ${h}.plain says`]] as const) { t += 1000; await kb.signal(owner, { kind: "wrong", key, note }); }
  // Open today, and later not, and then again.
  await put(fact("a.turn", 1)); await put(edit("a.turn", 1, { audience, data: { value } }, { valid: { from: "2027-02-01", to: "2027-03-01" } })); await put(edit("a.turn", 1, { data: { value: 8 } }, { valid: { from: "2027-04-01" } }));
  // Two that wait: one for something hidden, one that everyone inside may see.
  for (const ops of [[{ op: "create", kind: "decision", key: `${h}.ruling`, title: "Ruling", audience, data: { decision: "Yes", rationale: "why" } }], [{ op: "create", kind: "decision", key: "d.ruling", title: "Ruling", data: { decision: "No", rationale: "why" } }]] as Op[][]) { t += 1000; await kb.submit({ id: "bo", kind: "agent", audience: "restricted", spaces: SPACES }, { reason: "ruled", evidence, ops }); }
  // Pairs of features: a hidden scheduled version, a hidden temporary one, an undo of each, a retired hidden one, a merge, a basis that is hidden later, a verified and a reported one.
  await put(fact("b.sched", 1), fact("b.temp", 1), fact("b.gone", 1), fact(`${h}.gone`, value, shut), page("b.rest", { depends_on: ["b.sched", "b.temp"], body: "R {{a.staff}}" }), page("b.deep", { depends_on: ["b.rest"] }));
  await put(edit("b.sched", 1, { audience, data: { value } }, { valid: { from: "2027-02-01" } }));
  await put(edit("b.temp", 1, { audience, data: { value } }, { override: true, valid: { from: "2026-12-10", to: "2026-12-20" } }));
  const u1 = await put(edit("b.rest", 1, { title: `${h} title`, audience })); t += 1000; await kb.undo(owner, u1.id, `${h} wrong`);
  await put({ op: "retire", key: `${h}.gone`, base: 1 } as Op); await put({ op: "verify", key: "b.rest", base: 1 } as Op); await put({ op: "retire", key: "b.gone", base: 1 } as Op);
  t += 1000; await kb.signal(owner, { kind: "outdated", key: "b.rest", note: `${h} says so` }); t += 1000; await kb.signal(owner, { kind: "gap", note: `nothing on ${h}` });
  await put(fact(`${h}.eu`, value, { ...EU, audience }), fact("b.over", 1)); await put(fact("b.over", value, { ...EU, audience, valid: { from: "2027-01-15" } }));
  await put({ op: "create", space: "user:42", kind: "observation", key: `${h}.seen`, title: "Seen", data: { text: `${h}` } } as Op); t += 1000; await kb.forget(owner, "user:42", `${h}.seen`);
  await put(page(`${h}.triggers`, {}, shut), { op: "create", kind: "procedure", key: `${h}.proc`, title: "Proc", audience, data: { steps: ["a"], triggers: [{ commands: ["gh pr merge"] }] } } as Op, { op: "create", kind: "procedure", key: "b.proc", title: "Proc b", data: { steps: ["a {{a.staff}}"], triggers: [{ commands: ["gh pr merge"] }] } } as Op);
  return kb;
}

const some = await Akb.open(sqlite(":memory:")), TOOLS = { lean: akbTools(some, owner).map((t) => t.name), full: akbTools(some, owner, { tools: "full" }).map((t) => t.name) }; await some.close();
/** Everything a caller can ask, by the method it goes through. `names` are guesses at hidden names. */
const ASKED: Record<string, (kb: Akb<any>, who: Actor, names: string[]) => (() => unknown)[]> = {
  get: (kb, who, names) => [...names, "a.staff", "a.new", "d.guide", "d.eu", "d.open", "m.link"].flatMap((k) => [() => kb.get(who, k), () => kb.get(who, k, { raw: true }), () => kb.get(who, k, { at: "2027-06-01" }), () => kb.get(who, k, { known: 4 }), () => kb.get(who, k, { spaces: ["main"] })]),
  list: (kb, who) => [() => kb.list(who), () => kb.list(who, { limit: 2, after: "" }), () => kb.list(who, { kind: "fact", at: "2027-06-01" }), () => kb.list(who, { spaces: ["user:42"] })],
  search: (kb, who, names) => ["guide", "staff days", ...names].flatMap((q) => [() => kb.search(who, q), () => kb.search(who, q, { limit: 1, also: ["open"] })]),
  // Only the host sees the digest. Compare the answers returned through its saved index.
  searchIndex: (kb, who, names) => [async () => {
    const index = await kb.searchIndex(who);
    return Promise.all(["guide", "staff days", ...names].map(q => kb.search(who, q, { index })));
  }],
  context: (kb, who, names) => [undefined, "guide", ...names].flatMap((query) => [() => kb.context(who, { query }), () => kb.context(who, { query, budget: 60 })]),
  check: (kb, who, names) => [...names.map((n) => `${n}@1`), "a.staff@1", "a.new@1"].map((c) => () => kb.check(who, { citations: [c], reference: "r" })),
  history: (kb, who, names) => [...names, "a.staff", "d.guide", "m.link"].flatMap((k) => [() => kb.history(who, k), () => kb.history(who, k, EU)]),
  trace: (kb, who, names) => [...names, "a.staff", "a.open", "a.new", "d.guide", "d.eu"].map((k) => () => kb.trace(who, k)),
  changes: (kb, who) => [0, 2, 5].flatMap((since) => [() => kb.changes(who, { since }), () => kb.changes(who, { since, limit: 1 })]),
  pending: (kb, who) => [() => kb.pending(who)],
  published: (kb, who) => [() => kb.published(who), () => kb.published(who, { limit: 1 })],
  worklist: (kb, who) => [() => kb.worklist(who)],
  submit: (kb, who, names) => [
    ...names.slice(0, 6).flatMap((key) => [edit(key, 1, { title: "T" }), edit(key, 9, { data: { value: 1 } }), { op: "retire", key, base: 1 }, { op: "verify", key, base: 1 }, { ...fact("n.new", 1), op: "supersede", replaces: [{ key, base: 1 }] }, page("n.page", { body: `{{${key}}}` }), page("n.page", { depends_on: [key] })] as Op[]),
    fact("n.fresh", 1), fact("n.fresh", 1, EU), fact("a.staff", 1), fact("a.staff", 1, EU), fact("a.open", 1, EU), edit("d.guide", 1, { audience: "public" }), edit("d.guide", 1, { title: "T" }), edit("d.guide", 1, { data: { depends_on: null, body: "Plain" } }), edit("m.link", 1, { audience: "public" }), edit("m.old", 1, { audience: "public" }), edit("m.link", 1, { data: { see: null } }),
    edit("d.eu", 1, { audience: "public" }, EU), edit("d.eu", 1, { title: "T" }, EU), { op: "retire", key: "a.new", base: 1 }, { op: "retire", key: "a.staff", base: 2 }, edit("a.staff", 1, { title: "T" }), edit("a.staff", 2, { audience: "public" }),
  ].map((op) => () => kb.submit(who, { reason: "r", evidence, ops: [op as Op] })).concat(names.slice(0, 10).flatMap((key) => [
    // Several problems at once, and a guess beside a harmless edit of what holds the name.
    [edit("d.guide", 1, { title: "T" }), page("n.page", { body: `{{${key}}}` })],
    [edit(key, 1, { title: "T 2.0" }), page("n.page", { body: `{{${key}}} {{no.such}}`, depends_on: [key] }), fact("a.staff", 1)], [{ op: "retire", key, base: 1 }, fact("n.v2", 1), page("n.page", { body: `{{${key}}}` })], [edit("a.turn", 1, { data: { value: 9 } }), { ...fact("n.new", 1), op: "supersede", replaces: [{ key, base: 1 }] }, page("n.page", { body: "{{n.new}}" }, { audience: "public" })],
  ] as Op[][]).map((ops) => () => kb.submit(who, { reason: "r", evidence, ops }))),
  review: (kb, who) => [async () => { const out = []; for (const p of await kb.pending(owner)) out.push(await answer(() => kb.review(who, p.id, "approve"))); return out; }],
  withdraw: (kb, who) => [async () => { const out = []; for (const p of await kb.pending(owner)) out.push(await answer(() => kb.withdraw(who, p.id))); return out; }],
  undo: (kb, who) => [async () => { const out = []; for (const p of await kb.published(owner)) out.push(await answer(() => kb.undo(who, p.id, "r"))); return out; }],
  undoRun: (kb, who) => [() => kb.undoRun(who, "night", "r"), () => kb.undoRun(who, "none", "r")],
  forget: (kb, who, names) => [() => kb.forget(who, "user:42"), ...names.map((k) => () => kb.forget(who, "user:42", k))],
  signal: (kb, who, names) => names.map((key) => () => kb.signal(who, { kind: "wrong", note: "n", key })),
  closeSignal: (kb, who) => [async () => { const out = []; for (const s of (await kb.worklist(owner)).signals) out.push(await answer(() => kb.closeSignal(who, s.id))); return out; }],
  setSchema: (kb, who) => [() => kb.setSchema(who, schema("1.1.0")), () => kb.setSchema(who, schema("1.1.0", { memo: { fields: { body: { type: "string" }, see: { "x-akb-relation": "requires" } } } })), () => kb.setSchema(who, schema("1.1.0", { fact: { fields: { source: { type: "string" } }, required: ["source"] } })), () => kb.setSchema(who, { ...schema("1.1.0"), kinds: {} })],
  // Through the agent.
  ask: (kb, who, names) => [undefined, "guide", "a turn", ...names].map((q) => () => kb.as(who).ask(q)),
  editContext: (kb, who, names) => ["guide", ...names].map(q => () => kb.as(who).editContext(q)),
  read: (kb, who, names) => [[...names, "a.staff", "a.turn", "d.guide", "d.eu"], ["d.guide"], ["a.turn@1"]].flatMap((n) => [() => kb.as(who).read(n), () => kb.as(who).read(n, { why: true }), () => kb.as(who).read(n, { known: 4 })]),
  todo: (kb, who) => [() => kb.as(who).todo()],
  kinds: (kb, who) => [() => kb.as(who).kinds()],
  write: (kb, who, names) => [...names.slice(0, 6).flatMap((n) => [{ key: `${n}@1`, title: "T" }, { key: `${n}@1`, end: true }]), { key: "d.guide@1", audience: "public" }, { key: "a.staff@1", value: 9 }, { key: "a.new@1", end: true }, { key: "a.turn@1", value: 9, from: "2027-01-01" }, { key: "a.turn", end: true },
    ...names.slice(0, 10).flatMap((n) => [[{ key: `${n}@1`, title: "T" }, { key: "a.staff@1", value: 9 }, { key: "n.page", kind: "article", data: { body: `{{${n}}} {{no.such}}`, depends_on: [n] } }], [{ key: `${n}@2`, value: 3 }, { key: "d.guide@1", audience: "public" }, { key: "n.page", kind: "article", audience: "public", data: { body: `{{a.staff}} {{${n}}}` } }], [{ key: "n.fresh", value: 1, replaces: [`${n}@1`] }, { key: "a.turn@1", value: 9 }, { key: "a.staff@2", end: true }]])].map((c) => () => kb.as(who).write(c as any, { source: "document:m" })),
  learn: (kb, who, names) => [...["n.learnt", "a.staff", "a.turn"].map((key) => () => kb.as(who).learn({ key, value: 1, source: "document:m", audience: who.audience })), ...names.slice(0, 10).map((n) => () => kb.as(who).learn({ key: "n.learnt", kind: "article", data: { body: `{{${n}}} {{no.such}}`, depends_on: [n] }, source: "document:m", audience: "public" }))],
  remember: (kb, who) => [() => kb.as(who).remember("Likes tea", { space: "user:42" })],
  recall: (kb, who, names) => ["staff", ...names].map((q) => () => kb.as(who).recall(q)),
  promote: (kb, who, names) => names.map((n) => () => kb.as(who).promote(n, { key: "n.up", value: 1, source: "document:m" }, { space: "user:42" })),
  agentChanges: (kb, who) => [0, 3, 6, 9, 12, 20, "2026-12-01T10:00:20Z"].flatMap((s) => [() => kb.as(who).changes(s), () => kb.as(who).changes(s, { limit: 2 }), () => kb.as(who).changes(s, { prefix: "b" })]),
  pairs: (kb, who, names) => ["b.sched", "b.temp", "b.rest", "b.deep", "b.gone", "b.over", "b.proc", "d.guide"].flatMap((k) => [() => kb.get(who, k), () => kb.get(who, k, { at: "2027-02-15" }), () => kb.get(who, k, { at: "2026-12-15" }), () => kb.get(who, k, { raw: true }), () => kb.get(who, k, { known: 14 }), () => kb.history(who, k), () => kb.trace(who, k), () => kb.as(who).read([k], { why: true }), () => kb.as(who).read([k + "@1"]), () => kb.as(who).read([k], { at: "2026-12-15" }), () => kb.check(who, { citations: [k + "@1"], reference: "r" }), () => kb.check(who, { citations: [k + "@1"], reference: "r", at: "2027-02-15" })]),
  situations: (kb, who) => [() => kb.search(who, "", { situation: { commands: ["gh pr merge 12"] } }), () => kb.search(who, "proc", { situation: { task: "merge", commands: ["gh pr merge 12"] } }), () => kb.as(who).ask("", { situation: { commands: ["gh pr merge 12"] } }), () => kb.search(who, "title", { at: "2027-02-15" }), () => kb.list(who, { at: "2026-12-15" }), () => kb.list(who, { at: "2027-02-15" })],
  pairWrites: (kb, who) => ([{ key: "b.sched@1", value: 5 }, { key: "b.sched@1", value: 5, from: "2027-01-10" }, { key: "b.sched@1", end: true }, { key: "b.temp@1", value: 5 }, { key: "b.temp@1", value: 6, from: "2026-12-12", to: "2026-12-14", temporary: true }, { key: "b.rest@1", title: "New" }, { key: "b.rest@1" }, { key: "b.rest@2", title: "New" }, { key: "b.rest@1", restore: 1 }, { key: "b.rest@1", end: true }, { key: "b.gone@1", value: 3 }, { key: "b.over@1", value: 2 }, { key: "b.over", value: 2, space: "market:eu" }, { key: "d.guide@1", data: { body: "New {{a.staff}}" } }, { key: "d.guide@1", title: "x" }, { key: "d.guide", data: { body: "On 5 days and 4 days" } }, { key: "b.new", value: 1, replaces: ["b.sched@1"] }, { key: "b.sched", value: 9 }] as any[]).flatMap((c) => [() => kb.as(who).write(c, { source: "document:m" })]),
  pairSubmits: (kb, who) => ([edit("b.sched", 1, { title: "T" }), edit("b.sched", 1, { data: { value: 3 } }, { valid: { from: "2027-01-10" } }), edit("b.temp", 1, { title: "T" }, { override: true, valid: { from: "2026-12-11", to: "2026-12-12" } }), edit("b.temp", 1, { title: "T" }), edit("b.temp", 1, { title: "T" }, { correct: true }), { op: "retire", key: "b.sched", base: 1 }, { op: "retire", key: "b.temp", base: 1, from: "2026-12-05" }, { op: "verify", key: "b.sched", base: 1 }, edit("b.rest", 2, { title: "T" }), edit("b.gone", 1, { title: "T" }), fact("b.over", 2, EU), { ...fact("b.fresh", 1), op: "supersede", replaces: [{ key: "b.sched", base: 1 }] }] as Op[]).map((op) => () => kb.submit(who, { reason: "r", evidence, ops: [op] })),
  tools: (kb, who, names) => ([["lean", "akb_ask", { q: "guide", also: ["staff"], doing: ["cmd:gh pr merge 1"] }], ["lean", "akb_read", { keys: ["b.*", "d.*", "*"] }], ["lean", "akb_read", { keys: ["d.guide@1", "b.rest@1"], reply: "m" }], ["lean", "akb_read", { keys: ["d.guide"], find: "staff" }], ...names.slice(0, 6).flatMap((n) => [["lean", "akb_write", { changes: [{ key: n, value: 1 }], source: ["document:m"] }], ["lean", "akb_write", { changes: [{ key: n + "@1", value: 1 }], source: ["document:m"] }], ["lean", "akb_more", { do: "report", key: n, note: "x", problem: "wrong" }], ["lean", "akb_more", { do: "changes", since: 0, key: n }], ["lean", "akb_ask", { q: n.replace(".", " ") }], ["full", "akb_check", { citations: [n + "@1"], reference: "r" }], ["full", "akb_learn", { key: n, value: 2, source: [{ type: "document", ref: "m" }], reason: "r" }], ["full", "akb_get", { key: n }], ["full", "akb_history", { key: n }], ["full", "akb_signal", { kind: "wrong", note: "n", key: n }], ["full", "akb_submit", { changes: [{ op: "update", key: n, base: 1, set: { title: "T" } }], reason: "r", evidence }]]), ["lean", "akb_more", { do: "kinds" }], ["lean", "akb_more", { do: "changes", since: 0 }], ["lean", "akb_more", { do: "todo" }], ["lean", "akb_more", { do: "close", id: "zzzz" }], ["lean", "akb_more", { do: "withdraw", id: "zzzz" }], ["full", "akb_worklist", {}], ["full", "akb_list", { prefix: "b" }], ["full", "akb_context", { query: "guide" }], ["full", "akb_describe", {}]] as any[]).filter(([, name, args]) => names.length < 18 || !(name === "akb_learn" || (name === "akb_write" && !args.changes[0].key.includes("@")))).map(([tools, name, args]) => () => akbTools(kb, who, { tools }).find((x) => x.name === name)!.execute(args)),
  // Around it.
  exportBundle: (kb, who) => [() => exportBundle(kb, who, { name: "out", version: "1.0.0" }), () => exportBundle(kb, who, { name: "out", version: "1.0.0", kinds: ["fact"] }), () => exportBundle(kb, who, { name: "out", version: "1.0.0", kinds: ["memo"] })],
  importBundle: (kb, who) => [{}, { prune: true }, { conflicts: "theirs" as const }].flatMap((o) => [true, false].flatMap((dryRun) => [pack("2.0.0", item("p.open", { data: { value: 2 }, audience: who.audience })), pack("9.0.0")].map((b) => () => importBundle(kb, who, b, { ...o, dryRun })))),
  evaluate: (kb, who, names) => [() => evaluate(kb, who, names.map((n) => ({ ask: n, expect: [n] })) as any), () => evaluate(kb, who, [{ ask: "guide", expect: ["d.guide"] }] as any, { pending: true })],
  akbTools: (kb, who, names) => (["lean", "full"] as const).flatMap((tools) => TOOLS[tools].flatMap((t) => [{}, { query: names[0] }, { q: names[0] }, { key: names[0] }, { keys: names }, { do: "todo" }, { do: "changes", since: 0 }].map((a) => () => akbTools(kb, who, { tools }).find((x) => x.name === t)!.execute(a)))),
  akbPublic: (kb, _, names) => ["/search?q=open", "/browse", ...names.map((n) => `/entries/${n}`), "/entries/a.new", "/entries/d.open"].map((p) => () => web(akbPublic(kb)(new Request(`http://x${p}`)))),
  akbReview: (kb, who, names) => ["pending", "published", "attention", "entry?key=a.staff", "entry?key=d.guide", "entry?key=d.alone", ...names.flatMap((n) => [`entry?key=${n}`, `entry?key=user:42/${n}`, `find?words=${n}`, `find?words=${n.replace(".", "+")}`])].map((p) => () => web(akbReview(kb, { authenticate: () => who })(new Request(`http://x/api/${p}`)))),
};
/** These change nothing that others read. On one database each of the rest gets a copy in memory, so that nothing depends on what was asked before. On the others all are asked of the store itself, one after another. */
const READS = ["get", "list", "search", "searchIndex", "context", "check", "history", "trace", "changes", "pending", "published", "worklist", "ask", "editContext", "read", "todo", "kinds", "recall", "exportBundle", "akbPublic", "akbReview", "agentChanges", "pairs", "situations"];
/** For the program that holds the store, which reads everything anyway. */
const HOST = ["assertActor", "as", "warm", "head", "close", "checkIntegrity", "checkpoint", "compare", "dump", "embedPending", "rehearse", "verifyChanges", "verifyIntegrity"];
const web = async (r: Promise<Response>) => { const a = await r; return { status: a.status, to: a.headers.get("location"), body: await a.text() }; };
/** An answer or a refusal, complete, with the ids drawn at random numbered in the order they appear. */
async function answer(ask: () => unknown): Promise<unknown> {
  try { return { answer: await ask() }; } catch (e) { if (!(e instanceof AkbError)) throw e; return { refused: e.code, message: e.message, detail: e.detail }; }
}
const plain = (v: unknown) => { const ids = new Map<string, number>(); return JSON.stringify(v, null, 1).replace(/(?<=observation\.)[a-p]{10}\b|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(\.[0-9a-f]{32})?|(?<=\bid )[0-9a-f]{8}\b/g, (id) => { if (!ids.has(id)) ids.set(id, ids.size); return `id ${ids.get(id)}`; }); };

test("every method a caller can reach is asked", () => {
  const all = [Akb, AkbAgent].flatMap((c) => Object.entries(Object.getOwnPropertyDescriptors(c.prototype)).filter(([n, d]) => typeof d.value === "function" && n !== "constructor" && !n.startsWith("_")).map(([n]) => n));
  assert.deepEqual(all.filter((n) => !ASKED[n] && !HOST.includes(n)), []);
});

for (const [name, make] of Object.entries(DRIVERS)) describe(name, () => {
  const compare = async (one: Secret, two: Secret, names: string[], callers: Actor[], more: typeof ASKED = {}, { fill = async () => {}, only = false }: { fill?: (kb: Akb<any>, i: number) => Promise<void>; /** Ask nothing else, all of which has to be refused. */ only?: boolean } = {}) => {
    const stores = [await store(await make(), one), await store(await make(), two)], differ: string[] = []; let before = 0; for (const [i, kb] of stores.entries()) await fill(kb, i);
    for (const who of callers) for (const [method, asks] of Object.entries(only ? more : { ...ASKED, ...more })) {
      const said: string[][] = [];
      for (const kb of stores) { const out: string[] = [], n = asks(kb, who, names).length; let asked = before; for (let i = 0; i < n; i++) { t = Date.parse("2026-12-02T10:00:00Z") + asked++ * 1000; const on = only || READS.includes(method) || name !== "sqlite" ? kb : await kb.rehearse(), a = await answer(asks(on, who, names)[i]!); if (only) assert.ok((a as object).hasOwnProperty("refused"), `${who.id} ${method} ${i} went through`); out.push(plain(a)); if (on !== kb) await on.close(); } said.push(out); }
      before += said[0]!.length;
      said[0]!.forEach((a, i) => { if (a !== said[1]![i]) differ.push(`${who.id} ${method} ${i}\n--- ${a.slice(0, 1500)}\n--- ${said[1]![i]!.slice(0, 1500)}`); });
    }
    for (const kb of stores) await kb.close();
    assert.equal(differ.length, 0, differ.join("\n\n"));
  };

  test("no answer tells the name of anything hidden, or whether a guess at one is right", async () => {
    const guess = ["old", "since", "plain", "later", "tied", "page", "ruling", "pack", "taste"].flatMap((k) => [`hush.${k}`, `veil.${k}`]);
    await compare({ h: "hush", audience: "board", value: 7, more: 0 }, { h: "veil", audience: "board", value: 7, more: 3 }, guess, CALLERS);
  });

  /** Two stores in which something hidden was erased, named one way in the first and another in the second. */
  const home: Actor = { id: "hope", kind: "human", roles: ["owner"], audience: "internal", spaces: SPACES }, aide: Actor = { ...home, id: "aide", kind: "agent", roles: [] }, bo: Actor = { id: "bo", kind: "agent", audience: "restricted", spaces: SPACES }, mine = { space: "user:42" };
  const own = (key: string, more: object = {}, data: object = {}) => ({ op: "create", ...mine, kind: key.startsWith("o.") ? "diary" : "own", key, title: "Own", data: { value: "v", ...data }, ...more }) as Op;
  const fill = async (kb: Akb<any>, i: number) => {
    const h = ["shy", "coy"][i]!;
    t = Date.parse("2026-12-01T12:00:00Z"); const shut = { audience: "restricted" }, cites = [{ type: "entry" as const, ref: `user:42/${h}.ill@1` }, ...evidence], put = (who: Actor, ...ops: Op[]) => { t += 1000; return kb.submit(who, { reason: "r", evidence: cites, ops }); };
    const names = ["ill", "diary", "past", "part", "sure"].map((k) => `${h}.${k}`), [ill = "", diary = "", past = "", part = "", sure = ""] = names, says = { value: `On {{${diary}}}`, see: [diary] };
    await put(owner, own(ill, shut), own(diary), own(past, shut), own(sure, shut));
    // Every place that can hold a name: evidence, text, a relation, another topic, what is replaced and what is acted on. Published, waiting and turned down.
    await put(owner, own("o.said", { distinct_from: [ill] }, says)); await put(owner, { op: "update", ...mine, key: "o.said", base: 1, set: { data: says } } as Op);
    await put(owner, { ...own("o.next"), op: "supersede", replaces: [{ ...mine, key: past, base: 1 }] } as Op);
    await put(owner, own(part, shut), fact("a.part", 1)); await put(owner, { op: "verify", ...mine, key: sure, base: 1 } as Op, fact("a.sure", 1));
    const policy = (key: string) => ({ op: "create", kind: "policy", key, title: "P", data: { statement: "s" } }) as Op, waits = (key: string) => put(bo, own(key, { distinct_from: [ill] }, says), { op: "update", ...mine, key: "o.said", base: 2, set: { data: { ...says, value: `Now {{${diary}}}` } } } as Op, policy(`p.${key.slice(2)}`));
    assert.equal((await waits("o.wait")).status, "pending"); const no = await waits("o.no"); t += 1000; await kb.review(owner, no.id, "reject", "no");
    await put(owner, { op: "update", ...mine, key: "o.said", base: 2, set: { data: { value: "v", see: null } } } as Op, { op: "update", ...mine, key: diary, base: 1, set: shut } as Op);
    for (const key of names) { t += 1000; assert.equal((await kb.forget(owner, "user:42", key)).erased, 1); }
    const waiting = await kb.pending(home); assert.ok(waiting.some((p) => p.ops.some((o) => o.op === "create" && o.key === "o.wait")), "the rest of it still waits for them");
    for (const who of [home, aide]) assert.doesNotMatch(JSON.stringify([await kb.pending(who), await kb.published(who), await kb.trace(who, "a.part"), await kb.trace(who, "o.said")]), new RegExp(`${h}\\.(ill|diary|past|part|sure)`), who.id);
    // The store came with one that they could read, so that one they hear of.
    const parts = (await kb.published(home)).flatMap((p) => p.ops.flatMap((o) => o.op === "schema" ? [] : [o.key, ...(o.op === "supersede" ? o.replaces.map((r) => r.key) : [])]));
    assert.equal(parts.filter((k) => k === "[erased]").length, 1, "nor is it told that something they could not read was erased");
  };

  test("nor the name of anything hidden that was erased, wherever it still stands", async () => {
    const same = { h: "hush", audience: "board", value: 7, more: 0 }; await compare(same, same, ["ill", "diary"].flatMap((k) => [`shy.${k}`, `coy.${k}`]), [home, aide], {}, { fill });
  });
  test("missing and hidden references are refused in stable key order", async t => {
    const kb = await Akb.open(await make());
    t.after(() => kb.close());
    await kb.submit(owner, { reason: "seed", ops: [fact("z.sealed", 7, { audience: "restricted" })] });
    const keys = ["a.missing", "m.absent", "z.sealed"], head = await kb.head();
    for (const order of [keys, [...keys].reverse()]) {
      const body = order.map(k => `{{${k}}}`).join(" ");
      await assert.rejects(kb.submit(CALLERS[0]!, { reason: "page", evidence, ops: [page("n.page", { body })] }), e => {
        assert.ok(e instanceof AkbError);
        assert.deepEqual(e.all?.map(p => p.message), keys.map(k => `n.page uses {{${k}}}, which has no value now`));
        return true;
      });
    }
    assert.equal(await kb.head(), head);
  });
  test("a refusal lists the same problems whether a guess is right or not, whatever else is wrong", async () => {
    const guess = ["plain", "old"].flatMap((k) => [`hush.${k}`, `veil.${k}`]), source = "document:m", see = (n: string) => [{ body: `T {{${n}}}` }, { depends_on: [n] }, { body: `T {{${n}}}`, depends_on: [n] }, { notes: `T {{${n}}}` }];
    // Each is wrong for every caller: in the change that holds the guess, and in another beside it.
    const within: [more: object, data?: object][] = [[{ audience: "restricted" }], [{ title: "T 2.0" }], [{ title: " " }], [{ kind: "none" }], [{ space: "user:7" }], [{ space: "none:7" }], [{ key: "n.v2" }], [{ valid: { from: "2027-02-01", to: "2027-01-01" } }], [{}, { wrong: 1 }], [{}, { summary: "{{no.such}}" }], [{}, { depends_on: ["n.page", "no.such"] }], [{ audience: "public" }, { summary: "{{a.staff}} {{no.such}}" }]];
    const beside = [fact("n.shut", 1, { audience: "restricted" }), edit("d.guide", 1, { audience: "restricted" }), edit("no.such", 1, { title: "T" }), edit("d.guide", 7, { title: "T" }), fact("a.staff", 1), { op: "retire", key: "a.staff", base: 1 } as Op, fact("n.v2", 1), page("n.open", { body: "{{a.staff}} {{no.such}}" }, { audience: "public" }), fact("n.away", 1, { space: "user:7" })];
    const as = ({ valid, ...o }: any) => ({ ...o, ...valid }), full = (who: Actor, n: string, more: object, data: object = {}) => see(n).map((d) => ({ key: "n.page", kind: "article", title: "Page", audience: who.audience, ...more, data: { body: "B", ...d, ...data } }));
    const together: (typeof ASKED)[string] = (kb, who, names) => names.flatMap((n) => [
      ...within.flatMap(([more, data]) => full(who, n, more, data).flatMap((o) => [() => kb.submit(who, { reason: "r", evidence, ops: [{ op: "create", ...o } as any] }), () => kb.as(who).write(as(o), { source }), () => kb.as(who).learn({ ...o, source } as any)])),
      // Without a source as well.
      ...full(who, n, {}, { summary: "{{no.such}}" }).flatMap((o) => [() => kb.submit(who, { reason: "r", ops: [{ op: "create", ...o } as any] }), () => kb.as(who).write(o as any), () => kb.as(who).learn(o as any)]),
      ...beside.flatMap((b) => [page("n.page", { ...see(n)[2]!, ...see(n)[3]! }, { audience: who.audience }), edit("d.alone", 2, { data: { depends_on: [n] } }), edit(n, 1, { title: "T" }), { ...fact("n.new", 1), op: "supersede", replaces: [{ key: n, base: 1 }] } as Op].map((o) => () => kb.submit(who, { reason: "r", evidence, ops: [o, b] }))),
      ...[{ key: "n.shut", value: 1, audience: "restricted" }, { key: "d.guide@1", audience: "restricted" }, { key: "no.such@1", title: "T" }, { key: "n.v2", value: 1 }].flatMap((b) => [{ key: "n.page", kind: "article", audience: who.audience, data: { ...see(n)[2], ...see(n)[3] } }, { key: `${n}@1`, title: "T" }, { key: "n.new", value: 1, replaces: [`${n}@1`] }].map((o) => () => kb.as(who).write([o, b] as any, { source }))),
    ]);
    await compare({ h: "hush", audience: "board", value: 7, more: 0 }, { h: "veil", audience: "board", value: 7, more: 3 }, guess, [CALLERS[0]!, CALLERS[2]!, CALLERS[3]!], { together }, { only: true });
    await compare({ h: "hush", audience: "restricted", value: 7, more: 0 }, { h: "veil", audience: "restricted", value: 7, more: 0 }, guess, [CALLERS[0]!, CALLERS[3]!], { together }, { only: true });
    // The same of a name that was hidden and is erased, in the space where it stood.
    const gone: (typeof ASKED)[string] = (kb, who, names) => names.flatMap((n) => {
      const says = { value: `T {{${n}}}`, see: [n] }, wrong = own("o.bad", { title: "T 2.0" }), lost = own("o.lost", {}, { value: "{{no.such}}" });
      return [...[own("o.new", { title: "T 2.0" }, says), own("o.new", {}, { ...says, wrong: 1 }), own("o.new", {}, { ...says, value: `{{${n}}} {{no.such}}` })].map((o) => [o]), ...[wrong, lost].flatMap((b) => [own("o.new", { distinct_from: [n] }, says), { op: "update", ...mine, key: "o.said", base: 3, set: { data: says } } as Op, { op: "update", ...mine, key: n, base: 1, set: { title: "T" } } as Op, { op: "retire", ...mine, key: n, base: 1 } as Op, { ...own("o.new"), op: "supersede", replaces: [{ ...mine, key: n, base: 1 }] } as Op].map((o) => [o, b]))].flatMap((ops) => [() => kb.submit(who, { reason: "r", evidence, ops }), () => kb.submit(who, { reason: "r", ops })])
        .concat([{ key: "user:42/o.new", kind: "diary", data: says }, { key: `user:42/${n}@1`, title: "T" }, { key: "user:42/o.new", kind: "own", data: { value: "v" }, replaces: [`user:42/${n}@1`] }].map((o) => () => kb.as(who).write([o, { key: "n.v2", value: 1 }] as any, { source }) as any));
    });
    const same = { h: "hush", audience: "board", value: 7, more: 0 }; await compare(same, same, ["ill", "diary", "past"].flatMap((k) => [`shy.${k}`, `coy.${k}`]), [home, aide], { together, gone }, { fill, only: true });
    // Some fields of a public entry are for staff alone, and so is what a guest may guess at there.
    await compare({ h: "hush", audience: "internal", value: 7, more: 0 }, { h: "veil", audience: "internal", value: 7, more: 0 }, guess, [CALLERS[2]!], { together }, { only: true });
  });

  test("no answer tells who may read what is hidden, or what it says", async () => {
    const key = ["old", "plain", "later", "page"].map((k) => `hush.${k}`);
    await compare({ h: "hush", audience: "board", value: 7, more: 0 }, { h: "hush", audience: "restricted", value: 8, more: 3 }, key, CALLERS, { create: (kb, who) => key.flatMap((k) => [{}, EU].map((at) => () => kb.submit(who, { reason: "r", evidence, ops: [fact(k, 1, { ...at, audience: who.audience })] }))) });
  });
});
