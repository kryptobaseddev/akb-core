import { z } from "zod";
import type { Kinds as CoreKinds } from "./core-types.ts";
import { Submitted, type Actor, type Akb, type CreateFields, type Evidence, type SubmitResult } from "./engine.ts";
import { MOST } from "./limits.ts";
import { DEFAULT_AUDIENCE, MAIN } from "./names.ts";
import { checked, JsonObject } from "./schema.ts";
import { AkbError, allOf, canonical, digest, tidy, toTime } from "./util.ts";

/** A source record. List predecessors first and refer to them by original ID. */
export type MigrationRecord<K extends object = CoreKinds> = {
  id: string; date: string; entry: CreateFields<K>; sources: Evidence[]; replaces?: string[];
};

/** Results are in input order. Use undoRun for publications and withdraw for pending proposals. */
export type MigrationReceipt = {
  digest: string; run: string; results: (SubmitResult & { undone?: true })[] | null;
};

const id = z.string().min(1).max(MOST.key).refine(value => !!value.trim());
const Records = z.array(z.strictObject({
  id, date: z.string().max(MOST.time), entry: JsonObject,
  sources: Submitted.shape.evidence.refine(e => e.length > 0, "each record needs a source"),
  replaces: z.array(id).optional(),
})).min(1);

/**
 * Preview an ordered batch in one space. Pass its digest as apply to file all the changes together.
 * Keep the batch name unique and nonpersonal. Exact retries return the original decisions, even after undo.
 */
export async function importRecords<K extends object>(kb: Akb<K>, actor: Actor, batch: string,
  records: MigrationRecord<K>[], opts: { apply?: string } = {}): Promise<MigrationReceipt> {
  kb.assertActor(actor);
  if (actor.kind === "agent") throw new AkbError("DENIED", "only a host or person may import source records");
  const rows = checked(Records, tidy(records)), run = "migration-" + digest([actor.id, checked(id, batch)]);
  const sent = digest({ rows, kind: actor.kind, audience: actor.audience, roles: actor.roles, spaces: actor.spaces });
  const head = await kb.checkpoint(), token = digest({ run, sent, head, schema: kb.schema.digest });
  const prior = new Map<string, { key: string; audience: string }>();
  const subs = rows.map(({ id, date, entry, sources, replaces = [] }, i) => {
    if (prior.has(id)) throw new AkbError("INVALID", "duplicate source record ID");
    const reason = canonical({ id, date, replaces });
    const create = checked(Submitted, { reason, ops: [{ ...entry, op: "create" }] }).ops[0];
    if (create?.op !== "create") throw new AkbError("INVALID", "expected a new entry");
    const space = create.space ?? MAIN, audience = create.audience ?? DEFAULT_AUDIENCE;
    if (space !== (rows[0]?.entry.space ?? MAIN)) throw new AkbError("INVALID", "import each space separately");
    const over = replaces.map(old => {
      const record = prior.get(old);
      if (!record) throw new AkbError("INVALID", "list every replaced record before its successor");
      // A staff reader can see the original IDs in the successor's reason.
      if (!kb.schema.canRead(audience, record.audience)) throw new AkbError("AUDIENCE_LEAK", "the successor would disclose a restricted source ID");
      return { key: record.key, space, base: 1 };
    });
    prior.set(id, { key: create.key, audience });
    create.valid = { from: toTime(date), ...create.valid };
    const change = over.length ? { ...create, op: "supersede", replaces: over } : create;
    return { ops: [change], run, reason, evidence: sources, idempotency_key: `${run}-${i}`, sent };
  });
  // Match the entire ordered batch before returning receipts, including changes made pending or undone since.
  const previous = await kb._sent(actor, subs.map(s => ({ key: s.idempotency_key, sent })));
  if (previous) {
    const results = previous.map(row => {
      if (!row || row.erased) throw new AkbError("CONFLICT", "that batch is incomplete or was erased");
      return { ...row.result, ...row.undone ? { undone: true as const } : {} };
    });
    return { digest: token, run, results };
  }
  if (opts.apply === undefined) {
    const errors = await kb._problems(kb._submitAll(actor, subs, { imported: true }, [], head));
    if (errors.length) throw allOf(errors);
    return { digest: token, run, results: null };
  }
  if (opts.apply !== token) throw new AkbError("CONFLICT", "the import or store changed, preview it again");
  const results = await kb._submitAll(actor, subs, { imported: true }, undefined, head);
  return { digest: token, run, results };
}
