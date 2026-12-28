import { stripped, type Actor, type Akb, type Checkpoint, type ContentOp, type Evidence, type SubmitResult } from "./engine.ts";
import { PAGE } from "./limits.ts";
import { MAIN, around, nameOf, named } from "./names.ts";
import { textsIn, type Json } from "./schema.ts";
import { AkbError, allOf, canonical, sha256, tidy } from "./util.ts";
import { View, refsIn } from "./view.ts";

type Publication = { id: string; at: string; author: string; ops: ContentOp[]; evidence: Evidence[]; reason: string };

/** Conflicting changes stay whole, including the source of each side. Neither store loses its history. */
export type ReconcilePlan = {
  digest: string;
  ready: Publication[];
  conflicts: { reason: "diverged" | "confirmation" | "unresolved" | "no-base"; incoming: Publication | null; local: Publication[] }[];
  already: { incoming: string; local: string; status: SubmitResult["status"] }[];
};

const denied = () => new AkbError("DENIED", "reconciliation requires a host with access to both publication histories");
const moved = () => new AkbError("CONFLICT", "a store or the caller changed since planning, review a fresh plan");
const fingerprint = (value: object) => sha256(canonical(tidy(value)));
const names = (p: Publication) => p.ops.flatMap(o => [o, ...o.op === "supersede" ? o.replaces : []]).map(o => nameOf(o.space ?? MAIN, o.key));

async function branch<K extends object>(kb: Akb<K>, actor: Actor, base: Checkpoint | null) {
  kb.assertActor(actor);
  if (actor.kind === "agent" || !new View(kb.schema).seesAll(actor)) throw denied();
  const head = await kb.checkpoint(), since = base?.seq ?? 0;
  if (base && (!head || await kb.compare(base) !== "held")) throw new AkbError("CONFLICT", "both stores must hold the same saved checkpoint");
  const { problems, unvouched } = await kb.checkIntegrity();
  if (problems.length || unvouched.length) throw new AkbError("BAD_DIGEST", "a store failed its integrity check");
  const count = await kb._reconcileRange(since), changes: Publication[] = [];
  const histories = new Map<string, Map<string, Json[]>>();
  const committed = new Map<ContentOp, Json>();
  let before: number | undefined;
  while (changes.length < count) {
    const page = await kb.published(actor, { before, limit: Math.min(count - changes.length, PAGE.published.most) });
    if (!page.length) throw denied();
    for (const { id, seq, at, author, ops, evidence, reason } of page) {
      if (seq <= since) throw denied();
      const applied = stripped(ops);
      // A publication may have kept references the author could not see in their submitted patch.
      const changed = new Set(applied.filter(o => o.op === "update").map(o => nameOf(o.space ?? MAIN, o.key)));
      for (const op of applied) {
        // Replayed, every period starts at another moment. What clashes is found by name, below.
        if (op.op === "update") delete op.read;
        if (op.op === "verify" || op.op === "retire") continue;
        const space = op.space ?? MAIN, key = nameOf(space, op.key);
        if (!changed.has(key)) continue;
        let history = histories.get(key);
        if (!history) {
          histories.set(key, history = new Map<string, Json[]>());
          for (const row of await kb.history(actor, op.key, { space })) {
            const list = history.get(row.changeset) ?? [];
            list.push(row.data);
            history.set(row.changeset, list);
          }
        }
        const data = history.get(id)?.pop();
        if (!data) throw denied();
        committed.set(op, data);
        if (op.op === "update" && op.set.data) for (const field of Object.keys(op.set.data)) op.set.data[field] = data[field] ?? null;
      }
      changes.push({ id, at, author, ops: applied, evidence, reason });
      before = seq;
    }
  }
  return { head, changes: changes.reverse(), committed };
}

/**
 * Compare two trusted copies from a saved checkpoint. Keep the incoming snapshot immutable.
 * Without that checkpoint every difference is for manual review and apply is refused.
 * Covers published content only. Pending proposals, reports and approvals stay on their own device.
 * Inspect the plan first, then pass its digest as apply to file its safe changes under this caller.
 */
export async function reconcile<K extends object>(target: Akb<K>, incoming: Akb<K>, actor: Actor, base: Checkpoint | null = null,
  opts: { apply?: string } = {}): Promise<{ plan: ReconcilePlan; results: SubmitResult[] }> {
  if (!base && opts.apply !== undefined) throw new AkbError("CONFLICT", "a shared checkpoint is required to apply changes");
  const here = await branch(target, actor, base), there = await branch(incoming, actor, base);
  if (target.schema.digest !== incoming.schema.digest) throw new AkbError("SCHEMA_DRIFT", "reconcile the schemas first");
  const local = new Map(here.changes.map(p => [p.id, p])), fresh: Publication[] = [], blocked = new Map<string, Publication[]>();
  const common = new Map<string, Publication>();
  const plan: ReconcilePlan = { digest: "", ready: [], conflicts: [], already: [] };
  const receipt = (p: Publication) => ({ key: "reconcile-" + sha256(p.id), sent: fingerprint(p) });
  for (const p of there.changes) {
    // The saved checkpoint may be older than the fork, or this publication may already have been imported.
    const shared = local.get(p.id);
    if (shared && fingerprint(shared) === fingerprint(p)) {
      if (!base) for (const key of names(p)) common.set(key, p);
      local.delete(p.id); continue;
    }
    const prior = base && (await target._sent(actor, [receipt(p)]))?.[0];
    if (!prior) { fresh.push(p); continue; }
    const { id, status } = prior.result;
    if (status === "published") local.delete(id);
    else for (const key of names(p)) blocked.set(key, []);
    plan.already.push({ incoming: p.id, local: id, status });
  }
  // Never attach an incoming reference or citation to the other device's version of the same name.
  const relations = new Set([...target.schema.kinds.values()].flatMap(k => Object.keys(k.relations)));
  for (const p of local.values()) for (const name of names(p)) blocked.set(name, [...blocked.get(name) ?? [], p]);
  for (const p of fresh) {
    if (!base) {
      const sides = [...new Set(names(p).flatMap(k => blocked.get(k) ?? common.get(k) ?? []))];
      plan.conflicts.push({ reason: "no-base", incoming: p, local: sides });
      for (const side of sides) local.delete(side.id);
      continue;
    }
    const keys = names(p), needs = p.ops.flatMap(o => {
      // Check dependencies inherited by the revision without adding unchanged fields to its patch.
      const data = there.committed.get(o) ?? ("data" in o ? o.data : undefined);
      return [...refsIn(data), ...Object.keys(data ?? {}).filter(f => relations.has(f)).flatMap(f => textsIn(data?.[f]))]
        .flatMap(k => around(o.space ?? MAIN).map(s => nameOf(s, k)));
    });
    for (const e of p.evidence) {
      const n = e.type === "entry" && named(e.ref);
      if (n) needs.push(nameOf(n.space, n.key));
    }
    // A confirmation would otherwise be attributed to the importer, who never made it.
    const confirm = p.ops.some(o => o.op === "verify"), overlaps = [...keys, ...needs].filter(k => blocked.has(k));
    if (!confirm && !overlaps.length) plan.ready.push(p);
    else {
      const conflicts = [...new Set(overlaps.flatMap(k => blocked.get(k) ?? []))];
      plan.conflicts.push({ reason: confirm ? "confirmation" : conflicts.length ? "diverged" : "unresolved", incoming: p, local: conflicts });
      for (const key of keys) blocked.set(key, conflicts);
    }
  }
  // A local-only name could equally be a deletion on the other device.
  if (!base) for (const p of local.values()) for (const side of new Set(names(p).map(k => common.get(k) ?? null)))
    plan.conflicts.push({ reason: "no-base", incoming: side, local: [p] });
  if ((await target.checkpoint())?.hash !== here.head?.hash || (await incoming.checkpoint())?.hash !== there.head?.hash) throw moved();
  plan.digest = fingerprint({ base, actor, target: here.head, incoming: there.head, plan });
  if (opts.apply !== undefined && opts.apply !== plan.digest) throw moved();
  const changes = plan.ready.map(p => {
    const { key, sent } = receipt(p);
    return { ops: p.ops, reason: p.reason, evidence: p.evidence, idempotency_key: key, sent };
  });
  if (!changes.length) return { plan, results: [] };
  if (opts.apply === undefined) {
    const errors = await target._problems(target._submitAll(actor, changes, { imported: true }, [], here.head));
    if (errors.length) throw allOf(errors);
    return { plan, results: [] };
  }
  return { plan, results: await target._submitAll(actor, changes, { imported: true }, undefined, here.head) };
}
