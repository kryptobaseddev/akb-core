// Compile-time checks: each marked line must be an error, or `npm run check` fails.
import { Akb, akbTools, evaluate, exportBundle, openAkb, postgres, type Actor, type AkbAgent, type Driver } from "../src/index.ts";
import * as vendored from "../src/engine-file.ts";
import { akbHttp, akbMcpServer } from "../src/mcp.ts";
import { akbPublic } from "../src/public.ts";
import { akbReview } from "../src/review.ts";
import { insert, type Db } from "../src/sql.ts";
declare const kb: Akb, actor: Actor, db: Db;
export async function typed() {
  const q = await kb.get(actor, "a", { kind: "qa" });
  const s: string = q!.data.answer;
  // @ts-expect-error a qa has no statement
  q!.data.statement;
  await kb.submit(actor, { reason: "r", ops: [{ op: "create", key: "k", kind: "fact", title: "t", data: { value: 1 } }] });
  // @ts-expect-error a fact needs a value
  await kb.submit(actor, { reason: "r", ops: [{ op: "create", key: "k", kind: "fact", title: "t", data: {} }] });
  // @ts-expect-error unknown kind
  await kb.submit(actor, { reason: "r", ops: [{ op: "create", key: "k", kind: "zzz", title: "t", data: {} }] });
  // @ts-expect-error an update must name the revision it was based on
  await kb.submit(actor, { reason: "r", ops: [{ op: "update", key: "k", set: { title: "t" } }] });
  return s;
}

/** Rows are typed by the SQL that asks for them. */
export async function columns() {
  const [e] = await db.all("SELECT seq, hash AS h FROM akb_event WHERE seq>?", [1]);
  const seq: number = e!.seq, h: string = e!.h;
  // @ts-expect-error seq is a number
  const wrong: string = e!.seq;
  // @ts-expect-error the column was not asked for
  e!.at;
  const [typo] = await db.all("SELECT sqe FROM akb_event");
  // @ts-expect-error there is no column sqe
  typo!.sqe;
  const [joined] = await db.all("SELECT r.id, e.key, e.kidn FROM akb_revision r JOIN akb_entry e ON e.id=r.entry_id");
  // @ts-expect-error nor is there a kidn beside columns that exist
  const kind: string = joined!.kidn;
  const [table] = await db.all("SELECT seq FROM akb_evnet");
  // @ts-expect-error there is no table akb_evnet
  table!.seq;
  const [all] = await db.all("SELECT * FROM akb_evnet");
  // @ts-expect-error nor has it any columns
  all!.seq;
  const [left] = await db.all("SELECT p.id, i.identity FROM akb_publication p LEFT JOIN akb_identity i ON i.revision_id=p.revision_id");
  // @ts-expect-error an outer join may find nothing
  const identity: string = left!.identity;
  await insert(db, "akb_cited", { revision_id: "r", at: "t" });
  // @ts-expect-error a misspelled column cannot be written
  await insert(db, "akb_cited", { revison_id: "r", at: "t" });
  // @ts-expect-error at is a text
  await insert(db, "akb_cited", { revision_id: "r", at: 5 });
  return [seq, h, wrong, kind, identity];
}
/** Types that earlier releases generated, with unknown for what a schema leaves open, still work. */
type Earlier = { note: { text: string; more?: unknown; list?: Array<unknown>; map?: Record<string, unknown> } };
export async function earlier(own: Akb<Earlier>) {
  await own.submit(actor, { reason: "r", ops: [{ op: "create", key: "k", kind: "note", title: "t", data: { text: "x", more: 1, list: ["a"], map: { a: 1 } } }] });
  const text: string = (await own.get(actor, "k", { kind: "note" }))!.data.text;
  return text;
}

/** What programs written for 0.8.0 do still compiles: interfaces as kinds, data of any shape, and drivers of their own. */
interface Note { text: string; more?: { deep: number } }
interface Mine { note: Note }
export async function since08(driver: Driver, given: Record<string, unknown>, cells: Record<string, Record<string, string>[]>) {
  const own = await openAkb<Mine>({ db: driver }), same: Akb<Mine> = await Akb.open<Mine>(driver);
  const text: string = (await own.get(actor, "k", { kind: "note" }))!.data.text, agent: AkbAgent<Mine> = same.as(actor);
  await own.submit(actor, { reason: "r", ops: [{ op: "create", key: "k", kind: "note", title: "t", data: { text } }] });
  // @ts-expect-error the kinds are still checked
  await own.submit(actor, { reason: "r", ops: [{ op: "create", key: "k", kind: "note", title: "t", data: { txet: text } }] });
  await kb.submit(actor, { reason: "r", ops: [{ op: "update", key: "k", base: 1, set: { data: given } }] });
  await agent.learn({ key: "k", kind: "note", data: given });
  akbTools(own, actor); akbPublic(own, {}); akbMcpServer(own, actor); akbHttp(own, { authenticate: () => actor }); akbReview(own, { authenticate: () => actor });
  await exportBundle(own, actor, { name: "n", version: "1.0.0" }); await evaluate(own, actor, [{ ask: "q", expect: "k" }]);
  return Akb.restore<Mine>(driver, { tables: cells });
}
/** A host without this package's Zod writes the fields of its kinds as JSON Schema. */
export async function vendoring() {
  const schema = vendored.defineSchema({ name: "lab", version: "1.0.0", extends: "akb-core",
    kinds: { assay: { identity: ["compound"], required: ["compound"], fields: { compound: { type: "string" }, purity: { type: "number", minimum: 0, maximum: 100 } } } } });
  const own = await vendored.Akb.open<vendored.CoreKinds & { assay: { compound: string; purity?: number } }>(vendored.sqlite("lab.db"), { schema });
  return vendored.importRecords(own, actor, "first", [{ id: "1", date: "2024-01-01", sources: [{ type: "document", ref: "Lab book" }],
    entry: { key: "assay.cobalt", kind: "assay", title: "Cobalt salt", data: { compound: "Cobalt salt" } } }]);
}
/** Drivers whose parameters and rows say nothing about what they hold. */
export const plain: Driver = {
  dialect: "postgres", close: async () => {},
  read: (fn) => fn({ all: async (sql: string, params?: unknown[]): Promise<Record<string, any>[]> => [{ sql, params }], script: async () => {} }),
  write: (fn) => fn({ all: async (sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> => [{ sql, params }], script: async () => {} }),
};
export const pooled = postgres({ connect: async () => ({ query: async (sql: string, params?: unknown[]): Promise<{ rows: Record<string, any>[] }> => ({ rows: [{ sql, params }] }), release: () => {} }), end: async () => {} });
