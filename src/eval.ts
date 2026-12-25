import { z } from "zod";
import { importBundle, type Bundle } from "./bundle.ts";
import type { Actor, Akb, Submission } from "./engine.ts";
import { AkbError } from "./util.ts";

const words = (max: number) => z.string().min(1).max(max), keys = z.union([words(200).transform((k) => [k]), z.array(words(200)).min(1)]);
const Case = z.strictObject({
  /** The question, as someone would ask it. */
  ask: words(10_000).optional(),
  also: z.array(words(1000)).max(8).optional(),
  situation: z.record(z.string(), z.unknown()).optional(),
  at: words(40).optional(),
  /** Ask as someone who may read less, such as public. */
  audience: words(100).optional(),
  /** Entries that must be among the first `top` results. One that was replaced counts as its successor. */
  expect: keys.optional(),
  top: z.number().int().min(1).max(100).optional(),
  /** Phrases the prompt block must hold, whatever their case. */
  says: z.array(words(1000)).min(1).optional(),
  /** Entries that must not come back at all. */
  never: keys.optional(),
}).refine((c) => c.ask || c.situation || c.also?.length, "a case needs ask, also or situation").refine((c) => c.expect || c.says || c.never, "a case needs expect, says or never");
const Cases = z.strictObject({ cases: z.array(Case).min(1).max(10_000) });
/** One test question, and what a good answer holds. */
export type EvalCase = z.input<typeof Case>;
type Read = z.output<typeof Case>;

export type EvalResult = {
  case: number; ask: string; ok: boolean;
  /** Where each expected entry came, counting from 1. Null when it was not found. */
  ranks: Record<string, number | null>;
  /** What is wrong, in words. Empty when the case passes. */
  why: string[];
  /** How the case stood before the changes. Left out when they made no difference. */
  before?: { ok: boolean; ranks: Record<string, number | null> };
  /** The change after which a passing case failed, or a failing one passed. */
  broken_by?: string; fixed_by?: string;
};
export type EvalReport = {
  /** Every case passes and every change can be published. */
  ok: boolean;
  passed: number; failed: number; broken: number; fixed: number; passed_before: number;
  /** The changes that were tried, in order. `why` says what stops one from being published. */
  changes: { id: string; reason: string; published: boolean; why?: string }[];
  cases: EvalResult[];
};

/** How many results count as coming back: as many as a prompt block draws on. */
const SHOWN = 12, TOP = 5;
const plain = (s: string) => s.replace(/\s+/g, " ").toLowerCase();

async function ask(kb: Akb<any>, actor: Actor, c: Read, i: number): Promise<EvalResult> {
  const who = c.audience ? { ...actor, audience: c.audience } : actor, top = c.top ?? TOP, how = { also: c.also, situation: c.situation, at: c.at };
  const found = (await kb.search(who, c.ask ?? "", { ...how, limit: Math.max(SHOWN, top) })).map((h) => h.key), why: string[] = [], ranks: EvalResult["ranks"] = {};
  for (const key of c.expect ?? []) {
    const now = await kb.get(who, key, { at: c.at }), at = now ? found.indexOf(now.key) + 1 : 0;
    ranks[key] = at || null;
    if (!now) why.push(`${key} is not there for this reader`);
    else if (!at || at > top) why.push(`${now.key} came ${at ? `number ${at}` : `after the first ${found.length}`}, not in the first ${top}`);
  }
  for (const key of c.never ?? []) if (found.includes(key)) why.push(`${key} came back as number ${found.indexOf(key) + 1}`);
  if (c.says) {
    const text = plain((await kb.context(who, { query: c.ask, ...how })).text);
    // The block holds JSON, where a quote mark is written with a backslash.
    for (const s of c.says) if (!text.includes(plain(JSON.stringify(s).slice(1, -1)))) why.push(`the answer does not say "${s}"`);
  }
  return { case: i + 1, ask: c.ask ?? c.also?.[0] ?? String(c.situation?.task ?? JSON.stringify(c.situation)), ok: !why.length, ranks, why };
}

/**
 * Asks test questions before and after changes that are not published yet, and says which change broke which question.
 * The changes are the ones waiting for review that the caller may see, then any given here: change sets or knowledge sets.
 * They are published only in a copy in memory, so the store itself is never touched.
 */
export async function evaluate(kb: Akb<any>, actor: Actor, cases: EvalCase[], opts: { pending?: boolean; changes?: (Submission<any> | Bundle)[] } = {}): Promise<EvalReport> {
  kb.assertActor(actor);
  const read = Cases.safeParse({ cases });
  if (!read.success) throw new AkbError("INVALID", z.prettifyError(read.error));
  for (const [i, c] of read.data.cases.entries()) if (c.audience && !kb.schema.readable(actor.audience).has(c.audience)) throw new AkbError("DENIED", `case ${i + 1}: ${actor.id} may not read as ${c.audience}`);
  const all = async (on: Akb<any>) => { const out = []; for (const [i, c] of read.data.cases.entries()) out.push(await ask(on, actor, c, i)); return out; };
  const waiting = opts.pending !== false && (await kb.pending(actor)).length > 0;
  const copy = waiting || opts.changes?.length ? await kb.rehearse() : undefined;
  try {
    await copy?.embedPending();
    const before = await all(copy ?? kb), changes: EvalReport["changes"] = [], turned = new Map<number, string>();
    let now = before;
    const attempt = async (id: string, reason: string, publish: () => Promise<void>) => {
      try { await publish(); } catch (e) { if (!(e instanceof AkbError)) throw e; changes.push({ id, reason, published: false, why: `${e.code}: ${e.message}` }); return; }
      changes.push({ id, reason, published: true });
      await copy!.embedPending();
      const next = await all(copy!);
      for (const [i, r] of next.entries()) if (r.ok !== now[i]!.ok) turned.set(i, id);
      now = next;
    };
    if (copy) {
      if (opts.pending !== false) for (const p of await copy.pending(actor)) await attempt(p.id, p.reason, () => copy._publishRehearsal(actor, p.id));
      for (const [i, ch] of (opts.changes ?? []).entries()) {
        const set = "entries" in ch;
        await attempt(`change ${i + 1}`, set ? `Import ${ch.package?.name}` : ch.reason, async () => {
          const r = set ? (await importBundle(copy, actor, ch)).result : await copy.submit(actor, ch);
          if (r?.status === "pending") await copy._publishRehearsal(actor, r.id);
        });
      }
    }
    const results = now.map((r, i): EvalResult => {
      const was = before[i]!, moved = r.ok !== was.ok || Object.keys(r.ranks).some((k) => r.ranks[k] !== was.ranks[k]);
      return { ...r, ...(moved ? { before: { ok: was.ok, ranks: was.ranks } } : {}), ...(r.ok !== was.ok ? { [r.ok ? "fixed_by" : "broken_by"]: turned.get(i) } : {}) };
    });
    const count = (f: (r: EvalResult) => unknown) => results.filter(f).length, failed = count((r) => !r.ok);
    return { ok: !failed && changes.every((c) => c.published), passed: results.length - failed, failed, broken: count((r) => r.broken_by), fixed: count((r) => r.fixed_by), passed_before: before.filter((r) => r.ok).length, changes, cases: results };
  } finally { await copy?.close(); }
}
