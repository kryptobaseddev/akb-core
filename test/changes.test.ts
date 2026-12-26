// "Changed" means that a read shows this caller something else than it did, text or marks. Random histories check it both ways,
// against nothing but `read`: whatever differs is told, and what is told differs. AKB_SEEDS=500 looks further.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Akb, AkbError, sqlite, type Actor, type Entry, type Op } from "../src/index.ts";
import { View } from "../src/view.ts";
import { DRIVERS } from "./drivers.ts";

const DAY = 86_400_000, SEEDS = Number(process.env.AKB_SEEDS ?? 6), spaces = ["market:eu", "main"];
const owner: Actor = { id: "olga", kind: "human", roles: ["owner"], audience: "restricted", spaces };
const callers: Actor[] = [owner, { id: "bot", kind: "agent", audience: "internal" }, { id: "eu", kind: "agent", audience: "internal", spaces }, { id: "site", kind: "agent", audience: "public" }];
const keys = ["f.a", "f.b", "f.c", "q.a", "q.b", "g.a"], names = [...keys, ...keys.map((k) => `market:eu/${k}`)];
const iso = (t: number) => new Date(t).toISOString();

/** What an entry says, as a line of text. */
const bodyOf = (e: Entry | null) => e && (e.kind === "fact" ? `${e.data.value} kg` : String(e.data.answer ?? e.data.body));
async function history(seed: number, kb: Akb, clock: { now: number }) {
  let state = seed * 7919;
  const rnd = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648, pick = <T>(l: readonly T[]) => l[Math.floor(rnd() * l.length)]!, day = (n: number) => iso(Math.floor(clock.now / DAY) * DAY + n * DAY);
  const start = clock.now, dates = Array.from({ length: 30 }, (_, i) => iso(start + i * 9 * DAY + DAY / 2)), signals: string[] = [], sent: string[] = [], log: string[] = [];
  /** All that this caller can read, now and on later dates. The clock stands still meanwhile. What came and went between two looks is no news, so a name that ended counts as one that leads nowhere. */
  const look = async (who: Actor) => {
    const a = kb.as(who), all = new Map<string, { text: string; body: string | null; cited?: string; cites: string[]; later: (string | null)[] }>();
    for (const n of names) if (!n.includes("/") || who.spaces) { const [space, key] = n.includes("/") ? n.split("/") as [string, string] : ["main", n], e = await kb.get(who, key, { spaces: [space] }); all.set(n, { text: (await a.read([n], { spaces: [space] })).replace(/ ended on \d.*/, ": nothing by that name."), body: bodyOf(e), cited: e?.citation, cites: e?.citations ?? [], later: await Promise.all(dates.map(async (at) => at > iso(clock.now) ? (await kb.get(who, key, { spaces: [space], at }))?.citation ?? null : null)) }); }
    return { at: iso(clock.now), number: (await a.changes(0)).split("#").at(-1)!, all };
  };
  const seen: Map<Actor, Awaited<ReturnType<typeof look>>>[] = [];
  for (let i = 0; i < 26; i++) {
    clock.now += 1000;
    const key = pick(keys), space = pick(["main", "market:eu"]), at = { key, space }, kind = key[0]!, r = rnd();
    const data = () => kind === "f" ? { value: Math.floor(rnd() * 50), unit: "kg", ...(rnd() < 0.3 ? { depends_on: [pick(["f.a", "f.b"])] } : {}) } : kind === "q" ? { question: `Q ${key} ${space}?`, answer: `A${Math.floor(rnd() * 9)} {{${pick(["f.a", "f.b", "f.c"])}}}` } : { body: `B${Math.floor(rnd() * 99)}`, depends_on: [pick(["f.a", "f.b", "f.c"])], ...(rnd() < 0.5 ? { part_of: [pick(["q.a", "q.b"])] } : {}) };
    const go = async (what: string, run: () => Promise<unknown>) => { try { await run(); log.push(`${iso(clock.now).slice(0, 10)} ${what} ${space}/${key}`); } catch (e) { if (!(e instanceof AkbError)) throw e; } };
    const op = (what: string, o: object) => go(what, async () => { sent.push((await kb.submit(owner, { ops: [{ ...at, ...o } as Op], reason: "r" })).id); });
    const revs = await kb.history(owner, key, { space }), base = revs.find((x) => x.live)?.rev, from = day(1 + Math.floor(rnd() * 60)), to = iso(Date.parse(from) + DAY * Math.ceil(rnd() * 30));
    const whole = () => ({ kind: { f: "fact", q: "qa", g: "article" }[kind], title: `${key} ${space}`, audience: pick(["public", "internal", "internal", "restricted"]), data: data() });
    if (base === undefined) {
      const other = pick(keys.filter((k) => k[0] === kind && k !== key)), theirs = other && rnd() < 0.3 ? (await kb.history(owner, other, { space })).find((x) => x.live)?.rev : undefined;
      if (theirs) await op(`replace ${other}`, { op: "supersede", ...whole(), replaces: [{ space, key: other, base: theirs }] }); else await op("create", { op: "create", ...whole() });
    } else if (r < 0.28) await op("update", { op: "update", base, set: { data: data() } });
    else if (r < 0.38) await op(`plan ${from}`, { op: "update", base, set: { data: data() }, valid: { from } });
    else if (r < 0.46) await op(`temporary to ${to}`, { op: "update", base, set: { data: data() }, valid: { from: day(0), to }, override: true });
    else if (r < 0.5) await op(`between ${from} ${to}`, { op: "update", base, set: { data: data() }, valid: { from, to } });
    else if (r < 0.56) await op("retire", { op: "retire", base, ...(rnd() < 0.6 ? { from } : {}) });
    else if (r < 0.64) await op("verify", { op: "verify", base });
    else if (r < 0.7) await op("audience", { op: "update", base, set: { audience: pick(["public", "internal", "restricted"]) } });
    else if (r < 0.84) await go("report", async () => { signals.push(await kb.signal(pick(callers), { kind: pick(["wrong", "unclear"]), ...at, note: "n" })); });
    else if (r < 0.9 && signals.length) await go("close", () => kb.closeSignal(owner, pick(signals)));
    else if (sent.length) await go("undo", () => kb.undo(owner, pick(sent), "u"));
    if (rnd() < 0.5) clock.now += Math.floor(rnd() * (rnd() < 0.1 ? 150 : 6) * DAY);
    if (i % 3 === 2 || i === 25) { const s = new Map(); for (const who of callers) s.set(who, await look(who)); seen.push(s); }
  }
  let compared = 0;
  const last = seen.at(-1)!, shut = new Map<Actor, Set<string>>();
  // What this caller may not read today is not told of, whatever they could read then. Its history is empty too.
  for (const who of callers) { const set = new Set<string>(); shut.set(who, set); for (const space of who.spaces ?? ["main"]) for (const key of keys) if (!(await kb.history(who, key, { space })).length) set.add(space === "main" ? key : `${space}/${key}`); }
  for (const [step, then] of seen.entries()) for (const who of callers) {
    const was = then.get(who)!, is = last.get(who)!, a = kb.as(who);
    for (const [by, since] of [["number", was.number], ["time", was.at]] as const) {
      const everything = await kb.changes(who, { since: by === "number" ? Number(since) : since, limit: 1000 }), listed = await a.changes(since, { limit: 1000 });
      for (const [name, { text, later, body, cites }] of is.all) {
        const old = was.all.get(name)!, [space, key] = name.includes("/") ? name.split("/") as [string, string] : ["main", name], said = await a.changes(since, { prefix: name, spaces: [space], limit: 1000 });
        const plan = later.some((c, i) => dates[i]! > is.at && c !== old.later[i]), closed = !!old.cited && shut.get(who)!.has(old.cited.replace(/@\d+$/, "")), differs = text !== old.text, why = () => `seed ${seed}, ${who.id}, ${name}, since ${by} ${since} (look ${step})\nwas ${old.text}\nis  ${text}\nsaid ${said}\n${log.join("\n")}`;
        compared++;
        if (closed) assert.ok(everything.changes.every((c) => c.before?.citation !== old.cited), `told of what is closed: ${why()}`);
        else if (differs || plan) assert.doesNotMatch(said, /^No entry changes or reports to show/, `not told: ${why()}`);
        // What it says now is spelled out, and not only that something about it changed.
        if (differs && body !== null && body !== old.body) { assert.ok(said.includes(body), `new text left out: ${why()}`); if (text.includes(`${name}@`) && !text.includes("replaces")) assert.ok(listed.includes(body), `only named: ${why()}\nin ${listed}`); }
        // "Current" is said, and a check passed, only where whoever cites it then would read the same now.
        if (old.cited && by === "number") {
          const again = await a.read([old.cited]), ok = (cites: string[]) => kb.check(who, { citations: cites, reference: "r" }).then((r) => r.ok);
          if (/^Still current|still stands, but/.test(again) || await ok([old.cited]) || await ok(old.cites)) assert.equal(body, old.body, `called current: ${again}\n${why()}`);
          // Unless a fact in it has gone, for them: whoever cites the version may have seen its value, and there is nothing to cite beside it.
          if (cites.length && !body?.includes("[unavailable]")) assert.ok(await ok(cites), `what was just read does not pass: ${why()}`);
        }
        // Asked without a name, it is in the list unless reading the name shows another entry.
        if (differs && !closed && text.includes(`${name}@`) && !text.includes("replaces")) assert.ok(everything.changes.some((c) => c.space === space && c.key === key), `not in the list: ${why()}`);
        // A number does not say when the caller looked, so only a time can show that nothing is told twice.
        if (by === "time" && !differs && !plan) assert.ok(everything.changes.every((c) => c.space !== space || c.key !== key || (c.what === "scheduled" && (c.from! < was.at || c.from! > dates.at(-1)!))), `told for nothing: ${why()}`);
        const told = by === "time" && everything.changes.find((c) => c.space === space && c.key === key && c.what !== "scheduled");
        if (told) assert.ok(differs, `no different: ${why()}`);
      }
      if (who.id === "site") assert.doesNotMatch(JSON.stringify(everything), /"audience":"(?:internal|restricted)"/, "nothing beyond the caller's audience");
    }
  }
  return compared;
}

for (const [name, open] of Object.entries(DRIVERS)) describe(`changes tell what a read shows on ${name}`, () => {
  test("over random histories", async () => {
    // Every history is a store of its own. On Postgres that takes a second, so there it is a few of them.
    for (let seed = 1; seed <= (name.startsWith("postgres") && !process.env.AKB_SEEDS ? 2 : SEEDS); seed++) {
      const clock = { now: Date.parse("2026-06-01T00:00:00Z") }, db = await open(), kb = await Akb.open(db, { clock: () => new Date(clock.now) });
      assert.ok(await history(seed, kb, clock) > 500);
      // The indexes that find what to compare are kept up with each change, and must be those of a copy loaded fresh.
      const fresh = await Akb.open(db, { clock: () => new Date(clock.now) }), { head } = await kb.changes(owner, { since: 0 });
      for (const since of Array.from({ length: head }, (_, i) => i)) assert.deepEqual(await kb.changes(owner, { since, limit: 1000 }), await fresh.changes(owner, { since, limit: 1000 }), `seed ${seed}, since ${since}`);
      await kb.close();
    }
  });
  test("the cost of catching up grows with what changed, not with what there is", async () => {
    const clock = { now: Date.parse("2026-06-01T00:00:00Z") }, kb = await Akb.open(await open(), { clock: () => new Date(clock.now += 1000) }), name = (i: number) => String.fromCharCode(97 + i % 26, 97 + Math.floor(i / 26));
    await kb.submit(owner, { reason: "r", ops: Array.from({ length: 300 }, (_, i): Op => i % 2 ? { op: "create", kind: "qa", key: `q.${name(i)}`, title: `Q ${name(i)}`, data: { question: `What of ${name(i)}?`, answer: `It is {{f.${name(i - 1)}}}` } } : { op: "create", kind: "fact", key: `f.${name(i)}`, title: `F ${name(i)}`, data: { value: i, unit: "kg" } }) });
    const head = await kb.head(); await kb.submit(owner, { reason: "r", ops: [{ op: "update", key: "f.aa", base: 1, set: { data: { value: 7 } } }] }); await kb.search(owner, "warm"); await kb.changes(owner, { since: head });
    const { needs, inForce } = View.prototype; let looked = 0;
    View.prototype.needs = function (...a) { looked++; return needs.apply(this, a); }; View.prototype.inForce = function (...a) { looked++; return inForce.apply(this, a); };
    try { assert.deepEqual((await kb.changes(owner, { since: head })).changes.map((c) => c.key), ["f.aa", "q.ba"]); } finally { Object.assign(View.prototype, { needs, inForce }); }
    assert.ok(looked < 100, `looked ${looked} times`); await kb.close();
  });
});
