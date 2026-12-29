import { loadIndex, lookup, saveIndex, type SearchIndex } from "./search-index.ts";
export type { SearchIndex } from "./search-index.ts";
import { sqlite } from "./driver.ts";
import type { Driver, Sql, SqlValue } from "./driver.ts";
import { AkbAgent } from "./agent.ts";
import { Passages, amount, cost, related, tame, tellingOf } from "./brief.ts";
import { COLUMNS, ddl, FORMAT, TABLE_NAMES, type EventDetails, type Tables } from "./ddl.ts";
import { Kernel, topicOf, versionIn } from "./kernel.ts";
import { AnyJson, PAST_CORES, SchemaFile, checked, Schema, textsIn, type ActorKind, type CompiledKind, type Json, type JsonValue, type OpName } from "./schema.ts";
import type { Kinds as CoreKinds } from "./core-types.ts";
import { SituationShape, wordsOf, type Situation } from "./triggers.ts";
import { AkbError, MAX_TIME, MIN_TIME, allOf, canonical, errorOf, hidden, must, partOf, readJson, revisionText, salt, sha256, spaceOf, tidy, toTime, unread, uuidv7 } from "./util.ts";
import { z } from "zod";
import { ALIKE, BRIEF, ENDING_DAYS, LACKS_NAMED, LATEST, LIKENESS_PARTS, MOST, PAGE, PART, UNUSED_DAYS, count } from "./limits.ts";
import { CALLERS, DEFAULT_AUDIENCE, ERASED, ERASED_KEY, EVIDENCE, HELD_UNSEEN, KEY, LAYERS, MAIN, MARKLIKE, OVERRIDE, PUBLIC, REF, REPORTS, SALT_ITEM, STANDING, UNAVAILABLE, UNNAMED, UNSEEN, around, cite, erasedKey, holding, keyOf, named, nameOf, typeOf, unseen, type Caller, type Decision, type EvidenceType, type Layer, type ReportKind, type Status } from "./names.ts";
import { began, entryLeft, erasable, filedRow, packageRow, recheck, reportRow, reviewRow, setLeft, whyRow, wronglyErased, type Logged, type OlderCover } from "./recheck.ts";
import { highest, insert, marks, parsed, rows, stored, tally, typed, type Db, type RowOf } from "./sql.ts";
import { Snapshot, View, addDays, chunks, claimOf, cutoff, ends, identityOf, loadEntries, loadFlags, mapStrings, mayEnter, mayKnow, pack, placesIn, referencesOf, refsIn, snippet, strings, type Ahead, type Found, type Held } from "./view.ts";

/** Who is calling. The host builds this from a login or key; it is never read from a tool argument. */
export type Actor = {
  id: string; kind: ActorKind; roles?: string[];
  /** Highest audience this caller may read. */
  audience: string;
  /** Spaces this caller may use, most specific first: ["user:42", MAIN]. `type:*` allows any of a type. */
  spaces?: string[];
};
export type Evidence = { type: EvidenceType; ref: string; quote?: string };
export type Period = { from?: string; to?: string };
/** The kinds a program works with, and what an entry of each holds. Types made by earlier releases say `unknown` for what a schema leaves open, and they still fit. */
export type KindMap = Record<string, Loose>;
/** What an entry holds, before its schema has checked it. */
export type Loose = { [field: string]: unknown };

type Common = { space?: string; key: string; valid?: Period; override?: boolean };
export type CreateFields<K extends object = CoreKinds> = { [N in keyof K & string]: Common & {
  kind: N; title: string; audience?: string; tags?: string[]; pinned?: boolean; data: K[N];
  /** Keys of existing entries that read alike but are about something else. Kept on record with the change. */
  distinct_from?: string[];
} }[keyof K & string];
export type Op<K extends object = CoreKinds, D = Loose> =
  | ({ op: "create" } & CreateFields<K>)
  | ({ op: "supersede"; replaces: { space?: string; key: string; base: number }[] } & CreateFields<K>)
  | ({ op: "update"; base: number; /** `valid` of the entry as it was read. Refuses the edit when that has changed: ending an entry makes no revision, so `base` cannot tell. */ read?: { from: string | null; to: string | null }; correct?: boolean; distinct_from?: string[]; set: { title?: string; audience?: string; tags?: string[]; pinned?: boolean; data?: D } } & Common)
  | { op: "retire"; space?: string; key: string; base: number; from?: string }
  | { op: "verify"; space?: string; key: string; base: number };
export type Submission<K extends object = CoreKinds> = { ops: Op<K>[]; reason: string; evidence?: Evidence[]; run?: string; idempotency_key?: string };
/** A change set of any kinds, not checked yet. */
export type Proposed = Omit<Submission, "ops"> & { ops: readonly object[] };
/** `status` is published or pending, unless this repeats an earlier submission: then it says what became of that. */
export type SubmitResult = { id: string; status: Status; seq: number | null; reviews_needed: number; review_by: string[]; citations: string[];
  /** This was sent before, under the same idempotency_key. Nothing was done now. */
  repeated?: true;
  /** Existing entries that read like what was just written. Worth a look: one topic should have one home. */
  may_compete?: Lookalike[] };
/** The last event of a store at some moment. */
export type Checkpoint = { seq: number; hash: string; at: string };
export type Lookalike = { wrote: string; existing: string; title: string; score: number };

export type Entry<D = Json> = {
  citation: string; space: string; key: string; kind: string; rev: number; title: string; audience: string; tags: string[]; pinned: boolean;
  data: D; valid: { from: string | null; to: string | null }; override: boolean;
  trust: "human" | "machine"; stale: boolean; verified_at: string;
  /** Set when the requested key was replaced and this is its successor. */
  redirected_from?: string;
  /** This entry plus every fact embedded in it. Cite all of these. */
  citations: string[];
  /** A fact embedded in the text is gone, or is not for this reader. The text says [unavailable] there. */
  unresolved?: true;
  /** Why to look twice before relying on it, in a few words each: temporary, from and until, overdue, reported, basis changed. "returns.window reported wrong" is about a fact the text shows. */
  marks?: string[];
  /** Problems someone reported since this was last written or confirmed: wrong, outdated, conflict or unclear. */
  flagged?: string[];
  /** What this rests on (`depends_on`) that changed after this was last confirmed. Read those before trusting it. */
  basis_changed?: string[];
  /** Something it rests on is gone, or is not for this reader. */
  basis_missing?: true;
};
/** One thing that is different from before. `before` and `after` are null when nothing applied. So is `before` of something `changed` when all that differs is something it showed and that the caller may no longer read. What became of an entry that was closed to them is not told. */
export type Change = { what: "new" | "changed" | "ended" | "scheduled"; space: string; key: string; before: Entry | null; after: Entry | null; /** For `scheduled`: from when it will be different, or was all along if that is in the past. The same version before and after: it no longer stops then. */ from?: string; /** Only what it shows or rests on changed: these, which are in the same list. */ because?: string[] };
/** What a read shows, for telling whether it shows something else. Left out is what it does not: when an entry was last confirmed, and its dates, which are marks where they matter. */
const seenAs = (e: Entry | null) => { if (!e) return ""; const { verified_at, valid, ...rest } = e; return canonical(rest); };
/** Only what it says, without its marks. */
const textOf = (e: Entry | null) => e && canonical([e.title, e.data]);
/** The same without its end, for a change that a planned version tells of already. */
const endless = (e: Entry): Entry => { const { marks, ...rest } = e, left = marks?.filter((m) => m !== ends(e.valid.to)); return left?.length ? { ...rest, marks: left } : rest; };
/** A fact that an entry shows and that says something else than it did, as this caller is shown it. Null where it shows nothing. */
export type Moved = { name: string; was: string | null; now: string | null; cited: string | null };
/** A report made or closed since on something this caller finds no entry for. On an entry it is a mark, and so a change of that entry. */
export type Reported = { what: "reported" | "settled"; /** Empty for a gap. */ name: string; space: string; key: string | null; kind: ReportKind; by: string; at: string; note: string };
/** Where the version in force comes from, and what has happened to it since. */
export type Trace = {
  citation: string; at: string; author: string | null; approved_by: string[]; reason: string | null;
  /** Null when this reader may not see them all. */
  sources: Evidence[] | null;
  confirmed: { by: string; kind: string; at: string }[];
  /** What rests on it, or belongs to it. */
  used_by: string[];
  /** What embeds its value, and so follows it. */
  shown_in: string[];
  /** Open reports about it. What they say is someone's claim, not knowledge. */
  reports: { kind: string; by: string; at: string; note: string }[];
};
export type ReadOptions = { spaces?: string[]; at?: string; known?: number | string; raw?: boolean };
export type SearchHit = { citation: string; space: string; key: string; kind: string; title: string; snippet: string; trust: string; stale: boolean; score: number;
  /** As on an entry. */
  marks?: string[];
  /** Which parts of the entry's trigger fitted the situation, such as "command gh pr merge". */
  matched?: string[] };
/** What `ask` words for an agent. */
type Match = { entry: Entry; ahead: Ahead[]; why: "pinned" | "match" | "basis"; score: number };
/** Turns text into vectors. `use` tells a question from an entry, for models that treat them differently. */
export type Embedder = { model: string; embed(texts: string[], use?: "question" | "entry"): Promise<number[][]> };
export type OpenOptions = {
  schema?: SchemaFile;
  /** Adopt `schema` if the database holds a different one. Without it, a mismatch stops startup. */
  migrate?: boolean;
  clock?: () => Date;
  embedder?: Embedder;
  /** Confirms a piece of evidence exists, e.g. that a ticket id is real. */
  checkEvidence?: (e: Evidence, actor: Actor) => Promise<boolean>;
  /** Postgres only: how old, in milliseconds, an answer from memory may be before asking the database for news. Default 0, always current. */
  maxStaleMs?: number;
};

type Ctx = { db: Db; schema: Schema; now: string; /** Periods this change put in force and took out again. Nobody ever saw them, so the states in the log do not tell of them. */ empty?: number;
  /** What `#lives` read for one submission, so deciding, comparing and publishing share it. `#put` and `#cut` drop what they change. */ lives?: Map<string, Promise<Live[]>>;
  /** Why a submission is refused, so far, and the keys of its changes that were left out for that. Nothing is said of what only follows from their absence. */ wrong?: AkbError[]; without?: Set<string>;
  /** For each change, the revision whose text the caller made it from, where it was worked out here. Never kept. */ built?: (number | undefined)[] };
/** A change to an entry of any kind the schema knows. */
export type ContentOp = Op<Record<string, Json>, Json>;
/** What `forget` did. */
export type Erased = {
  erased: number;
  /** Keys in the same space whose text, history or proposals still hold the erased name. An edit leaves it in their history: to be rid of it, erase them too. */
  still_in: string[];
  /** Always the same words, there whenever the caller does not see everything. It does not mean that something is hidden. */
  note?: string;
};
type SchemaOp = { op: "schema"; base: string; digest: string; schema: SchemaFile };
/** A change as it is kept. */
export type StoredOp = ContentOp | SchemaOp;
// A program's own kinds exist only in its types. These two lines are where they are put on and taken off; what is stored is checked against the schema.
/** @internal */
export const stripped = (ops: readonly object[]) => ops as ContentOp[];
const dressed = <K extends object>(ops: readonly object[]) => ops as Op<K>[];
type EntryRow = Tables["akb_entry"];
type RevisionRow = Tables["akb_revision"];
type ChangeRow = Tables["akb_changeset"];
type PublicationRow = Tables["akb_publication"];
/** As much of an entry as most work needs. */
type EntryName = Pick<EntryRow, "id" | "space" | "key" | "kind">;
/** A revision while it is published: from when (pf) to when (pt), and in which layer (pl). */
type Live = RevisionRow & { pid: string; pl: Layer; pf: string; pt: string };
/** An entry with who may read what is in force or to come, or its last version when there is nothing. */
type Standing = { e: EntryRow; lives: Pick<Live, "pl" | "pf" | "pt" | "audience">[]; last: { audience: string }[] };
/** A version that an edit builds on or could bring back, with the time it was for. */
type Reached = { rev: number; from: string | null; to: string | null };
/** What deciding on versions needs to know of each. */
type Span = Pick<Live, "id" | "rev" | "pl" | "pf" | "pt">;
/** A version as a reviewer reads it. */
export type Version = { title: string; audience: string; tags: string[]; pinned: boolean; data: Json };
/** One part of a change beside what it builds on. `stale` names the versions it was written for that are no longer the ones it would touch. */
export type Grounds = { kind: string; before: Version | null; after: Version | null; stale: { key: string; base: number; now: number }[] };
type Stretch = [from: string, to: string];
/** The parts of a change that say what it touches. */
type Touch = Extract<ContentOp, { op: "update" | "retire" | "verify" }> | { op: "supersede"; from: string; to: string };
type Need = { reviews: number; by: string[] };
export type InternalOptions = { package?: string; /** A package that no longer locks its entries, but once did. */ from?: string; imported?: boolean; /** Keys a package says come from elsewhere. */ needs?: string[]; /** What the author may read, so a later refusal names nothing else. */ author?: { audience: string; spaces?: string[] }; salt?: string;
  /** A salted hash of what the caller sent, which is not what was made of it: sent again, it would be worked out against a newer state. */ sent?: string };
/** A change set sent under an idempotency_key: the key, and what the caller sent. @internal */
export type Sending = { key: string; sent: string };
/** What became of an earlier sending. @internal */
export type Sent = { result: SubmitResult; undone: boolean; erased: boolean; ops: ContentOp[] };
/** Tells whether everyone who will read a message may see an entry it names. */
type See = (space: string, audience: string) => boolean;
/** What a change may do to entries that rest on others. */
type Ground = {
  seq: number; line: ReturnType<typeof answering>;
  /** Entries whose own words or dates it set, by id. */
  own: Set<string>;
  /** Who named what it takes away, as things stood before. */
  naming: { user: string; key: string; on: Held }[];
  /** Ties that are refused already, as "id key". */
  told?: Set<string>;
  /** Ties the caller wrote, as "id key". */
  fresh: Set<string>;
  /** Keys a package says come from elsewhere. */
  needs?: string[]; undo?: boolean;
  /** The rules before this change, when it changes them. A tie that was only a link then may break nothing now. */
  was?: Schema;
};
/** What a change to an entry builds on and touches. Policy, the read guard and publishing all work from this one answer. */
type Reach<L extends Span = Live> = {
  /** The version whose content an update edits. */
  content?: L;
  /** The periods the new version takes. */
  pieces: Stretch[];
  /** Published versions that lose some of their time. */
  cut: L[];
  /** Standing versions a temporary one hides. */
  under: L[];
  /** What an edit of an entry that has ended can bring back, the newest text first: the edit names the one it means. */
  back: L[];
};

const text = (max: number) => z.string().max(max), keyed = { space: text(MOST.key).optional(), key: text(MOST.key) }, revision = z.number().int().min(0).max(LATEST), time = text(MOST.time).optional();
const Valid = z.strictObject({ from: time, to: time }).optional();
const Data = z.record(z.string(), AnyJson).refine((d) => JSON.stringify(d).length <= MOST.data, `is over ${MOST.data.toLocaleString("en")} characters; split it into several entries`);
const Tags = z.array(text(MOST.name)).max(MOST.tags), Others = z.array(text(MOST.distinctName)).max(MOST.distinctFrom).optional();
const made = { ...keyed, valid: Valid, override: z.boolean().optional(), kind: text(MOST.name), title: text(MOST.title), audience: text(MOST.name).optional(), tags: Tags.optional(), pinned: z.boolean().optional(), data: Data, distinct_from: Others };
/** The only changes anyone can submit. Checked here because hosts and files bypass the tools' own checks. */
const Changes = z.array(z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("create"), ...made }),
  z.strictObject({ op: z.literal("supersede"), ...made, replaces: z.array(z.strictObject({ ...keyed, base: revision })).min(1) }),
  z.strictObject({ op: z.literal("update"), ...keyed, valid: Valid, override: z.boolean().optional(), base: revision, read: z.strictObject({ from: text(MOST.time).nullable(), to: text(MOST.time).nullable() }).optional(), correct: z.boolean().optional(), distinct_from: Others,
    set: z.strictObject({ title: text(MOST.title).optional(), audience: text(MOST.name).optional(), tags: Tags.optional(), pinned: z.boolean().optional(), data: Data.optional() }) }),
  z.strictObject({ op: z.literal("retire"), ...keyed, base: revision, from: time }),
  z.strictObject({ op: z.literal("verify"), ...keyed, base: revision }),
])).min(1, "a change set needs at least one change");
/** A change set as a host or a file gives it. */
export const Submitted = z.object({ ops: Changes, reason: text(MOST.reason).refine((r) => !!r.trim(), "say why: reason is required"), run: text(MOST.key).optional(), idempotency_key: text(MOST.key).optional(),
  evidence: z.array(z.strictObject({ type: z.enum(EVIDENCE), ref: text(MOST.evidenceRef).min(1), quote: text(MOST.quote).optional() })).max(MOST.evidence).nullish().transform((e) => e ?? []) });
const Signal = z.object({ kind: z.enum(REPORTS), note: text(MOST.note).min(1), key: text(MOST.key).nullish(), space: text(MOST.key).nullish() });
const some = (n: number, each: number) => z.array(text(each)).max(n).optional();
const Wordings = some(MOST.wordings, MOST.wording);
/** Salted, and the salt goes when the text is erased, so the hash that stays in the log cannot be used to guess it. */
const contentHash = (s: string, sub: { ops: StoredOp[]; reason: string; evidence: Evidence[] }) => sha256(s + canonical({ ops: sub.ops, reason: sub.reason, evidence: sub.evidence }));
/** Ends a trial that found nothing wrong. */
const NOTHING_WRONG = new AkbError("INVALID", "a trial files nothing");
/** Refuses a change. A submission goes on, so that it can name all its problems at once; everything else stops here. */
function refuse(c: Ctx, e: AkbError) {
  if (!c.wrong) throw e;
  if (!strings(e.detail).some((s) => c.without?.has(keyOf(s)))) c.wrong.push(e);
}
/** Does one part of a submission. Where that cannot be done, the part is left out and the rest goes on. */
async function attempt<T>(c: Ctx, key: string | undefined, work: () => T | Promise<T>): Promise<T | undefined> {
  try { return await work(); }
  catch (e) { if (!c.wrong || !(e instanceof AkbError)) throw e; c.wrong.push(e); if (key !== undefined) c.without?.add(key); return undefined; }
}
/** Fields given replace those held; null removes one. */
const patch = (held: Json, set: Json = {}): Json => Object.fromEntries(Object.entries({ ...held, ...set }).filter(([, v]) => v !== null));
const stateHash = (e: Pick<EntryRow, "space" | "key" | "kind" | "managed_by">, successor: string | null, secret: string, pubs: Pick<PublicationRow, "layer" | "valid_from" | "valid_to" | "revision_id">[]) =>
  // A list of plain text is its own canonical form.
  sha256(secret + JSON.stringify([e.space, e.key, e.kind, e.managed_by, successor, pubs.map((p) => `${p.layer} ${p.valid_from} ${p.valid_to} ${p.revision_id}`).sort()]));
/** Likeness as people read it. */
const rounded = (score: number) => Math.round(score * LIKENESS_PARTS) / LIKENESS_PARTS;
/** Is something published for the whole of this stretch? */
const layerOf = (o: { override?: boolean }): Layer => o.override ? OVERRIDE : STANDING;
const holds = (live: Pick<Span, "pf" | "pt">[], [from, to]: Stretch) => { let t = from; for (const p of live) if (p.pf <= t && t < p.pt) t = p.pt; return t >= to; };
/** What is left of these versions once a stretch of one layer is cleared, or of both. */
const cleared = <L extends Span>(live: L[], [a, b]: Stretch, layer?: Layer): L[] => live.flatMap((p) => (layer !== undefined && p.pl !== layer) || p.pf >= b || p.pt <= a ? [p] : [...(p.pf < a ? [{ ...p, pt: a }] : []), ...(b < p.pt ? [{ ...p, pf: b }] : [])]);
/** The caller must have read what it changes. Naming the newest version always does; so does naming the only one touched. Gives the version it should have read, or undefined when it did. */
function overtaken(op: Touch, base: number, s: { max: number; live: Set<number> }, reach: Reach<Span>): number | undefined {
  const top = s.live.size ? Math.max(...s.live) : s.max, meets = [...new Set([...(reach.content ? [reach.content] : []), ...reach.cut].map((p) => p.rev))].filter((r) => r <= s.max);
  const read = op.op === "verify" ? reach.cut.length > 0 : base === top || (meets.every((r) => r === base) && (meets.length > 0 || s.live.has(base)));
  return read ? undefined : op.op !== "verify" && meets.length === 1 ? meets[0] ?? top : top;
}
/** The refusal of a change whose base has been overtaken. `told` is the newest version that whoever hears it may read. Where they named that one already, there is no other to name, and what gets them on is a change to the time of one version. */
const outdated = (name: string, told: number, base: number) => new AkbError("STALE_BASE", told === base ? `${name} no longer applies for the time this change was based on; read it again and redo the change, or limit the change to the time of one version, with from and to` : `${name} is at revision ${told}, not ${base}; read it again and redo the change`, { current: told });
/** Said with every answer of `undoRun`, so its silence about what the caller may not see misleads nobody. */
export const UNDO_RUN_NOTE = "Undoes the changes in this run that you may see in full. Others are neither undone nor listed, so this cannot confirm that the whole run is undone. To be sure, use access to every audience and space.";
/** Refuses text that holds a mark, for wherever a mark means nothing. */
const unmarked = (...said: (JsonValue | undefined)[]) => { if (said.flatMap(strings).some((s) => s.search(UNSEEN) >= 0)) throw unread(); };
const sameSending = (old: ChangeRow, sent: string) => { const { salt = "", sent: was } = parsed(old.options); return was === sha256(salt + sent); };
const reused = (id: string) => new AkbError("IDEMPOTENCY_CONFLICT", "that idempotency_key was used for a different change", { id });
const again = (old: ChangeRow): SubmitResult => ({ id: old.id, status: old.status, seq: old.published_seq, reviews_needed: old.reviews_needed, review_by: parsed(old.review_by), citations: [], repeated: true });

/** Who changed something and why is for staff. Public readers get the versions themselves. */
const isStaff = (schema: Schema, actor: Actor) => schema.audiences().includes(DEFAULT_AUDIENCE) ? schema.canRead(actor.audience, DEFAULT_AUDIENCE) : schema.readable(actor.audience).size === schema.audiences().length;
/** Public callers are strangers to each other: none reads who reported something, or in what words. */
const mayQuote = (schema: Schema, actor: Actor, by: string) => by === actor.id || isStaff(schema, actor);
/** Where a check that found nothing wrong got to. */
type Proof = { seq: number; hash: string; others: number };
type Copy = { snap?: Snapshot; loading?: { turn: { started: boolean }; done: Promise<Snapshot> } };

export class Akb<K extends object = CoreKinds> {
  #driver: Driver; #schema!: Schema; #clock: () => Date; #opts: OpenOptions;
  /** The copy that answers reads, and one with every version that has ended, made when someone first searches the past. */
  #copies: { now: Copy; past: Copy } = { now: {}, past: {} }; #coldReads = 0; #wrote = 0; #deaf = false; #rehearsal = false; #proven: Proof | undefined;
  /** The schema last read, by the digest it was stored under. A newer core changes the digest worked out here, not the one stored. */
  #held: { stored: string; schema: Schema } | undefined;
  private constructor(driver: Driver, opts: OpenOptions) { this.#driver = driver; this.#opts = opts; this.#clock = opts.clock ?? (() => new Date()); }

  static async open<K extends object = CoreKinds>(driver: Driver, opts: OpenOptions = {}): Promise<Akb<K>> {
    const kb = new Akb<K>(driver, opts);
    // On Postgres, to_regclass could answer from a cache that predates the wait for the lock.
    const there = async (db: Sql) => (await db.all(driver.dialect === "sqlite" ? "SELECT 1 FROM sqlite_master WHERE name='akb_schema'" : "SELECT 1 FROM pg_class WHERE relname='akb_schema' AND pg_table_is_visible(oid)")).length > 0;
    // One transaction, checked again under its lock: two processes may start at once, and either may die halfway.
    if (!(await driver.read(there))) await driver.write(async (db) => {
      if (await there(db)) return;
      kb.#schema = new Schema(opts.schema); unmarked(canonical(kb.#schema.source));
      await create(db, driver.dialect);
      await kb.#saveSchema(typed(db), kb.#schema, kb.#now());
    });
    {
      const format = await driver.read(async (db) => (await typed(db).all("SELECT format FROM akb_meta"))[0]?.format).catch(() => 1);
      if (format !== FORMAT) throw new AkbError("STORE_FORMAT", `this store has format ${format} and this version of akb-core reads format ${FORMAT}; write it out with akb dump from the version that made it, then akb restore here`, { format });
      // The number alone would let a store from an unreleased build open and then fail at its first read.
      const have = new Set((await driver.read((db) => db.all(driver.dialect === "sqlite" ? "SELECT m.name AS t, c.name AS c FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type='table'" : "SELECT c.relname AS t, a.attname AS c FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.relname LIKE 'akb%' AND pg_table_is_visible(c.oid) AND a.attnum>0 AND NOT a.attisdropped"))).map((r) => `${r.t}.${r.c}`));
      const lacks = [...COLUMNS].flatMap(([t, list]) => list.map((c) => `${t}.${c}`)).filter((c) => !have.has(c));
      if (lacks.length) throw new AkbError("STORE_FORMAT", `this store says it has format ${format} but was made by a build that was never released: it lacks ${lacks.slice(0, LACKS_NAMED).join(", ")}; write it out with akb dump from that build, then akb restore here`, { format, lacks });
      kb.#schema = await driver.read((db) => kb.#loadSchema(typed(db)));
      if (opts.schema) {
        // Adopting it is refused below if it gives too much away or has a space that no entry could use. A store that has it already still opens.
        const want = new Schema(opts.schema, true);
        if (want.digest !== kb.#schema.digest) {
          if (!opts.migrate) throw new AkbError("SCHEMA_DRIFT", `the database uses ${kb.#schema.source.name}@${kb.#schema.source.version}, the code expects ${want.source.name}@${want.source.version}`);
          const r = await kb.setSchema({ id: "akb-migrate", kind: "system", audience: must(kb.#schema.audiences()[0], "the audiences") }, opts.schema, { reason: `Adopt ${want.source.name} ${want.source.version}` });
          if (r.status !== "published") throw new AkbError("SCHEMA_DRIFT", `the new schema needs ${r.reviews_needed} approval(s) before this code can run on this database`, { changeset: r.id, review_by: r.review_by });
        }
      }
    }
    return kb;
  }
  get schema(): Schema { return this.#schema; }
  get dialect() { return this.#driver.dialect; }
  /** The same knowledge base through one caller's eyes, with shortcuts an agent can use directly. */
  as(actor: Actor): AkbAgent<K> { this.assertActor(actor); return new AkbAgent(this, actor); }
  /** Refuses anything that is not a complete caller, so a mistake in the host's login code cannot pass for one. */
  assertActor(a: unknown): asserts a is Actor {
    const x: { [F in keyof Actor]?: unknown } = a && typeof a === "object" ? a : {}, strings = (l: unknown) => l === undefined || (Array.isArray(l) && l.every((s: unknown) => typeof s === "string"));
    if (typeof x.id !== "string" || !x.id || x.id.includes("\0") || !x.id.isWellFormed() || !CALLERS.some((c) => c === x.kind) || typeof x.audience !== "string" || !this.schema.audiences().includes(x.audience) || !strings(x.roles) || !strings(x.spaces))
      throw new AkbError("DENIED", `the host did not say who is calling; an actor needs an id, a kind and an audience of ${this.schema.audiences().join(", ")}`);
  }
  close() { this.#saved = null; return this.#driver.close(); }

  // ---------------------------------------------------------------- plumbing
  #now() { return this.#clock().toISOString(); }
  async #saveSchema(db: Db, schema: Schema, at: string) {
    await insert(db, "akb_schema", { seq: await highest(db, "akb_schema", "seq") + 1, digest: schema.digest, body: stored(schema.source), at });
  }
  async #loadSchema(db: Db): Promise<Schema> {
    const r = must((await db.all("SELECT seq, digest FROM akb_schema ORDER BY seq DESC LIMIT 1"))[0], "the schema"), held = this.#held;
    if (held?.stored === r.digest) return held.schema;
    // A store without a schema of its own follows the core, as one that extends it does.
    const schema = PAST_CORES.has(r.digest) ? new Schema() : new Schema(parsed(must((await db.all("SELECT body FROM akb_schema WHERE seq=?", [r.seq]))[0], "the schema").body), true);
    // It stays open and is read as the core allows, so that it can be corrected here.
    if (schema.narrowed) process.emitWarning(`the schema in this store, ${schema.source.name}@${schema.source.version}, gives too much away, and that part is not followed. ${schema.narrowed}. Correct this in the project's schema file, or in the set that brings it, and adopt it with setSchema, migrate: true or akb schema apply`, "AkbWarning");
    this.#held = { stored: r.digest, schema };
    return schema;
  }
  // Another process may have changed the schema, so each transaction starts from the stored one.
  async #write<T>(fn: (c: Ctx) => Promise<T>) {
    const r = await this.#driver.write(async (raw) => { const db = typed(raw); this.#schema = await this.#loadSchema(db); return fn({ db, schema: this.#schema, now: this.#now() }); });
    this.#wrote = Date.now(); // a caller always sees its own writes
    return r;
  }
  #read<T>(fn: (c: Ctx) => Promise<T>) { return this.#driver.read(async (raw) => { const db = typed(raw); this.#schema = await this.#loadSchema(db); return fn({ db, schema: this.#schema, now: this.#now() }); }); }

  async #event(c: Ctx, actor: { id: string; kind: string }, action: string, objectId: string | null, details: EventDetails): Promise<number> {
    const [last] = await c.db.all("SELECT seq, hash FROM akb_event ORDER BY seq DESC LIMIT 1");
    // The schema a store starts with comes without an event, so the first one speaks for it.
    if (!last) details = { ...details, began: began(must((await c.db.all("SELECT * FROM akb_schema ORDER BY seq LIMIT 1"))[0], "the schema")) };
    const seq = (last?.seq ?? 0) + 1, prev = last?.hash ?? "", d = stored(details, canonical(details));
    const hash = sha256(prev + canonical({ seq, at: c.now, actor: actor.id, kind: actor.kind, action, object: objectId, details: d }));
    await insert(c.db, "akb_event", { seq, at: c.now, actor_id: actor.id, actor_kind: actor.kind, action, object_id: objectId, details: d, prev_hash: prev, hash });
    return seq;
  }
  async #nextSeq(c: Ctx) { return await highest(c.db, "akb_event", "seq") + 1; }

  // ---------------------------------------------------------------- the copy in memory
  /** The current state, in memory. SQLite says without a query whether anything was committed; Postgres is asked for its last change number. */
  async #view(which: "now" | "past" = "now"): Promise<Snapshot> {
    const copy = this.#copies[which], s = copy.snap, version = this.#driver.version;
    if (s && !s.kernel.dead && !s.due(this.#now()) && (version ? version() === s.version : s.checked > this.#wrote && Date.now() - s.checked < (this.#opts.maxStaleMs ?? 0))) return s;
    // Callers that arrive before a load begins share it. One already running may have missed the caller's own write.
    if (copy.loading && !copy.loading.turn.started) return copy.loading.done;
    const before = copy.loading?.done.catch(() => {}), turn = { started: false };
    const done: Promise<Snapshot> = (async () => {
      await before;
      try {
        return await this.#driver.read((db) => { turn.started = true; return this.#sync(typed(db), which); });
      } finally { if (copy.loading?.turn === turn) copy.loading = undefined; }
    })();
    copy.loading = { turn, done };
    return done;
  }
  /** The copy that can answer for a moment, with that moment and the present as times. */
  async #moment(when?: string): Promise<{ v: Snapshot; at: string; now: string }> {
    const asked = when ? toTime(when) : undefined, v = await this.#view(asked !== undefined && asked < cutoff(this.#now()) ? "past" : "now"), now = this.#now(), at = asked ?? now;
    // Also when the clock was set back.
    return { v: at < v.floor ? await this.#view("past") : v, at, now };
  }
  /** Brings the copy up to date inside a transaction. What a write sees is not committed yet, so then readers must look again. */
  async #sync(db: Db, which: "now" | "past" = "now", writing = false): Promise<Snapshot> {
    const version = writing ? NaN : this.#driver.version?.() ?? 0, checked = writing ? 0 : Date.now();
    const copy = this.#copies[which], now = this.#now();
    let s = copy.snap;
    if (!s || s.kernel.dead || s.worn || !(await s.follow(db, now))) {
      this.#schema = await this.#loadSchema(db);
      s = await Snapshot.load(db, this.#schema, now, which === "past", this.#opts.embedder?.model);
      if (!copy.snap || copy.snap.kernel.dead || s.seq >= copy.snap.seq) copy.snap = s;
    }
    s.version = version; s.checked = checked;
    return s;
  }
  /** Loads the copy now instead of on the second read. Worth calling when a server starts. */
  async warm(): Promise<{ entries: number; head: number }> { const s = await this.#view(); return { entries: s.byId.size, head: s.head }; }
  /** Just enough of the state after change `seq` to read some entries at a moment or later: those, what replaced them, and what they embed or name. */
  async #slice(c: Ctx, spaces: string[], keys: string[], seq: number, at: string, ids: string[] = []): Promise<View> {
    const v = new View(c.schema), asked = new Set<string>();
    const byKey = async (where: string[], list: string[]) => {
      const news = list.filter((k) => !asked.has(`${where} ${k}`));
      for (const k of news) asked.add(`${where} ${k}`);
      const found: string[] = [];
      for (const part of chunks(news)) for (const r of await c.db.all(`SELECT id FROM akb_entry WHERE space IN (${marks(where.length)}) AND key IN (${marks(part.length)})`, [...where, ...part])) found.push(r.id);
      return found;
    };
    if (keys.length) ids = [...ids, ...await byKey(spaces, keys)];
    const read = new Set(ids);
    while (ids.length) {
      const next: string[] = [];
      for (const e of await loadEntries(c.db, seq, { ids }, at)) {
        v.put(e);
        for (const h of e.heirs) next.push(h.id);
        next.push(...await byKey(around(e.space), [...new Set(e.periods.flatMap((p) => [...p.rev.refs, ...v.related(c.schema.kind(e.kind), p.rev.data)]))]));
      }
      ids = [...new Set(next)].filter((id) => !v.byId.has(id));
    }
    // And the facts they show, whose warnings are theirs too.
    for (const id of read) for (const e of [v.byId.get(id) ?? []].flat()) { for (const h of e.heirs) read.add(h.id); for (const k of e.periods.flatMap((p) => p.rev.refs)) for (const s of around(e.space)) read.add(v.find(s, k)?.id ?? id); }
    await v.recall(c.db, [...read].flatMap((id) => v.byId.get(id) ?? []));
    v.flags = await loadFlags(c.db, [...new Set([...v.byId.values()].map((e) => e.key))], seq === LATEST ? undefined : await this.#reportsSince(c, seq));
    // Who may read the past is a matter of today.
    if (seq !== LATEST) v.today = { view: new View(c.schema, await loadEntries(c.db, LATEST, { ids: [...v.byId.keys()] }, c.now)), now: c.now };
    return v;
  }
  /** The state a read asks for: the one in memory, or one rebuilt from history. */
  async #state(actor: Actor, opts: ReadOptions): Promise<{ v: View; spaces: string[]; at: string; now: string }> {
    if (opts.known === undefined) { const m = await this.#moment(opts.at); return { ...m, spaces: this.#lookIn(actor, m.v.schema, opts.spaces) }; }
    const now = this.#now(), at = opts.at ? toTime(opts.at) : now, { known } = opts;
    return this.#read(async (c) => {
      const { seq, now: then } = await this.#asOf(c, known), spaces = this.#lookIn(actor, c.schema, opts.spaces), pick = { spaces: [...new Set([...spaces, MAIN])] }, v = new View(c.schema, await loadEntries(c.db, seq, pick, at));
      v.flags = await loadFlags(c.db, undefined, await this.#reportsSince(c, seq));
      v.today = { view: new View(c.schema, await loadEntries(c.db, LATEST, pick, now)), now };
      await v.recall(c.db, [...v.byId.values()]);
      return { v, spaces, at, now: then };
    });
  }

  #may(actor: Pick<Actor, "spaces">, schema: Schema, space: string): boolean { return mayEnter(schema, actor, space); }
  /** @internal */
  _may(actor: Actor, space: string): boolean { return this.#may(actor, this.#schema, space); }
  /** @internal The marks a caller reads in a version for facts it may not know by name, and how each reads to them. */
  async _marks(actor: Actor, space: string, key: string, rev: number): Promise<Map<string, string>> {
    return this.#read(async (c) => {
      const r = await this.#version(c, actor, space, key, rev), out = new Map<string, string>(), all = r ? placesIn(r.data) : [], near = await this.#slice(c, around(space), [...new Set(all)], LATEST, c.now);
      for (const [i, k] of all.entries()) if (!near.named(actor, space, k, c.now)) { const f = near.seen(actor, around(space), k, c.now); out.set(unseen(cite(space, key, rev), i + 1), f ? amount(f.period.rev.data) : UNAVAILABLE); }
      return out;
    });
  }
  /** @internal The fields that say the same in two versions. Compared by what is stored, since marks differ from one version to the next. */
  async _same(actor: Actor, space: string, key: string, one: number, two: number): Promise<string[]> {
    return this.#read(async (c) => {
      const [a, b] = [await this.#version(c, actor, space, key, one), await this.#version(c, actor, space, key, two)];
      return a && b ? Object.keys(a.data).filter((f) => !c.schema.kind(a.kind).relations[f] && canonical(a.data[f] ?? null) === canonical(b.data[f] ?? null)) : [];
    });
  }
  /** One version with the names in it, in the fields this caller may read. */
  async #version(c: Ctx, actor: Pick<Actor, "audience" | "spaces">, space: string, key: string, rev: number): Promise<{ kind: string; data: Json } | undefined> {
    const [r] = await c.db.all("SELECT r.data, r.audience, e.kind FROM akb_revision r JOIN akb_entry e ON e.id=r.entry_id WHERE e.space=? AND e.key=? AND r.rev=?", [space, key, rev]);
    return r && this.#may(actor, c.schema, space) && c.schema.canRead(actor.audience, r.audience) ? { kind: r.kind, data: new View(c.schema).visible(c.schema.kind(r.kind), parsed(r.data), r.audience, actor.audience) } : undefined;
  }
  #allowed(actor: Actor, schema: Schema, space: string) {
    if (!this.#may(actor, schema, space)) throw new AkbError("DENIED", `${actor.id} has no access to ${space}`);
  }
  #lookIn(actor: Actor, schema: Schema, opts?: string[]): string[] {
    const own = (actor.spaces ?? [MAIN]).filter((s) => !s.endsWith(":*"));
    const list = [...new Set(opts ?? own)];
    for (const s of list) this.#allowed(actor, schema, s);
    // Specific spaces answer first; main is the fallback.
    return list.sort((a, b) => Number(a === MAIN) - Number(b === MAIN));
  }
  #entry(c: Ctx, space: string, key: string) { return c.db.all("SELECT * FROM akb_entry WHERE space=? AND key=?", [space, key]).then((r) => r[0]); }
  async #inForce(c: Ctx, entryId: string, at: string, seq: number): Promise<(RevisionRow & { pf: string; pt: string }) | undefined> {
    return (await c.db.all(`SELECT r.*, p.valid_from AS pf, p.valid_to AS pt FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id
      WHERE p.entry_id=? AND p.published_seq<=? AND (p.retired_seq IS NULL OR p.retired_seq>?) AND p.valid_from<=? AND ?<p.valid_to
      ORDER BY p.layer DESC LIMIT 1`, [entryId, seq, seq, at, at]))[0];
  }
  /** Finds the version in force, following supersession when the old key has nothing. */
  async #resolve(c: Ctx, spaces: string[], key: string, at: string, seq: number): Promise<{ entry: EntryRow; rev: RevisionRow & { pf: string; pt: string } } | undefined> {
    for (const space of spaces) {
      let entry = await this.#entry(c, space, key);
      while (entry) {
        const rev = await this.#inForce(c, entry.id, at, seq);
        if (rev) return { entry, rev };
        entry = await this.#next(c, entry.id, seq);
      }
    }
    return undefined;
  }
  /** What replaced an entry, as of change `seq`. */
  async #next(c: Ctx, id: string, seq = LATEST): Promise<EntryRow | undefined> {
    return (await c.db.all("SELECT e.* FROM akb_successor s JOIN akb_entry e ON e.id=s.successor_id WHERE s.entry_id=? AND s.published_seq<=? AND (s.retired_seq IS NULL OR s.retired_seq>?)", [id, seq, seq]))[0];
  }
  /** The last change a read with `known` knows of, and the latest moment at which that was all there was to know. */
  async #asOf(c: Ctx, known: number | string): Promise<{ seq: number; now: string }> {
    const seq = await this.#seqAt(c, known), until = typeof known === "string" ? toTime(known) : (await c.db.all("SELECT at FROM akb_event WHERE seq>? ORDER BY seq LIMIT 1", [seq]))[0]?.at ?? c.now;
    return { seq, now: until < c.now ? until : c.now };
  }
  /** The reports made and settled after change `seq`, by id, and all of them as they stand. */
  async #reportsSince(c: Ctx, seq: number) {
    // The log knows a report by its hash, and one from before release 0.8.1 by its id.
    // One may be settled and count again, so the first thing that happened to it tells how it stood before.
    const first = new Map<string, string>(), opened = new Set<string>(), closed = new Set<string>(), signals = [];
    for (const e of await c.db.all("SELECT action, object_id, details FROM akb_event WHERE seq>? AND action IN ('signal.opened','signal.closed') ORDER BY seq", [seq])) { const h = parsed(e.details).row ?? e.object_id; if (h && !first.has(h)) first.set(h, e.action); }
    if (first.size) for (const s of await c.db.all("SELECT * FROM akb_signal ORDER BY id")) {
      const was = first.get(reportRow(s) ?? s.id);
      if (was) { (was === "signal.opened" ? opened : closed).add(s.id); signals.push(s); }
    }
    return { opened, closed, signals };
  }
  async #seqAt(c: Ctx, known?: number | string): Promise<number> {
    if (known === undefined) return LATEST;
    if (typeof known === "number") { if (!Number.isSafeInteger(known)) throw new AkbError("INVALID", "known is a change number or a time"); return Math.min(known, LATEST); }
    return highest(c.db, "akb_event", "seq", "at<=?", [toTime(known)]);
  }

  // ---------------------------------------------------------------- reading
  /** The version in force for a business date (`at`), as the knowledge base stood at `known`. */
  get<N extends keyof K & string>(actor: Actor, key: string, opts: ReadOptions & { kind?: N } = {}): Promise<Entry<K[N]> | null> { return this._get(actor, key, opts) as Promise<Entry<K[N]> | null>; }
  /** @internal The same, of whatever kind it turns out to be. */
  async _get(actor: Actor, key: string, opts: ReadOptions & { kind?: string } = {}): Promise<Entry | null> { return (await this._look(actor, key, opts)).entry; }
  /** @internal The same, and with `ahead` also what will be found there later. */
  async _look(actor: Actor, key: string, opts: ReadOptions & { kind?: string; ahead?: boolean }): Promise<{ entry: Entry | null; ahead: Ahead[] }> {
    let now = this.#now(), at = opts.at ? toTime(opts.at) : now;
    if (!KEY.test(key)) return { entry: null, ahead: [] };
    // A script that reads once should not load everything, so the first read goes to the database.
    // So does one about the past, unless a copy that knows it is there already.
    const { snap } = this.#copies.now, direct = opts.known !== undefined || (!snap && this.#coldReads++ < 1) || (!this.#copies.past.snap && (at < cutoff(now) || (!!snap && at < snap.floor)));
    let v: View, spaces: string[];
    if (direct) [v, spaces, now] = await this.#read(async (c) => { const s = this.#lookIn(actor, c.schema, opts.spaces), then = opts.known === undefined ? { seq: LATEST, now } : await this.#asOf(c, opts.known); return [await this.#slice(c, s, [key], then.seq, at), s, then.now] as const; });
    else { ({ v, at, now } = await this.#moment(opts.at)); spaces = this.#lookIn(actor, v.schema, opts.spaces); }
    const found = v.seen(actor, spaces, key, at, now), ahead = opts.ahead ? v.ahead(actor, spaces, key, at, now) : [];
    // Same answer for missing and forbidden, so a caller cannot probe for hidden keys.
    if (!found || (opts.kind && found.entry.kind !== opts.kind)) return { entry: null, ahead };
    return { entry: v.present(actor, found, key, { at, now, raw: opts.raw }), ahead };
  }
  /** @internal When a name under which this caller finds nothing stopped applying, if they could read what it said last. */
  async _endedAt(actor: Actor, key: string, opts: ReadOptions): Promise<string | undefined> {
    return this.#read(async (c) => { const spaces = this.#lookIn(actor, c.schema, opts.spaces), at = opts.at ? toTime(opts.at) : c.now; return (await this.#slice(c, spaces, [key], await this.#seqAt(c, opts.known), at)).ended(actor, spaces, key, at, c.now); });
  }
  /** The number of the last change to what the knowledge base says. Use it as a cache key. */
  async head(): Promise<number> { return (await this.#view()).head; }

  async list(actor: Actor, opts: ReadOptions & { kind?: string; prefix?: string; tag?: string; limit?: number; /** For reading page by page, in key order: the last key of the page before, or "" to start. */ after?: string } = {}): Promise<{ citation: string; key: string; space: string; kind: string; title: string; /** As on an entry. */ marks?: string[] }[]> {
    const { v, spaces, at, now } = await this.#state(actor, opts), out = [], limit = count(opts.limit, PAGE.list);
    // Each space is in key order, but several together are not until they are sorted.
    const mixed = opts.after !== undefined && spaces.length > 1;
    for (const found of v.each(actor, spaces, at, now, opts.prefix, opts.after)) {
      const { entry: e, period: { rev } } = found;
      if (out.length >= limit && !mixed) break;
      if (opts.kind && e.kind !== opts.kind || opts.tag && !rev.tags.includes(opts.tag)) continue;
      const { marks } = v.warnings(actor, found, { at, now });
      out.push({ citation: cite(e.space, e.key, rev.rev), key: e.key, space: e.space, kind: e.kind, title: rev.title, ...(marks.length ? { marks } : {}) });
    }
    return mixed ? out.sort((a, b) => (a.key < b.key ? -1 : 1)).slice(0, limit) : out;
  }

  #indexSpaces(c: Ctx, actor: Actor) {
    const spaces = this.#lookIn(actor, c.schema);
    return !spaces.length || spaces.length > PART.ids || spaces.some(s => c.schema.erasable(s)) ? null : spaces;
  }

  /** Make a private, disposable search index for a short-lived reader. Null when search needs the full view. */
  async searchIndex(actor: Actor): Promise<SearchIndex | null> {
    return this.#read(async c => {
      const spaces = this.#indexSpaces(c, actor);
      if (this.#opts.embedder || !spaces) return null;
      const [head] = await c.db.all("SELECT seq, hash FROM akb_event ORDER BY seq DESC LIMIT 1");
      const v = new View(c.schema, await loadEntries(c.db, LATEST, { spaces }, cutoff(c.now)));
      return saveIndex(v, actor, spaces, c.now, head?.hash ?? "");
    });
  }

  #saved: ReturnType<typeof loadIndex> = null;
  async #indexed(actor: Actor, query: string, index: SearchIndex, limit: number, spaceFirst: boolean) {
    return this.#read(async c => {
      const spaces = this.#indexSpaces(c, actor);
      if (!spaces) return undefined;
      const [head] = await c.db.all("SELECT seq, hash FROM akb_event ORDER BY seq DESC LIMIT 1");
      this.#saved = loadIndex(index, actor, c.schema.digest, head?.hash ?? "", c.now, this.#saved);
      if (!this.#saved) return null;
      const hits = lookup(this.#saved, query, limit, spaceFirst);
      if (!hits.length) return [];
      const v = await this.#slice(c, spaces, hits.map(h => h.key), LATEST, c.now), out: SearchHit[] = [];
      for (const h of hits) {
        const found = v.seen(actor, spaces, h.key, c.now);
        if (!found || found.entry.key !== h.key || found.entry.space !== spaces[h.space]) return null;
        out.push(v.hit(actor, found, { at: c.now, now: c.now }, h.score));
      }
      return out;
    });
  }

  /**
   * Keyword, typo and (if an embedder is set) meaning search, over versions in force only. `also` holds other ways the
   * entry might be worded. Whoever asks is usually a language model, and its rewordings find what one phrasing misses.
   * Only a trusted host may observe the saved index outcome. Keep it separate from options forwarded by readers.
   */
  async search(actor: Actor, query: string, opts: { index?: SearchIndex | null; /** Group by the caller’s space order, main last, before limiting results. */ spaceFirst?: boolean; spaces?: string[]; kind?: string; at?: string; limit?: number; /** Up to eight other wordings: a likely title, technical terms, the cause or the fix. */ also?: string[]; /** What the caller is doing. Entries whose trigger fits it are found even without a query. */ situation?: Situation } = {},
    onIndex?: (status: "used" | "bypassed" | "rejected") => void): Promise<SearchHit[]> {
    const situation = checked(SituationShape.optional(), opts.situation, "situation"), also = checked(Wordings, opts.also, "also"), vectors = await this.#meanings([query || situation?.task || "", ...also ?? []]);
    const indexed = opts.index && !this.#opts.embedder && !opts.spaces && !opts.at && !opts.kind && !also?.length && !situation && count(opts.limit, PAGE.search) <= PART.ids
      ? await this.#indexed(actor, query, opts.index, count(opts.limit, PAGE.search), !!opts.spaceFirst) : undefined;
    let hits = indexed;
    if (!hits) {
      const { v, at, now } = await this.#moment(opts.at);
      hits = v.search(actor, this.#lookIn(actor, v.schema, opts.spaces), query, { now, at, kind: opts.kind, limit: opts.limit, also, vectors, situation, spaceFirst: opts.spaceFirst, prefixes: true });
    }
    if (onIndex) {
      try { await onIndex(indexed ? "used" : indexed === null ? "rejected" : "bypassed"); }
      catch { /* A failed diagnostic cannot discard results. */ }
    }
    return hits;
  }
  /** Vectors for a question and its other wordings. A model that fails costs the meaning, never the answer. */
  async #meanings(texts: string[]): Promise<Float32Array[] | undefined> {
    const em = this.#opts.embedder, said = texts.filter((t) => /[\p{L}\p{N}]/u.test(t));
    if (!em || !said.length) return undefined;
    try { return (await em.embed(said, "question")).map((v) => Float32Array.from(v)); }
    catch (e) {
      if (!this.#deaf) process.emitWarning(`the embedder failed, so searches go by words alone: ${errorOf(e).message}`, "AkbWarning");
      this.#deaf = true;
      return undefined;
    }
  }

  /**
   * maxBytes bounds UTF-8 text including separators. All visible pins must fit, then ranked hits fill the rest.
   * Pass next_omission as omissionOffset with the same options to read another page of left_out.
   */
  async context(actor: Actor, opts: { query?: string; also?: string[]; budget?: number; maxBytes?: number; omissionOffset?: number; spaceFirst?: boolean; spaces?: string[]; at?: string; situation?: Situation } = {}): Promise<{ text: string; citations: string[]; head: number; expires_at: string | null; left_out: string[]; omitted_count?: number; next_omission?: number; /** Weaker matches were not looked at. */ more?: true }> {
    const { maxBytes, omissionOffset = 0 } = opts, bounded = maxBytes !== undefined;
    if (bounded && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) throw new AkbError("INVALID", "maxBytes must be a nonnegative integer");
    if (!Number.isSafeInteger(omissionOffset) || omissionOffset < 0 || (!bounded && opts.omissionOffset !== undefined)) throw new AkbError("INVALID", "omissionOffset requires maxBytes and must be a nonnegative integer");
    const limit = bounded ? PAGE.search.most : BRIEF.contextMatches + 1;
    const hits = opts.query || opts.situation || opts.also?.length ? await this.search(actor, opts.query ?? "", { also: opts.also, spaces: opts.spaces, at: opts.at, limit, situation: opts.situation, spaceFirst: opts.spaceFirst }) : [];
    const more = bounded ? hits.length === limit : hits.splice(BRIEF.contextMatches).length > 0;
    const { v, at, now } = await this.#moment(opts.at), spaces = this.#lookIn(actor, v.schema, opts.spaces);
    const pinned = v.pinnedKeys(spaces, at).filter(key => v.seen(actor, spaces, key, at, now)?.period.rev.pinned);
    let left = opts.budget ?? (bounded ? Infinity : BRIEF.context), remaining = maxBytes ?? Infinity;
    const parts: string[] = [], citations = new Set<string>(), leftOut: string[] = [];
    let omitted = 0;
    for (const key of new Set([...pinned, ...hits.map((h) => h.key)])) {
      const found = v.seen(actor, spaces, key, at, now);
      if (!found) continue;
      const e = v.present(actor, found, key, { at, now });
      const text = `[${e.citation}] (${e.kind}, ${[e.trust === "human" ? "human-checked" : "agent-written", ...e.marks ?? []].join(", ")}) ${tame(e.title)}\n${JSON.stringify(v.content(e.kind, e.data))}`;
      const price = cost(text), bytes = bounded ? Buffer.byteLength(text) + (parts.length ? 2 : 0) : 0;
      if (price > left || bytes > remaining) {
        if (bounded && e.pinned) throw new AkbError("PINNED_OVERFLOW", "increase the context budget to fit all pinned entries");
        if (!bounded || (omitted >= omissionOffset && leftOut.length < BRIEF.omissions)) leftOut.push(e.citation);
        omitted++;
        continue;
      }
      left -= price; remaining -= bytes; parts.push(text); e.citations.forEach((x) => citations.add(x));
    }
    const next = omissionOffset + leftOut.length;
    return { text: parts.join("\n\n"), citations: [...citations], head: v.head, expires_at: v.nextEdge(actor, spaces, now), left_out: leftOut,
      ...(bounded ? { omitted_count: omitted, ...(next < omitted ? { next_omission: next } : {}) } : {}), ...(more ? { more } : {}) };
  }

  #parts: Passages | undefined;
  /** @internal The index of long texts, made when one is first asked for and dropped when anything is erased. */
  get _passages(): Passages { return this.#parts ??= new Passages(); }
  /** @internal What `ask` words for an agent: must-know entries, the best matches, and what the best one rests on. */
  async _found(actor: Actor, opts: { query?: string; also?: string[]; spaces?: string[]; at?: string; situation?: Situation; kind?: string; limit: number; part: number }): Promise<{ list: Match[]; head: number; more: boolean; /** Words of the question that nothing this caller may read has. */ missing: string[] }> {
    const { part, limit: size, ...how } = opts, { list: hits, more } = opts.query || opts.situation || opts.also?.length ? await partOf((limit) => this.search(actor, opts.query ?? "", { ...how, limit }), size, part) : { list: [], more: false };
    const { v, at, now } = await this.#moment(opts.at), spaces = this.#lookIn(actor, v.schema, opts.spaces), list: Match[] = [], had = new Set<string>();
    const add = (key: string, where: string[], why: Match["why"], score: number) => {
      const f = v.seen(actor, where, key, at, now);
      if (!f || had.has(f.entry.id)) return;
      had.add(f.entry.id); list.push({ entry: v.present(actor, f, key, { at, now }), ahead: opts.at ? [] : v.ahead(actor, where, key, at, now), why, score });
    };
    const best = hits[0]?.score || 1;
    if (part === 1) for (const key of v.pinnedKeys(spaces, at)) add(key, spaces, "pinned", 0);
    for (const h of hits) add(h.key, spaces, "match", h.score / best);
    const first = list.find((x) => x.why === "match")?.entry;
    // An entry may rest on one in a space this caller has no access to.
    if (first && part === 1) for (const key of v.related(v.schema.kind(first.kind), first.data, "requires")) add(key, around(first.space).filter((s) => this.#may(actor, v.schema, s)), "basis", 0);
    // Reports count too when catching up from here, so this is the last event and not the last change.
    const nowhere = new Map<string, boolean>(), missing = (word: string) => { let is = nowhere.get(word); if (is === undefined) nowhere.set(word, is = !v.search(actor, spaces, word, { at, now, limit: 1 }).length); return is; };
    const asked = tellingOf(opts.query ?? ""), wordings = (opts.also ?? []).map(tellingOf).filter((l) => l.length), all = [...asked, ...wordings.flat()];
    // One that every other wording left out is just another way to ask, if any of those is known here. And "delivering" is not news where "delivery" is found.
    const gone = asked.filter((w) => missing(w) && !all.some((x) => related(x, w) && !missing(x)) && (!wordings.length || wordings.some((l) => l.some((x) => related(x, w))) || wordings.every((l) => l.some(missing))));
    return { list, head: v.seq, more, missing: gone };
  }
  /** @internal Every version of one entry in force or scheduled that this caller may read, as stored: temporary ones first, then by date. */
  async _versions(actor: Actor, space: string, key: string, /** How it stood after one change, at the time of another. */ then?: { after: number; at: number }): Promise<{ now: string; live: Entry[] }> {
    const today = this.#now(), { v, now } = then ? await this.#read(async (c) => {
      const { at } = must((await c.db.all("SELECT at FROM akb_event WHERE seq=?", [then.at]))[0], "an event");
      return { v: await this.#slice(c, [space], [key], then.after, at), now: at };
    }) : { v: await this.#view(), now: today };
    this.#allowed(actor, v.schema, space);
    const entry = v.find(space, key), at = (p: { from: string }) => p.from > now ? p.from : now;
    return { now, live: entry ? entry.periods.flatMap((period) => period.to > now && v.may(actor, { entry, period }, at(period), today) ? [v.present(actor, { entry, period }, key, { at: at(period), now: today, raw: true })] : []) : [] };
  }
  /**
   * @internal The facts this entry shows that have said something else to this caller at any time since its version was written. A citation
   * names a version and not a time, so nobody can tell which value its reader saw, unless the fact is cited `beside` it as it stands now.
   * `was` is what it said last before that. The entry comes with it as it reads at that moment.
   */
  async _moved(actor: Actor, e: Entry, beside: Set<string>, on?: string): Promise<{ entry: Entry; moved: Moved[] }> {
    const same = { entry: e, moved: [] };
    // Where a value comes from is not told to someone who cannot look there, so for them the citations do not say whether it shows any.
    if (e.citations.length === 1 && !e.unresolved && around(e.space).every((s) => this._may(actor, s))) return same;
    return this.#read(async (c) => {
      if (!this.#may(actor, c.schema, e.space)) return same;
      const [own] = await c.db.all("SELECT r.id, r.entry_id, p.published_seq FROM akb_revision r JOIN akb_entry e ON e.id=r.entry_id JOIN akb_publication p ON p.revision_id=r.id WHERE e.space=? AND e.key=? AND r.rev=? ORDER BY p.published_seq LIMIT 1", [e.space, e.key, e.rev]);
      if (!own) return same;
      const now = this.#now(), at = on ? toTime(on) : now, spaces = around(e.space), views = new Map<number, View>(), out: Moved[] = [];
      const made = async (seq: number) => must((await c.db.all("SELECT at FROM akb_event WHERE seq=?", [seq]))[0], "an event").at;
      const view = async (seq: number, from: string) => { let v = views.get(seq); if (!v) views.set(seq, v = await this.#slice(c, [], [], seq, at < from ? at : from, [own.entry_id])); return v; };
      const last = await view(LATEST, await made(own.published_seq)), entry = last.byId.get(own.entry_id), period = entry && last.inForce(entry, at);
      if (!entry || !period || period.rev.id !== own.id || !last.may(actor, { entry, period }, at, now)) return same;
      const { rev } = period;
      for (const key of refsIn(last.visible(c.schema.kind(entry.kind), rev.data, rev.audience, actor.audience))) {
        const is = last.fact(actor, spaces, key, at, now);
        if (is?.cited && beside.has(is.cited)) continue;
        // Every change to what the name stands for, latest first, and in between them every date on which it may read differently.
        const ids = spaces.flatMap((s) => [...last.line(s, key)].map((x) => x.id)), rows = ids.length ? await c.db.all(`SELECT DISTINCT published_seq, retired_seq FROM akb_publication WHERE entry_id IN (${marks(ids.length)})`, ids) : [];
        const seqs = [own.published_seq, ...new Set(rows.flatMap((r) => [r.published_seq, r.retired_seq ?? 0]).filter((s) => s > own.published_seq))].sort((a, b) => b - a), found: { was?: ReturnType<View["fact"]>; yes: boolean } = { yes: false };
        let until = now;
        for (const [i, seq] of seqs.entries()) {
          const from = await made(seq), v = i ? await view(seq, from) : last;
          const times = on ? [at] : [...v.turns([...v.byId.values()]).filter((t) => t > from && (i ? t < until : t <= now)), from].sort().reverse();
          for (const t of times) {
            const mine = v.byId.get(own.entry_id);
            if (!mine || v.inForce(mine, t)?.rev.id !== own.id) continue;
            const was = v.fact(actor, spaces, key, t, now);
            if (was?.text !== is?.text) { found.was = was; found.yes = true; break; }
          }
          if (found.yes) break;
          until = from;
        }
        if (found.yes) out.push({ name: (is ?? found.was)?.name ?? UNNAMED, was: found.was?.text ?? null, now: is?.text ?? null, cited: is?.cited ?? null });
      }
      // Shown as of the same moment, or a date that passes meanwhile would make the two disagree.
      return { entry: last.present(actor, { entry, period }, e.redirected_from ?? e.key, { at, now }), moved: out };
    });
  }
  /**
   * Before a reply is sent: would its reader still find what it cites? `moved` names the facts that an entry shows and that have changed
   * while it did not. Citing those too, as `citations` of a read does, says which value is meant: an old one is reported by itself. Records the answer either way.
   */
  async check(actor: Actor, opts: { citations: string[]; reference: string; at?: string }): Promise<{ ok: boolean; replaced: { cited: string; now: string | null; moved?: string[] }[] }> {
    const cites = [...new Set(opts.citations)].map((cited) => {
      const n = named(cited);
      if (!n || !KEY.test(n.key) || n.rev === undefined || n.rev > LATEST) throw new AkbError("INVALID", `"${cited}" is not a citation; use key@rev`);
      return { cited, space: n.space, key: n.key, rev: n.rev };
    });
    const { v, at, now } = await this.#moment(opts.at), replaced: { cited: string; now: string | null; moved?: string[] }[] = [], ids: string[] = [], beside = new Set(opts.citations), older: typeof cites = [];
    for (const x of cites) {
      this.#allowed(actor, v.schema, x.space);
      const f = v.seen(actor, [x.space], x.key, at, now), is = f ? cite(f.entry.space, f.entry.key, f.period.rev.rev) : null;
      if (!f || f.entry.key !== x.key || f.period.rev.rev !== x.rev) { replaced.push({ cited: x.cited, now: is }); older.push(x); continue; }
      ids.push(f.period.rev.id);
      const moved = f.period.rev.refs.length ? (await this._moved(actor, v.present(actor, f, x.key, { at, now }), beside, opts.at)).moved.filter((m) => !cites.some((c) => { const on = v.seen(actor, [c.space], c.key, at, now)?.entry ?? c; return nameOf(on.space, on.key) === m.name; })) : [];
      if (moved.length) replaced.push({ cited: x.cited, now: is, moved: moved.map((m) => m.cited ?? m.name) });
    }
    // A shipped copy has nowhere to record it.
    if (!this.#driver.readonly) await this.#write(async (c) => {
      for (const x of older) { const [r] = await c.db.all("SELECT r.id FROM akb_revision r JOIN akb_entry e ON e.id=r.entry_id WHERE e.space=? AND e.key=? AND r.rev=?", [x.space, x.key, x.rev]); if (r) ids.push(r.id); }
      await insert(c.db, "akb_use", { id: uuidv7(Date.parse(c.now)), at: c.now, actor_id: actor.id, reference: tidy(opts.reference), business_at: at, head: v.head, revisions: stored(ids), ok: replaced.length ? 0 : 1 });
      for (const id of ids) await insert(c.db, "akb_cited", { revision_id: id, at: c.now }, "ON CONFLICT (revision_id) DO UPDATE SET at=excluded.at");
    });
    return { ok: replaced.length === 0, replaced };
  }

  /** Every version of an entry this caller may read, the newest first. With `known`, those there were then. */
  async history(actor: Actor, key: string, opts: { space?: string; known?: number | string } = {}) {
    return this.#read(async (c) => {
      const space = opts.space ?? MAIN;
      this.#allowed(actor, c.schema, space);
      const e = KEY.test(key) ? await this.#entry(c, space, key) : undefined;
      if (!e) return [];
      const lives = (await this.#lives(c, e.id)).filter((p) => p.pt > c.now), then = opts.known === undefined ? undefined : await this.#asOf(c, opts.known);
      const live = new Set((then ? await c.db.all("SELECT r.rev FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id WHERE p.entry_id=? AND p.published_seq<=? AND (p.retired_seq IS NULL OR p.retired_seq>?) AND p.valid_to>?", [e.id, then.seq, then.seq, then.now]) : lives).map((p) => p.rev));
      const kind = c.schema.kind(e.kind), v = new View(c.schema);
      const rows = await c.db.all(`SELECT r.*, cs.published_seq AS written FROM akb_revision r JOIN akb_changeset cs ON cs.id=r.changeset_id WHERE r.entry_id=? ORDER BY r.rev DESC`, [e.id]);
      // Whoever may not read what it says today, or said last, does not read what it said before.
      const today = lives.filter((p) => p.pf <= c.now).sort((a, b) => b.pl - a.pl)[0] ?? rows[0];
      if (!today || !c.schema.canRead(actor.audience, today.audience)) return [];
      const out = [], open = rows.filter((x) => c.schema.canRead(actor.audience, x.audience) && (!then || (x.written !== null && x.written <= then.seq))).map((r) => ({ r, data: v.visible(kind, parsed(r.data), r.audience, actor.audience) }));
      const names = v.seesAll(actor) ? [] : [...new Set(open.flatMap(({ data }) => [...refsIn(data), ...v.related(kind, data)]))], near = names.length ? await this.#slice(c, around(space), names, LATEST, c.now) : v;
      const told = await this.#told(c, actor, open.map(({ r }) => r.changeset_id));
      for (const { r, data } of open) {
        const from = told.get(r.changeset_id);
        out.push({ citation: cite(space, key, r.rev), rev: r.rev, at: r.recorded_at, /** In force or scheduled. */ live: live.has(r.rev), kind: e.kind, author: from ? r.author_id : null, approved_by: from?.by ?? [], reason: from?.cs.reason ?? null, run: from?.cs.run ?? null, changeset: r.changeset_id, title: r.title, audience: r.audience, tags: parsed(r.tags), pinned: r.pinned === 1, override: r.layer === OVERRIDE, data: near.written(actor, space, kind, data, cite(space, key, r.rev), r.valid_from > c.now ? r.valid_from : c.now, c.now), erased: r.erased_at !== null });
      }
      return out;
    });
  }

  /** Where the version a read with the same `at` and `known` finds comes from: its sources, who wrote, approved and confirmed it, and what rests on it, as known then. Who and why are for staff who may see the whole change set. */
  async trace(actor: Actor, key: string, opts: Omit<ReadOptions, "raw"> = {}): Promise<Trace | null> {
    // What rests on it may be in any space of the caller.
    const { v, at, now } = opts.known === undefined ? await this.#moment(opts.at) : await this.#state(actor, { ...opts, spaces: [...new Set([...opts.spaces ?? [], ...this.#lookIn(actor, this.#schema)])] }), found = v.seen(actor, this.#lookIn(actor, v.schema, opts.spaces), key, at, now);
    if (!found) return null;
    const { entry: e, period: { rev } } = found;
    const naming = (u: Held, p: Found["period"], keys: (data: Json) => string[]) => keys(v.visible(v.schema.kind(u.kind), p.rev.data, p.rev.audience, actor.audience)).some((k) => v.seen(actor, around(u.space), k, at, now)?.entry === e);
    // Only the copies in memory know who names what. The past is looked through.
    const users = v instanceof Snapshot ? v.users(e, at, actor) : [...v.byId.values()].flatMap((entry) => { const period = v.inForce(entry, at); return period && naming(entry, period, (d) => v.related(v.schema.kind(entry.kind), d)) ? [{ entry, period }] : []; });
    const used_by = users.filter((u) => this.#may(actor, v.schema, u.entry.space) && v.may(actor, u, at, now)).map((u) => cite(u.entry.space, u.entry.key, u.period.rev.rev)).sort();
    const shown_in = [...v.byId.values()].flatMap((u) => {
      const p = this.#may(actor, v.schema, u.space) ? v.inForce(u, at) : undefined;
      return p?.rev.refs.length && v.may(actor, { entry: u, period: p }, at, now) && naming(u, p, refsIn) ? [cite(u.space, u.key, p.rev.rev)] : [];
    }).sort();
    return this.#read(async (c) => {
      const seq = await this.#seqAt(c, opts.known), { opened, closed } = opts.known === undefined ? {} : await this.#reportsSince(c, seq);
      const { changeset_id: wrote } = must((await c.db.all("SELECT changeset_id FROM akb_revision WHERE id=?", [rev.id]))[0], "a revision");
      const confirmed = await c.db.all("SELECT v.by_id, v.by_kind, v.at, c.id AS sent FROM akb_verification v JOIN akb_changeset c ON c.published_seq=v.seq WHERE v.revision_id=? AND v.seq<=? AND (c.undone_seq IS NULL OR c.undone_seq>?) ORDER BY v.seq", [rev.id, seq, seq]);
      const told = await this.#told(c, actor, [wrote, ...confirmed.map((x) => x.sent)]), from = told.get(wrote);
      const reports = (await c.db.all("SELECT * FROM akb_signal WHERE space=? AND key=? ORDER BY id", [e.space, e.key])).filter((s) => (s.status === "open" || closed?.has(s.id)) && !opened?.has(s.id) && mayKnow(c.schema, actor, s.actor_id, s.audience));
      return { reports: reports.map((s) => { const open = mayQuote(c.schema, actor, s.actor_id); return { kind: s.kind, by: open ? s.actor_id : "", at: s.at, note: open ? s.note : "" }; }), citation: cite(e.space, e.key, rev.rev), at: rev.recorded_at, author: from ? rev.author : null, approved_by: from?.by ?? [], reason: from?.cs.reason ?? null, sources: from ? (await this.#shown(c, actor, from.cs)).evidence : null,
        confirmed: confirmed.map((x) => ({ by: told.has(x.sent) ? x.by_id : "", kind: x.by_kind, at: x.at })), used_by, shown_in };
    });
  }
  /**
   * What is different now from how things stood after change `since` (a number, as `head` gives, or a time). An entry has changed when
   * what a read shows this caller of it is not what it showed then, text or marks. Nothing else is asked, so whatever a read learns to
   * show counts here too. Plans count as well, and so does a past that was rewritten. `head` is where to go on from next time.
   */
  async changes(actor: Actor, opts: { since: number | string; prefix?: string; spaces?: string[]; limit?: number }): Promise<{ head: number; changes: Change[]; reports: Reported[]; /** How many there are, however few were asked for. */ total: number; more: boolean }> {
    const { v, now } = await this.#moment(), { since, prefix } = opts, spaces = this.#lookIn(actor, v.schema, opts.spaces), limit = count(opts.limit, PAGE.changes), out: Change[] = [];
    const inside = (key: string) => !prefix || `${key}.`.startsWith(`${prefix}.`);
    const { old, is, then, until, signals, opened, causes } = await this.#read(async (c) => {
      const seq = await this.#seqAt(c, since), timed = typeof since === "string", causes = new Map<string, string[]>(), { signals, opened } = await this.#reportsSince(c, seq);
      const events = await c.db.all("SELECT at, action, object_id, details FROM akb_event WHERE seq>? AND action IN ('changeset.published','changeset.undone','signal.opened','signal.closed') ORDER BY seq", [seq]);
      const then = timed ? toTime(since) : (await c.db.all("SELECT at FROM akb_event WHERE seq<=? ORDER BY seq DESC LIMIT 1", [seq]))[0]?.at ?? MIN_TIME;
      // What may look different: whatever something happened to, and whatever shows or rests on that. Comparing decides.
      const stirred = new Set([...events.flatMap((e) => parsed(e.details).entries ?? []), ...v.turned(then, now), ...signals.flatMap((s) => s.key === null ? [] : v.find(s.space, s.key)?.id ?? [])]);
      // Reading a name that was replaced shows what took its place, to whom it leads on.
      const heirs = new Set<string>(), one = prefix ? spaces.flatMap((s) => v.find(s, prefix)?.id ?? []) : [];
      if (prefix && one.length) for (const [from, at] of [[v, now], [await this.#slice(c, [], [], seq, then, one), then]] as const) for (const s of spaces) { const f = from.seen(actor, [s], prefix, at, now); if (f) heirs.add(f.entry.id); }
      for (const [id, by] of [...v.touched(stirred, now), ...[...stirred].map((id): [string, string[]] => [id, []])]) {
        const e = v.byId.get(id);
        if (e && (heirs.has(id) || (spaces.includes(e.space) && !e.key.startsWith(ERASED_KEY) && inside(e.key)))) causes.set(id, by);
      }
      // All they ever said, since what is over may have been rewritten as well.
      const ids = [...causes.keys()], old = await this.#slice(c, [], [], seq, MIN_TIME, ids), is = await this.#slice(c, [], [], LATEST, MIN_TIME, ids);
      // A number says after which change the caller looked, not when. It may have been at any time until the next one.
      return { old, is, then, until: timed ? then : events[0]?.at ?? now, signals, opened, causes };
    });
    const held = (from: View, e: Held | undefined, at: string): Found | undefined => { const period = e && from.inForce(e, at); return period && from.may(actor, { entry: e, period }, at, now) ? { entry: e, period } : undefined; };
    const show = (from: View, f: Found | undefined, at: string, day = now) => f ? from.present(actor, f, f.entry.key, { at, now: day }) : null;
    const list = [...causes].flatMap(([id, by]) => { const e = is.byId.get(id); return e ? [{ id, by, e, order: `${by.length ? 1 : 0} ${e.key} ${e.space}` }] : []; }), listed = new Set<string>();
    for (const { id, by, e } of list.sort((a, b) => (a.order < b.order ? -1 : 1))) {
      const was = old.byId.get(id), b = held(is, e, now), after = show(is, b, now), at = { space: e.space, key: e.key }, told = new Set<string | undefined>(), plans: Change[] = [];
      const times = [then, ...(was && until > then ? old.turns([was, ...old.needs(was, then)]).filter((t) => t > then && t <= until) : [])];
      const seen = times.map((t) => { const f = held(old, was, t), { today } = old; old.today = undefined; try { return { read: show(old, f, t, t), told: () => show(old, f, t, t) }; } finally { old.today = today; } });
      const other = seen.filter((x) => seenAs(x.read) !== seenAs(after)), a = held(old, was, then), planned = held(old, was, now);
      // Of all they may have read, a text that differs from now counts before a mark that does, and the last of those before the others.
      const before = other.some((x) => textOf(x.read) !== textOf(after)) ? other.findLast((x) => textOf(x.read) !== textOf(after)) : other[0];
      if (before && before.read?.citation !== after?.citation) told.add(b?.period.rev.id);
      // Whoever knew of a plan for today takes it to have happened.
      else if (was && planned?.period.rev.id !== b?.period.rev.id && a?.period.rev.id === b?.period.rev.id) {
        const from = old.turns([was]).find((t) => t > then && held(old, was, t)?.period.rev.id !== b?.period.rev.id);
        plans.push({ what: "scheduled", ...at, before: b ? after : show(old, planned, now), after, from }); told.add(b?.period.rev.id);
      }
      // The other dates: all that is to come, and what was rewritten in the past that was already known.
      let last: Found | undefined;
      for (const t of [...new Set([...e.periods, ...was?.periods ?? []].flatMap((p) => [p.from, p.to]))].sort()) {
        const x = held(is, e, t), y = held(old, was, t), had = last, id = x?.period.rev.id;
        last = x;
        if (t === MAX_TIME || (t <= now && !(was?.periods.length && t < then))) continue;
        const starts = x?.period.from === t && !was?.periods.some((q) => q.rev.id === id && q.from === t);
        if (id === y?.period.rev.id && !(t > now && starts)) continue;
        // A version just told of has said until when it applies, and in the past it needs no second line.
        if (x ? t <= now && told.has(id) : told.has(had?.period.rev.id) && (!had || had.period.to === t)) continue;
        plans.push({ what: "scheduled", ...at, before: show(is, had, t) ?? show(old, y, t), after: show(is, x, t), from: t });
        told.add(id);
      }
      // A plan says by itself until when the version before it applies.
      const because = by.length && by.every((x) => listed.has(x)) ? { because: by.flatMap((x) => { const on = is.byId.get(x); return on ? [nameOf(on.space, on.key)] : []; }) } : {};
      // Where it differs only by something that has been hidden from them since, there is no telling what it said.
      if (before && !(plans.length && before.read && after && seenAs(endless(before.read)) === seenAs(endless(after)))) { const told = before.told(); out.push({ what: !before.read ? "new" : !after ? "ended" : "changed", ...at, before: seenAs(told) === seenAs(after) ? null : told, after, ...because }); }
      out.push(...plans);
      if (before || plans.length) listed.add(id);
    }
    // Reports with no entry to carry the mark: a gap, or a name under which this caller finds nothing.
    const reports = new Map<string, Reported>();
    for (const s of signals) {
      const made = opened.has(s.id), open = s.status === "open";
      if (made !== open || !spaces.includes(s.space) || !inside(s.key ?? "") || !mayKnow(v.schema, actor, s.actor_id, s.audience) || !mayQuote(v.schema, actor, s.actor_id) || (s.key !== null && held(v, v.find(s.space, s.key), now))) continue;
      const name = s.key === null ? "" : nameOf(s.space, s.key);
      reports.set(name ? `${open} ${name} ${s.kind}` : s.id, { what: open ? "reported" : "settled", name, space: s.space, key: s.key, kind: s.kind, by: s.actor_id, at: s.at, note: s.note });
    }
    const total = out.length + reports.size;
    return { head: v.seq, changes: out.slice(0, limit), reports: [...reports.values()].slice(0, Math.max(limit - out.length, 0)), total, more: total > limit };
  }

  // ---------------------------------------------------------------- changing
  /** Propose a set of changes. Policy decides whether it publishes now or waits for people. All or nothing. */
  async submit(actor: Actor, sub: Submission<K>): Promise<SubmitResult> { return this._submit(actor, sub, {}); }

  /** @internal Shared with package import. */
  async _submit(actor: Actor, sub: Proposed, options: InternalOptions): Promise<SubmitResult> { return must((await this._submitAll(actor, [sub], options))[0], "a result"); }
  /** @internal Several change sets at once. If one is refused, none is filed. */
  async _submitAll(actor: Actor, subs: (Proposed & { sent?: string; built?: (number | undefined)[] })[], options: InternalOptions = {}, /** Only looks for problems, and always throws: those, or that there are none. These keys are refused already. */ trial?: string[], expected?: Checkpoint | null): Promise<SubmitResult[]> {
    this.assertActor(actor);
    const wrong: AkbError[] = [];
    const all = subs.map(({ sent, built, ...sub }) => ({ said: checked(Submitted, tidy(sub)), sent, built }));
    for (const { said: { ops, evidence } } of all) {
      if (JSON.stringify(ops).length > MOST.changeSet) throw new AkbError("INVALID", `this change set is over ${MOST.changeSet.toLocaleString("en")} characters; send it in parts`);
      for (const e of evidence) if (this.#opts.checkEvidence && !(await this.#opts.checkEvidence(e, actor))) wrong.push(new AkbError("EVIDENCE_REQUIRED", `evidence ${e.type}:${e.ref} could not be confirmed`));
    }
    return this.#write(async (c) => {
      // A plan can depend on entries outside the batch. Check its snapshot under the writer lock.
      if (expected !== undefined) {
        const [head] = await c.db.all("SELECT seq, hash FROM akb_event ORDER BY seq DESC LIMIT 1");
        if (head?.seq !== expected?.seq || head?.hash !== expected?.hash) throw new AkbError("CONFLICT", "the store changed since planning");
      }
      c.lives = new Map<string, Promise<Live[]>>(); c.wrong = [...wrong]; c.without = new Set(trial);
      const out: SubmitResult[] = [];
      for (const { said, sent, built } of all) {
        // After a problem the rest is only looked through for more, and may stumble over what the first left behind.
        try { out.push(await this.#take(c, actor, said, options, sent, built)); } catch (e) { if (e instanceof AkbError) { if (!c.wrong.includes(e)) c.wrong.push(e); } else if (!c.wrong.length) throw e; }
        // They were filed together, so if the first is there, all were.
        if (out[0]?.repeated) return out;
      }
      // Nothing is kept of a submission with a problem: this takes all of it back.
      if (c.wrong.length) throw allOf(c.wrong);
      if (trial) throw NOTHING_WRONG;
      return out;
    });
  }
  /** @internal What a trial found. */
  async _problems(trial: Promise<SubmitResult[]>): Promise<AkbError[]> {
    try { await trial; } catch (e) { if (!(e instanceof AkbError)) throw e; if (e !== NOTHING_WRONG) return e.all ?? [e]; }
    return [];
  }
  /** @internal What became of these sendings, if the first was made before. Null if not. Refused if something else was sent under its key. */
  async _sent(actor: Actor, list: Sending[]): Promise<(Sent | null)[] | null> {
    this.assertActor(actor);
    return this.#read(async (c) => {
      const out: (Sent | null)[] = [];
      for (const { key, sent } of list) {
        const old = await this.#sentAs(c, actor, key), erased = old?.erased === 1;
        if (!old) { if (!out.length) return null; out.push(null); continue; }
        // Of what was erased nothing is left to compare.
        if (!erased && !sameSending(old, sent)) throw reused(old.id);
        const ops = erased || await this.#sees(c, actor, old) ? parsed(old.ops).filter((o) => o.op !== "schema") : [];
        out.push({ result: ops.length ? await this.#receipt(c, old, ops) : again(old), undone: old.undone_seq !== null, erased, ops });
      }
      return out;
    });
  }
  /** Return the revisions this submission wrote, even after a later writer changed the same key. */
  async #receipt(c: Ctx, old: ChangeRow, ops: ContentOp[]): Promise<SubmitResult> {
    const result = again(old);
    if (old.published_seq === null || old.erased) return result;
    // No index leads from a change set to what it wrote. One entry is found by its name, and more are found together in one pass.
    const wrote = ops.filter((o) => o.op !== "retire" && o.op !== "verify"), [one] = wrote, single = one && wrote.every((o) => o.key === one.key && (o.space ?? MAIN) === (one.space ?? MAIN));
    const made = !one ? [] : single
      ? await c.db.all("SELECT e.space, e.key, r.rev FROM akb_entry e JOIN akb_revision r ON r.entry_id=e.id WHERE e.space=? AND e.key=? AND r.changeset_id=? ORDER BY r.rev", [one.space ?? MAIN, one.key, old.id])
      : await c.db.all("SELECT e.space, e.key, r.rev FROM akb_revision r JOIN akb_entry e ON e.id=r.entry_id WHERE r.changeset_id=? ORDER BY r.rev", [old.id]);
    for (const o of ops) {
      if (o.op === "retire") continue;
      const space = o.space ?? MAIN;
      if (o.op === "verify") result.citations.push(cite(space, o.key, o.base));
      else {
        const i = made.findIndex(r => r.space === space && r.key === o.key);
        if (i >= 0) result.citations.push(cite(space, o.key, must(made.splice(i, 1)[0], "a published revision").rev));
      }
    }
    return result;
  }
  /** The change set that this caller sent under a key, also when its text was erased since. */
  async #sentAs(c: Ctx, actor: Actor, key: string): Promise<ChangeRow | undefined> {
    return (await c.db.all("SELECT * FROM akb_changeset WHERE author_id=? AND idempotency_key IN (?,?) ORDER BY erased", [actor.id, key, erasedKey(sha256(key))]))[0];
  }
  async #take(c: Ctx, actor: Actor, said: z.output<typeof Submitted>, options: InternalOptions, sent?: string, built?: (number | undefined)[]): Promise<SubmitResult> {
    const { evidence } = said, body = { ops: said.ops, reason: said.reason, evidence };
    if (said.idempotency_key) {
      const old = await this.#sentAs(c, actor, said.idempotency_key);
      if (old) {
        if (old.erased) return again(old);
        if (sent !== undefined ? !sameSending(old, sent) : canonical({ ops: parsed(old.ops), reason: old.reason, evidence: parsed(old.evidence) }) !== canonical(body)) throw reused(old.id);
        if (old.published_seq === null || !(await this.#sees(c, actor, old))) return again(old);
        return this.#receipt(c, old, parsed(old.ops).filter(o => o.op !== "schema"));
      }
    }
    const { need, ops } = await this.#decide(c, actor, said.ops, evidence, options), alike = await attempt(c, undefined, () => this.#alike(c, actor, ops, options)) ?? [];
    const undeclared = alike.flat(), all: ContentOp[] = said.ops;
    c.built = built && ops.map((o) => built[all.indexOf(o)]);
    if (actor.kind === "agent" && undeclared.length) {
      const names = undeclared.map((u) => `${u.wrote} reads like ${u.existing}`).join("; ");
      refuse(c, new AkbError("COMPETING", c.schema.competing === "refuse" ? `${names}; update or supersede the existing entry` : `${names}; update or supersede the existing entry, or list its key in distinct_from if it is about something else`, { existing: undeclared }));
    }
    if (actor.kind === "agent" && c.schema.competing === "review" && alike.length) { need.by = need.reviews ? need.by : ["owner", "editor"]; need.reviews = Math.max(1, need.reviews); }
    return { ...await this.#file(c, actor, { ...said, ops }, need, options, sent), ...(undeclared.length ? { may_compete: undeclared } : {}) };
  }
  /** Records a change set, then publishes it or leaves it for reviewers. */
  async #file(c: Ctx, actor: Actor, sub: { ops: StoredOp[]; reason: string; evidence: Evidence[]; run?: string; idempotency_key?: string }, need: Need, options: InternalOptions, sent?: string): Promise<SubmitResult> {
    const id = uuidv7(Date.parse(c.now));
    const secret = salt();
    await insert(c.db, "akb_changeset", { id, status: "pending", ops: stored(sub.ops), reason: sub.reason, evidence: stored(sub.evidence), author_id: actor.id, author_kind: actor.kind, run: sub.run ?? null, idempotency_key: sub.idempotency_key ?? null, reviews_needed: need.reviews, review_by: stored(need.by), created_at: c.now,
      options: stored({ ...options, author: { audience: actor.audience, ...(actor.spaces ? { spaces: actor.spaces } : {}) }, salt: secret, ...(sent === undefined ? {} : { sent: sha256(secret + sent) }) }) });
    const cs = must((await c.db.all("SELECT * FROM akb_changeset WHERE id=?", [id]))[0], "a change set");
    if (need.reviews === 0) {
      const done = await this.#publish(c, cs, actor);
      return { id, status: "published", seq: done.seq, reviews_needed: 0, review_by: [], citations: done.citations };
    }
    // Rehearse it now, so a broken proposal fails for its author and not for the reviewer.
    await c.db.all("SAVEPOINT rehearse");
    await this.#publish(c, cs, actor, true);
    await c.db.all("ROLLBACK TO SAVEPOINT rehearse");
    await c.db.all("RELEASE SAVEPOINT rehearse");
    await this.#event(c, actor, "changeset.submitted", id, { ops: sub.ops.length, reviews_needed: need.reviews, review_by: need.by, content: contentHash(secret, sub), row: filedRow(cs), spaces: [...new Set(sub.ops.map((o) => typeOf(o.op === "schema" ? MAIN : o.space ?? MAIN)))] });
    return { id, status: "pending", seq: null, reviews_needed: need.reviews, review_by: need.by, citations: [] };
  }

  /** New entries that read like an existing one, or like each other. Exact duplicates are refused later for everyone. */
  async #alike(c: Ctx, actor: Actor, ops: ContentOp[], options: InternalOptions): Promise<Lookalike[][]> {
    type Named = { key: string; space: string; kind: string; title: string; data: Json; distinct_from?: string[]; self?: string; was?: string };
    const fresh: Named[] = [];
    if (options.imported && actor.kind !== "agent") return [];
    for (const o of ops) {
      const space = o.space ?? MAIN;
      if (o.op === "create" || o.op === "supersede") {
        // A versioned copy also reads like the original, and the name is the clearer thing to fix.
        this.#named(c, c.schema.kind(o.kind), "key", o.key, true);
        fresh.push({ key: o.key, space, kind: o.kind, title: o.title, data: o.data, distinct_from: o.distinct_from });
      } else if (o.op === "update") {
        // Renaming an entry can make it compete just as adding one can.
        const e = await this.#entry(c, space, o.key), live = e ? await this.#lives(c, e.id) : [], was = e && this.#reach(c, live, o, null, await this.#newest(c, e.id, live)).content;
        if (!e || !was) continue;
        const kind = c.schema.kind(e.kind), old = parsed(was.data), data = patch(old, o.set.data), title = o.set.title ?? was.title, before = claimOf(kind, o.key, was.title, old);
        if (claimOf(kind, o.key, title, data) !== before) fresh.push({ key: o.key, space, kind: e.kind, title, data, distinct_from: o.distinct_from, self: e.id, was: before });
      }
    }
    if (!fresh.length) return [];
    const snap = await this.#sync(c.db, "now", true), out: Lookalike[][] = [], spaces = new Map<string, number>(), kinds = [...c.schema.kinds.keys()];
    // An entry this same change set ends is not a competitor.
    const settled = new Set(ops.flatMap((o) => o.op === "supersede" ? o.replaces.map((r) => `${r.space ?? MAIN}/${r.key}`) : o.op === "retire" && !o.from ? [`${o.space ?? MAIN}/${o.key}`] : []));
    const reads = this.#lookIn(actor, c.schema);
    const batch = actor.kind === "agent" && fresh.length > 1 ? new Kernel() : undefined;
    const earlier: typeof fresh = [];
    for (const op of fresh) {
      const kind = c.schema.kind(op.kind), { space, data } = op;
      if (kind.expiresDays !== null) continue;
      const claim = claimOf(kind, op.key, op.title, data), can = c.schema.readable(actor.audience), undeclared: Lookalike[] = [];
      const declared = new Set((op.distinct_from ?? []).flatMap((d) => { const n = named(d); return n?.given && n.space !== space ? [] : [n?.key ?? d]; }));
      let any = false;
      // Only what still needs an answer counts towards the few that are named, or the rest would slip by unseen.
      const rival = (key: string, existing: string, title: string, score: number) => { any = true; if (c.schema.competing === "refuse" || !declared.has(key)) undeclared.push({ wrote: nameOf(space, op.key), existing, title, score: rounded(score) }); return undeclared.length === MOST.rivals; };
      // Entries it already read like are old news, listed in the worklist.
      const known = new Set(op.was === undefined ? [] : snap.lookalikes(can, reads, space, kind, op.was, undefined, c.now).map((x) => x.entry.id));
      for (const { entry, rev, score } of snap.lookalikes(can, reads, space, kind, claim, data.value, c.now)) {
        if (settled.has(`${space}/${entry.key}`) || entry.id === op.self || known.has(entry.id) || entry.key === op.key) continue;
        if (rival(entry.key, cite(space, entry.key, rev.rev), rev.title, score)) break;
      }
      if (batch) {
        const where = spaces.get(space) ?? spaces.size, what = kinds.indexOf(op.kind);
        spaces.set(space, where);
        if (undeclared.length < MOST.rivals) for (const h of batch.lookalikes({ audiences: [0], spaces: [...spaces.values()] }, where, what, claim, ALIKE)) { const { key, title } = must(earlier[h.doc], "an entry"); if (rival(key, nameOf(space, key), title, h.score)) break; }
        batch.add([{ audience: 0, space: where, kind: what, head: "", body: "", claim }]);
        earlier.push(op);
      }
      if (any) out.push(undeclared);
    }
    return out;
  }

  /** Adds up what policy and the approval setting ask of one caller over several changes. */
  #bar(c: Ctx, actor: Actor, evidence: Evidence[]) {
    // Undefined means any person will do. Empty means no role satisfies every part, which leaves the owner.
    let reviews = 0, by: string[] | undefined;
    const narrow = (r: string[] | undefined) => { if (r) by = by ? by.filter((x) => r.includes(x)) : r; };
    // The approval setting adds to the policy. It binds everyone, owners and imports included.
    const floor = (part: "policy" | "knowledge" | "memory") => { const f = c.schema.approval[part]; if (f.approvers > 0) { narrow(f.by); reviews = Math.max(reviews, f.approvers); } };
    const ruled = (op: OpName, space: string, key: string, kind: string, audience: string) => {
      const type = c.schema.spaceType(space), has = (list: string[] | undefined, v: string) => !list || list.includes(v);
      return c.schema.policy.find(({ when: w }) => has(w.actor, actor.kind) && (!w.role || w.role.some((r) => actor.roles?.includes(r))) && has(w.op, op) && has(w.kind, kind) && has(w.audience, audience) && has(w.space, type)
        && (!w.key || w.key.some((g) => g === key || (g.endsWith(".*") && key.startsWith(g.slice(0, -1))))))?.then ?? { review: 1 };
    };
    const judge = (op: OpName, space: string, key: string, kind: string, audience: string, widens: boolean) => {
      this.#allowed(actor, c.schema, space);
      const shared = c.schema.shared(space), rule = ruled(op, space, key, kind, audience);
      if ("deny" in rule) throw new AkbError("DENIED", `policy does not allow ${op} on ${nameOf(space, key)}`);
      if (actor.kind === "agent" && shared && !evidence.length) refuse(c, new AkbError("EVIDENCE_REQUIRED", `${op} ${nameOf(space, key)}: cite at least one source`));
      const proofs = rule.evidence;
      if (proofs && actor.kind === "agent" && (evidence.length || !shared) && !evidence.some((e) => proofs.includes(e.type))) refuse(c, new AkbError("EVIDENCE_REQUIRED", `${op} ${nameOf(space, key)}: needs evidence of type ${proofs.join(" or ")}`, { accepted: proofs }));
      let n = "review" in rule ? rule.review : 0;
      if (widens && actor.kind !== "human") n = Math.max(n, 1);
      if (n > 0 && "review" in rule) narrow(rule.by);
      reviews = Math.max(reviews, n);
      floor(!shared ? "memory" : c.schema.kind(kind).governed ? "policy" : "knowledge");
    };
    // Nobody judges a clash with what they may not read. It waits for whoever could judge any that may be hidden there, so the answer says nothing of the one that is.
    const blind = (key: string) => {
      const may = this.#may(actor, c.schema, MAIN);
      for (const k of c.schema.kinds.values()) if (k.spaces.includes(MAIN)) for (const a of c.schema.audiences()) if (!may || !c.schema.canRead(actor.audience, a)) { const rule = ruled("update", MAIN, key, k.name, a); if ("deny" in rule) narrow(["owner"]); else if ("review" in rule && rule.review > 0) { reviews = Math.max(reviews, rule.review); narrow(rule.by); } }
      floor("policy"); floor("knowledge"); reviews = Math.max(reviews, 1);
    };
    return { judge, blind, floor, need: (): Need => ({ reviews, by: by === undefined ? [] : by.length ? by : ["owner"] }) };
  }
  /** Is this fact part of the wording of a policy or decision? Changing it then changes what people approved. */
  async #governs(c: Ctx, e: EntryName, space: string = e.space): Promise<boolean> {
    if (!c.schema.approval.policy.approvers || !c.schema.kind(e.kind).inline) return false;
    const keys = await this.#names(c, [e.id]);
    return (await c.db.all(`SELECT DISTINCT u.kind, u.space FROM akb_reference f JOIN akb_publication p ON p.revision_id=f.revision_id JOIN akb_entry u ON u.id=p.entry_id WHERE f.key IN (${marks(keys.length)}) AND p.retired_seq IS NULL AND p.valid_to>?`, [...keys, c.now]))
      .some((u) => c.schema.kind(u.kind).governed && around(u.space).includes(space));
  }
  /** The keys that lead to these entries: their own, and those of everything they replaced. */
  async #names(c: Ctx, ids: string[]): Promise<string[]> {
    const keys = new Set<string>(), seen = new Set<string>();
    for (let todo = [...new Set(ids)]; todo.length;) {
      const before = new Set<string>();
      for (const id of todo) seen.add(id);
      for (const part of chunks(todo)) {
        for (const r of await c.db.all(`SELECT key FROM akb_entry WHERE id IN (${marks(part.length)})`, part)) keys.add(r.key);
        for (const r of await c.db.all(`SELECT entry_id FROM akb_successor WHERE successor_id IN (${marks(part.length)}) AND retired_seq IS NULL`, part)) if (!seen.has(r.entry_id)) before.add(r.entry_id);
      }
      todo = [...before];
    }
    return [...keys];
  }

  /** Every published version of an entry, with its period (pf, pt) and layer (pl). */
  #lives(c: Ctx, entryId: string): Promise<Live[]> {
    const read = () => c.db.all("SELECT p.id AS pid, p.layer AS pl, p.valid_from AS pf, p.valid_to AS pt, r.* FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id WHERE p.entry_id=? AND p.retired_seq IS NULL ORDER BY p.valid_from", [entryId]);
    if (!c.lives) return read();
    let live = c.lives.get(entryId);
    if (!live) c.lives.set(entryId, live = read());
    return live;
  }
  /** The newest text of an entry with nothing in force or to come, unless it was taken back. One that was only scheduled when the entry ended has no period left. */
  async #newest(c: Ctx, entryId: string, live: Live[]): Promise<Live | undefined> {
    if (live.some((p) => p.pt > c.now)) return undefined;
    return (await c.db.all("SELECT r.id AS pid, r.layer AS pl, r.valid_from AS pf, r.valid_to AS pt, r.* FROM akb_revision r JOIN akb_changeset cs ON cs.id=r.changeset_id WHERE r.entry_id=? AND cs.undone_seq IS NULL ORDER BY r.rev DESC LIMIT 1", [entryId]))[0];
  }
  /**
   * @internal Which version an edit with these dates, in this layer, would build on, as `#reach` says, and the number to send with it: its own where the guard asks for no more,
   * and otherwise the newest this caller may read. `back` holds what could come back of an entry that has ended. With `before`, all of it as things stood just before that change.
   */
  async _edited(actor: Actor, space: string, key: string, how: { valid?: Period; override?: boolean; correct?: boolean } = {}, before?: number): Promise<{ now: string; on?: Reached; base?: number; back: Reached[] }> {
    return this.#read(async (today) => {
      this.#allowed(actor, today.schema, space);
      const e = await this.#entry(today, space, key);
      if (!e) return { now: today.now, back: [] };
      const c: Ctx = before === undefined ? today : { ...today, now: must((await today.db.all("SELECT at FROM akb_event WHERE seq=?", [before]))[0], "an event").at };
      const live: Live[] = before === undefined ? await this.#lives(c, e.id) : await c.db.all("SELECT p.id AS pid, p.layer AS pl, p.valid_from AS pf, p.valid_to AS pt, r.* FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id WHERE p.entry_id=? AND p.published_seq<=? AND (p.retired_seq IS NULL OR p.retired_seq>?) ORDER BY p.valid_from", [e.id, before - 1, before - 1]);
      const op: Touch = { op: "update", key, base: 0, set: {}, valid: how.valid, override: how.override, correct: how.correct }, left = live.filter((p) => p.pt > c.now);
      const reach = this.#reach(c, live, op, c.schema.kind(e.kind).expiresDays, before === undefined ? await this.#newest(c, e.id, live) : undefined), { content } = reach;
      const can = (p: Live) => c.schema.canRead(actor.audience, p.audience), told = (p: Live): Reached => ({ rev: p.rev, from: p.pf === MIN_TIME ? null : p.pf, to: p.pt === MAX_TIME ? null : p.pt }), open = left.filter(can).map((p) => p.rev);
      const more = content && open.length > 0 && overtaken(op, content.rev, { max: Math.max(...live.map((p) => p.rev)), live: new Set(left.map((p) => p.rev)) }, reach) !== undefined;
      return { now: c.now, ...(content && can(content) ? { on: told(content), base: more ? Math.max(...open) : content.rev } : {}), back: reach.back.filter(can).map(told) };
    });
  }
  /**
   * @internal For the review screen: each part of a change beside the version it builds on, as `#reach` says. Given `was`, a change already
   * published, it answers as things stood just before that. The parts are followed in turn, since a later one may build on an earlier one.
   */
  async _grounds(actor: Actor, ops: readonly StoredOp[], was?: { seq: number; at: string }): Promise<Grounds[]> {
    return this.#read(async (now) => {
      const c: Ctx = was ? { ...now, now: was.at } : now, seq = was ? was.seq - 1 : LATEST, view = new View(c.schema), can = (a: string) => c.schema.canRead(actor.audience, a);
      type Step = Span & Version;
      type Stands = { kind: string; live: Step[]; last: Step | undefined; /** Its newest text, unless that was taken back. */ text: Step | undefined; /** Null for one made by this change, as in `#publish`. */ start: { max: number; live: Set<number> } | null; /** Rests on something this reader may not see. */ shut: boolean };
      const known = new Map<string, Stands>();
      const stands = async (space: string, key: string): Promise<Stands | undefined> => {
        const name = nameOf(space, key), e = known.has(name) ? undefined : await this.#entry(c, space, key);
        if (e) {
          const step = (r: Pick<RevisionRow, "id" | "rev" | "title" | "audience" | "tags" | "pinned" | "data">, pl: Layer, pf: string, pt: string): Step => ({ id: r.id, rev: r.rev, title: r.title, audience: r.audience, tags: parsed(r.tags), pinned: r.pinned === 1, data: parsed(r.data), pl, pf, pt });
          const live = (await c.db.all("SELECT p.layer AS pl, p.valid_from AS pf, p.valid_to AS pt, r.* FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id WHERE p.entry_id=? AND p.published_seq<=? AND (p.retired_seq IS NULL OR p.retired_seq>?) ORDER BY p.valid_from", [e.id, seq, seq])).map((r) => step(r, r.pl, r.pf, r.pt));
          const newest = async (undone: string, ...at: number[]) => { const [r] = await c.db.all(`SELECT r.* FROM akb_revision r JOIN akb_changeset cs ON cs.id=r.changeset_id WHERE r.entry_id=? AND cs.published_seq<=?${undone} ORDER BY r.rev DESC LIMIT 1`, [e.id, seq, ...at]); return r && step(r, r.layer, r.valid_from, r.valid_to); };
          const last = await newest(""), text = await newest(" AND (cs.undone_seq IS NULL OR cs.undone_seq>?)", seq);
          if (last) known.set(name, { kind: e.kind, live, last, text, start: { max: last.rev, live: new Set(live.filter((p) => p.pt > c.now).map((p) => p.rev)) }, shut: false });
        }
        return known.get(name);
      };
      /** May this reader be told that a change would now meet version `top`? */
      const tells = (s: Stands, top: number) => s.live.every((p) => can(p.audience)) && (top !== s.last?.rev || can(s.last.audience));
      const clear = (s: Stands, x: Stretch, layer?: Layer) => { s.live = cleared(s.live, x, layer); };
      const place = (s: Stands, v: Version, layer: Layer, pieces: Stretch[]) => {
        const rev = (s.last?.rev ?? 0) + 1, made: Step[] = pieces.map(([pf, pt]) => ({ ...v, id: `next ${rev}`, rev, pl: layer, pf, pt }));
        for (const x of pieces) clear(s, x, layer);
        s.live = [...s.live, ...made].sort((a, b) => a.pf < b.pf ? -1 : 1); s.last = s.text = made[0] ?? s.last;
      };
      // Whoever may see this change knows the names it gives. Text around them can hold others.
      const given = new Set(ops.flatMap((o) => { const data = o.op === "schema" || o.key === ERASED ? undefined : o.op === "update" ? o.set.data : o.op === "create" || o.op === "supersede" ? o.data : undefined; return data ? [...refsIn(data), ...[...c.schema.kinds.values()].flatMap((k) => view.related(k, data))] : []; }));
      const shown = async (space: string, kind: string, v: Version | undefined, from = now.now): Promise<Version | null> => {
        if (!v) return null;
        const k = c.schema.kind(kind), data = mapStrings(view.visible(k, v.data, v.audience, actor.audience), (s) => s.replace(UNSEEN, UNAVAILABLE)), names = view.seesAll(actor) ? [] : [...refsIn(data), ...view.related(k, data)].filter((n) => !given.has(n));
        const near = names.length ? await this.#slice(now, around(space), [...new Set(names)], LATEST, now.now) : undefined, name = (n: string) => !near || given.has(n) ? n : near.named(actor, space, n, from > now.now ? from : now.now, now.now);
        if (near) for (const f in k.relations) if (data[f]) { const left = [...new Set(textsIn(data[f]).flatMap((n) => name(n) ?? []))]; if (left.length) data[f] = left; else delete data[f]; }
        return { title: v.title, audience: v.audience, tags: v.tags, pinned: v.pinned, data: near ? mapStrings(data, (s) => s.replace(REF, (_: string, n: string) => { const as = name(n); return as ? `{{${as}}}` : UNAVAILABLE; })) : data };
      };
      const out: Grounds[] = [];
      for (const op of ops) {
        const g: Grounds = { kind: "", before: null, after: null, stale: [] };
        out.push(g);
        if (op.op === "schema" || op.key === ERASED) continue;
        const space = op.space ?? MAIN;
        this.#allowed(actor, c.schema, space);
        if (op.op === "create" || op.op === "supersede") {
          const [from, to] = this.#span(c, op), v: Version = { title: op.title, audience: op.audience ?? DEFAULT_AUDIENCE, tags: op.tags ?? [], pinned: op.pinned ?? false, data: op.data };
          for (const r of op.op === "supersede" ? op.replaces : []) {
            this.#allowed(actor, c.schema, r.space ?? MAIN);
            const s = await stands(r.space ?? MAIN, r.key), over: Touch = { op: "supersede", from, to };
            if (!s) continue;
            const reach = this.#reach(c, s.live, over, null, undefined), top = s.start ? overtaken(over, r.base, s.start, reach) : undefined;
            if (top !== undefined && !s.shut && tells(s, top)) g.stale.push({ key: nameOf(r.space ?? MAIN, r.key), base: r.base, now: top });
            clear(s, [from, to]);
          }
          const s: Stands = { kind: op.kind, live: [], last: undefined, text: undefined, start: null, shut: false };
          place(s, v, layerOf(op), [[from, to]]); known.set(nameOf(space, op.key), s);
          g.kind = op.kind; g.after = await shown(space, op.kind, v, from);
          continue;
        }
        const s = await stands(space, op.key), reach = s && this.#reach(c, s.live, op, c.schema.kind(s.kind).expiresDays, s.live.some((p) => p.pt > c.now) ? undefined : s.text), at = op.op === "retire" && op.from ? toTime(op.from) : c.now;
        const cut = reach && ([...reach.cut].sort((a, b) => b.pl - a.pl).find((p) => p.pf <= at && at < p.pt) ?? reach.cut[0]);
        // An entry whose creation was undone keeps its name and nothing of the text that was taken back.
        const base = s && (op.op === "update" ? reach?.content : cut) || (s?.last && { ...s.last, data: {} }), top = s?.start && reach ? overtaken(op, op.base, s.start, reach) : undefined;
        if (s && base && !can(base.audience)) s.shut = true;
        const open = s && !s.shut ? base : undefined;
        if (s && open) { g.kind = s.kind; g.before = await shown(space, s.kind, open, open.pf); if (top !== undefined && tells(s, top)) g.stale.push({ key: nameOf(space, op.key), base: op.base, now: top }); }
        if (op.op === "update") {
          const { set } = op, over = (b: Version | undefined): Version => ({ title: set.title ?? b?.title ?? "", audience: set.audience ?? b?.audience ?? DEFAULT_AUDIENCE, tags: set.tags ?? b?.tags ?? [], pinned: set.pinned ?? b?.pinned ?? false, data: patch(b?.data ?? {}, set.data) });
          const next = over(base);
          // What was published can be read in the history by those it is for, whatever it was made from.
          if (s && was && can(next.audience)) { g.kind = s.kind; g.after = await shown(space, s.kind, next, reach?.pieces[0]?.[0]); } else { const v = over(open); g.after = s && open ? await shown(space, s.kind, v, reach?.pieces[0]?.[0]) : { ...v, data: patch({}, set.data) }; }
          if (s && reach) place(s, next, layerOf(op), reach.pieces);
        } else if (op.op === "retire" && s) clear(s, [at, MAX_TIME]);
      }
      return out;
    });
  }
  /** `newest` is what `#newest` gives. */
  #reach<L extends Span>(c: Ctx, live: L[], op: Touch, expiresDays: number | null, newest: L | undefined): Reach<L> {
    const within = (list: L[], pieces: Stretch[]) => list.filter((p) => pieces.some(([a, b]) => p.pf < b && a < p.pt));
    if (op.op === "verify") return { pieces: [], cut: live.filter((p) => p.rev === op.base && p.pt > c.now), under: [], back: [] };
    if (op.op !== "update") { const pieces: Stretch[] = [[op.from ? toTime(op.from) : c.now, op.op === "supersede" ? op.to : MAX_TIME]]; return { pieces, cut: within(live, pieces), under: [], back: [] }; }
    const layer = layerOf(op), mine = live.filter((p) => p.pl === layer), standing = live.filter((p) => p.pl === STANDING);
    const from = op.valid?.from ? toTime(op.valid.from) : undefined, to = op.valid?.to ? toTime(op.valid.to) : undefined;
    // The period is as asked. What it says comes from now at the earliest, or a start in the past would undo everything done since.
    const at = from && from > c.now ? from : c.now;
    const covers = (list: L[]) => list.find((p) => p.pf <= at && at < p.pt), next = (list: L[]) => list.find((p) => p.pf > at);
    const own = covers(mine) ?? (from ? undefined : next(mine)) ?? (op.correct && !from ? mine.filter((p) => p.pt <= at).at(-1) : undefined);
    // Without dates, an edit applies from now on, wherever the version it edits applies. What is scheduled separately stays.
    // `correct` fixes a mistake for the whole time that version covered.
    const start = (p: L) => op.correct || p.pf > c.now ? p.pf : c.now;
    const pieces: Stretch[] = from || to || !own ? [[from ?? (own ? start(own) : c.now), to ?? (expiresDays ? addDays(from ?? c.now, expiresDays) : MAX_TIME)]]
      : mine.filter((p) => p.id === own.id && (op.correct || p.pt > c.now)).map((p): Stretch => [start(p), p.pt]);
    const ended = live.filter((p) => p.pt <= at).sort((a, b) => a.pt !== b.pt ? (a.pt < b.pt ? 1 : -1) : Number(b.pl === layer) - Number(a.pl === layer) || b.rev - a.rev)[0];
    const found = own ?? covers(standing) ?? next(standing), back = found ? (found.pt <= at ? [found] : []) : [newest, ended?.rev === newest?.rev ? undefined : ended].filter((p) => p !== undefined);
    return { content: found ?? back.find((p) => p.rev === op.base) ?? back[0] ?? live[0], back, pieces, cut: within(mine, pieces), under: layer ? within(standing, pieces) : [] };
  }
  /** When a new entry applies. */
  #span(c: Ctx, op: { op: string; kind: string; valid?: Period }): Stretch {
    const kind = c.schema.kind(op.kind), from = op.valid?.from ? toTime(op.valid.from) : op.op === "supersede" || kind.expiresDays ? c.now : MIN_TIME;
    return [from, op.valid?.to ? toTime(op.valid.to) : kind.expiresDays ? addDays(from, kind.expiresDays) : MAX_TIME];
  }

  async #decide(c: Ctx, actor: Actor, ops: ContentOp[], evidence: Evidence[], options: InternalOptions): Promise<{ need: Need; /** Those that may be looked at further. A change to what the caller may not read or write ends here, or a later problem would tell of it. */ ops: ContentOp[] }> {
    const { judge, blind, floor, need } = this.#bar(c, actor, evidence);
    // What this same change set already did to an entry, for the changes after it.
    const made = new Map<string, { kind: string; audiences: string[] }>();
    // An entry in a nearer space hides the one in `main` from everyone who looks there first. That is a change to what they read.
    const hides = async (space: string, key: string, [from, to]: Stretch) => {
      const e = space === MAIN ? undefined : await this.#entry(c, MAIN, key);
      if (!e) return;
      const under = (await this.#lives(c, e.id)).filter((p) => p.pt > c.now && p.pf < to && from < p.pt), seen = this.#may(actor, c.schema, MAIN), open = under.filter((p) => seen && c.schema.canRead(actor.audience, p.audience));
      for (const a of new Set(open.map((p) => p.audience))) judge("update", MAIN, key, e.kind, a, false);
      if (open.length && await this.#governs(c, e, space)) floor("policy");
      if (open.length < under.length) blind(key);
    };
    const look = async (space: string, key: string, op: Touch): Promise<{ kind: string; audiences: string[] }> => {
      this.#allowed(actor, c.schema, space);
      const id = `${space}/${key}`, m = made.get(id), e = await this.#entry(c, space, key);
      if (!e) { if (m) return m; throw new AkbError("NOT_FOUND", `no entry ${key} in ${space}`); }
      const live = await this.#lives(c, e.id), newest = await this.#newest(c, e.id, live), { content, cut, under, pieces } = this.#reach(c, live, op, c.schema.kind(e.kind).expiresDays, newest), near: RevisionRow[] = [...(content ? [content] : []), ...cut, ...under];
      const can = (p: { audience: string }) => c.schema.canRead(actor.audience, p.audience), left = live.filter((p) => p.pt > c.now);
      // A confirmation of anything but a version they may read is refused as any other wrong number is, or as a missing entry where they may not read what is in force.
      if (op.op === "verify" && !m && left.length && !cut.some(can)) {
        const open = left.filter(can).map((p) => p.rev), on = left.filter((p) => p.pf <= c.now).sort((a, b) => b.pl - a.pl)[0] ?? await newestOf(c.db, e.id);
        throw open.length && can(on) ? outdated(nameOf(space, key), Math.max(...open), op.base) : new AkbError("NOT_FOUND", `no entry ${key} in ${space}`);
      }
      if (!near.length) near.push(await newestOf(c.db, e.id));
      if (![...near, ...(newest ? [newest] : [])].every(can)) throw new AkbError("NOT_FOUND", `no entry ${key} in ${space}`);
      if (e.managed_by && e.managed_by !== options.package && e.managed_by !== options.from) throw new AkbError("MANAGED", `${nameOf(space, key)} is owned by package ${e.managed_by}; change it there and import again`);
      if (op.op !== "verify" && await this.#governs(c, e)) floor("policy");
      if (op.op === "update") for (const x of pieces) if (!holds(live, x)) await hides(space, key, x);
      return { kind: e.kind, audiences: [...new Set([...m?.audiences ?? [], ...near.map((r) => r.audience)])] };
    };
    const open: ContentOp[] = [];
    for (const op of ops) await attempt(c, op.key, async () => {
      const space = op.space ?? MAIN;
      c.schema.spaceType(space);
      // This ends the change here. What is looked at later is told by who may read the text, which the caller may not.
      const writes = (audience: string) => { if (!c.schema.canRead(actor.audience, audience)) throw new AkbError("DENIED", `${actor.id} cannot write for audience ${audience}; use ${[...c.schema.readable(actor.audience)].join(" or ")}`); };
      if (op.op === "create" || op.op === "supersede") {
        const audience = op.audience ?? DEFAULT_AUDIENCE, old: string[] = [];
        writes(audience);
        // A replacement must clear the bar of everything it replaces.
        if (op.op === "supersede") for (const r of op.replaces) {
          const [from, to] = this.#span(c, op), was = await look(r.space ?? MAIN, r.key, { op: "supersede", from, to });
          for (const a of was.audiences) judge("supersede", r.space ?? MAIN, r.key, was.kind, a, false);
          old.push(...was.audiences);
        }
        await hides(space, op.key, this.#span(c, op));
        judge(op.op, space, op.key, op.kind, audience, old.some((a) => !c.schema.canRead(audience, a)));
        made.set(`${space}/${op.key}`, { kind: op.kind, audiences: [audience] });
      } else {
        const was = await look(space, op.key, op), audience = (op.op === "update" && op.set.audience) || must(was.audiences[0], "a revision");
        writes(audience);
        for (const a of was.audiences) judge(op.op, space, op.key, was.kind, a, false);
        // The new text goes to `audience`. Anyone in it who could not read some of what it builds on is a wider reader.
        if (op.op === "update") {
          judge(op.op, space, op.key, was.kind, audience, op.set.audience !== undefined && was.audiences.some((a) => !c.schema.canRead(audience, a)));
          made.set(`${space}/${op.key}`, { kind: was.kind, audiences: [audience, ...was.audiences.filter((a) => a !== audience)] });
        }
      }
      open.push(op);
    });
    return { need: need(), ops: open };
  }
  /** May this caller see everything a change set says? */
  async #sees(c: Ctx, actor: Actor, cs: ChangeRow): Promise<boolean> { return (await this.#seen(c, actor, [cs])).has(cs.id); }
  /** The change sets under these ids that this caller may hear of, with who approved each. Who changed something and why is for staff, and only where they may see all of it. */
  async #told(c: Ctx, actor: Actor, ids: string[]): Promise<Map<string, { cs: ChangeRow; by: string[] }>> {
    const sets: ChangeRow[] = [], out = new Map<string, { cs: ChangeRow; by: string[] }>();
    if (!isStaff(c.schema, actor)) return out;
    for (const part of chunks([...new Set(ids)])) sets.push(...await c.db.all(`SELECT * FROM akb_changeset WHERE id IN (${marks(part.length)})`, part));
    const seen = await this.#seen(c, actor, sets);
    for (const cs of sets) if (seen.has(cs.id)) out.set(cs.id, { cs, by: [] });
    for (const part of chunks([...out.keys()])) for (const r of await c.db.all(`SELECT changeset_id, reviewer_id FROM akb_review WHERE decision='approve' AND changeset_id IN (${marks(part.length)}) ORDER BY at`, part)) out.get(r.changeset_id)?.by.push(r.reviewer_id);
    return out;
  }
  /** The ids of those change sets of which this caller may see everything they say. What decides that is asked for together. */
  async #seen(c: Ctx, actor: Actor, sets: ChangeRow[]): Promise<Set<string>> {
    const view = new View(c.schema), whole = view.seesAll(actor), can = (a: string) => c.schema.canRead(actor.audience, a), all = sets.map((cs) => ({ cs, ops: parsed(cs.ops) })), out = new Set<string>(), names = new Map<string, { id: string; keys: string[] }[]>();
    // An erased part has lost its name, but not what the change did to it. Whoever could not read all that was erased, or where nobody can tell, does not hear of it.
    const gone = new Map<string, boolean>(), erased = async (cs: ChangeRow, space: string) => {
      const known = gone.get(`${cs.id} ${space}`);
      if (known !== undefined) return known;
      const was = await c.db.all("SELECT r.audience FROM akb_revision r JOIN akb_entry e ON e.id=r.entry_id WHERE e.space=? AND r.erased_at IS NOT NULL AND e.id IN (SELECT entry_id FROM akb_publication WHERE published_seq=? OR retired_seq=? UNION SELECT v.entry_id FROM akb_revision v JOIN akb_verification x ON x.revision_id=v.id WHERE x.seq=?)", [space, cs.published_seq, cs.published_seq, cs.published_seq]);
      const open = was.length > 0 && was.every((r) => can(r.audience));
      gone.set(`${cs.id} ${space}`, open);
      return open;
    };
    // What was erased names no kind and no replacements any more. What was published may have been hidden since.
    const about = (cs: ChangeRow, o: ContentOp) => [...((o.op === "create" || o.op === "supersede") && o.kind && cs.status !== "published" ? [] : [o]), ...(o.op === "supersede" ? o.replaces ?? [] : [])];
    const standing = await this.#standing(c, whole ? [] : all.flatMap(({ cs, ops }) => ops.flatMap((o) => o.op === "schema" || !this.#may(actor, c.schema, o.space ?? MAIN) ? [] : about(cs, o))));
    // Each part also counts by its own versions, whatever the entry says today.
    const wrote = (cs: ChangeRow, o: ContentOp) => o.op === "update" && cs.status === "published";
    const versions = await this.#versions(c, whole ? [] : all.flatMap(({ cs, ops }) => ops.flatMap((o) => o.op === "schema" ? [] : about(cs, o).flatMap((r) => { const id = standing.get(nameOf(r.space ?? MAIN, r.key))?.e.id; return id && "base" in r ? [{ cs, id, base: r.base, wrote: wrote(cs, o) }] : []; }))));
    const open = async (cs: ChangeRow, ops: StoredOp[]): Promise<boolean> => {
      const made = new Map<string, { kind: string; audience?: string }>(), mine = new Map<string, string[]>();
      for (const o of ops) {
        // The rules themselves are for those who decide on them.
        if (o.op === "schema") { if (cs.author_id === actor.id || actor.roles?.some((r) => r === "owner" || parsed(cs.review_by).includes(r))) continue; return false; }
        const first = o.op === "create" || o.op === "supersede" ? o : undefined, set = o.op === "update" ? o.set : undefined;
        if (!this.#may(actor, c.schema, o.space ?? MAIN)) return false;
        if (whole) continue;
        let kind = first?.kind, audiences = [first?.audience ?? DEFAULT_AUDIENCE];
        for (const r of about(cs, o)) {
          const found = standing.get(nameOf(r.space ?? MAIN, r.key));
          // Perhaps an entry made earlier in this same change set.
          if (!found) { const m = r === o ? made.get(`${o.space ?? MAIN}/${o.key}`) : undefined; if (m) { kind = m.kind; audiences = [set?.audience ?? m.audience ?? DEFAULT_AUDIENCE]; } else if (cs.status === "published" && !(await erased(cs, r.space ?? MAIN))) return false; continue; }
          const { e, lives } = found; let held: { audience: string }[] = lives.length ? lives : found.last;
          // For text that anyone could read, what is in force decides, or it would show that a hidden version is to follow.
          if (r === o && first) { const on = lives.filter((p) => p.pf <= c.now).sort((a, b) => b.pl - a.pl)[0]; if (on) held = [on]; }
          // Until it is published, no version stands for what this change set makes itself. Those it made of this entry in the parts before were judged there.
          // An entry it made has no version that could have been read, so a base says nothing there. For any other, it has to be the number that one of them will get.
          const id = `${r.space ?? MAIN}/${r.key}`, before = mine.get(id) ?? [], fresh = made.has(id) && !wrote(cs, o);
          let own = "base" in r ? fresh ? before : versions(cs, e.id, r.base, wrote(cs, o)) : [];
          if ("base" in r && !own.length && before.length && cs.status !== "published") { const last = await highest(c.db, "akb_revision", "rev", "entry_id=?", [e.id]); if (r.base > last && r.base <= last + before.length) own = before; }
          // Where the version a part is about is not to be found, nobody can tell whose it was.
          if (held.some((p) => !can(p.audience)) || ("base" in r && !own.length) || !own.every(can)) return false;
          if (r === o && !first) { kind = e.kind; audiences = wrote(cs, o) ? own : [set?.audience ?? before.at(-1) ?? must(held[0], "a revision").audience]; if (set) mine.set(id, [...before, set.audience ?? before.at(-1) ?? must(own[0], "a version")]); }
        }
        if (first?.kind) { made.set(`${o.space ?? MAIN}/${o.key}`, first); mine.set(`${o.space ?? MAIN}/${o.key}`, audiences); }
        if (!audiences.every(can)) return false;
        if (kind) for (const f of Object.keys(first?.data ?? set?.data ?? {})) for (const a of audiences) if (!can(view.fieldAudience(c.schema.kind(kind), f, a))) return false;
        // Text names other entries too, and one of those may have been hidden since. Its author has read it already.
        const data = first?.data ?? set?.data;
        if (kind && data && cs.author_id !== actor.id) { const list = names.get(o.space ?? MAIN) ?? []; list.push({ id: cs.id, keys: [...refsIn(data), ...view.related(c.schema.kind(kind), data)] }); names.set(o.space ?? MAIN, list); }
      }
      return true;
    };
    for (const { cs, ops } of all) if (await open(cs, ops)) out.add(cs.id);
    for (const [space, asked] of names) {
      const no = await this.#unknown(c, actor, space, asked.flatMap((x) => out.has(x.id) ? x.keys : []));
      for (const x of asked) if (x.keys.some((k) => no.has(k))) out.delete(x.id);
    }
    return out;
  }
  /**
   * Who may read the versions that these parts of change sets are about. For a published edit those are the versions it wrote.
   * For anything else they are the base it names and, once published, what it took out of force. Asked for together, like `#standing`.
   */
  async #versions(c: Ctx, parts: { cs: ChangeRow; id: string; base: number; wrote: boolean }[]): Promise<(cs: ChangeRow, id: string, base: number, wrote: boolean) => string[]> {
    const found = new Map<string, string[]>(), add = (name: string, audience: string) => { const list = found.get(name) ?? []; list.push(audience); found.set(name, list); };
    const ids = (wrote: boolean) => chunks([...new Set(parts.flatMap((x) => x.wrote === wrote ? [x.id] : []))]), bases = chunks([...new Set(parts.flatMap((x) => x.wrote ? [] : [x.base]))]);
    const sets = chunks([...new Set(parts.flatMap((x) => x.wrote ? [x.cs.id] : []))]), seqs = chunks([...new Set(parts.flatMap((x) => x.wrote ? [] : x.cs.published_seq ?? []))]);
    for (const part of ids(true)) for (const some of sets) for (const r of await c.db.all(`SELECT entry_id, changeset_id, audience FROM akb_revision WHERE entry_id IN (${marks(part.length)}) AND changeset_id IN (${marks(some.length)})`, [...part, ...some])) add(`${r.entry_id} wrote ${r.changeset_id}`, r.audience);
    for (const part of ids(false)) {
      for (const some of bases) for (const r of await c.db.all(`SELECT entry_id, rev, audience FROM akb_revision WHERE entry_id IN (${marks(part.length)}) AND rev IN (${marks(some.length)})`, [...part, ...some])) add(`${r.entry_id} ${r.rev}`, r.audience);
      for (const some of seqs) for (const r of await c.db.all(`SELECT p.entry_id, p.retired_seq, r.audience FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id WHERE p.entry_id IN (${marks(part.length)}) AND p.retired_seq IN (${marks(some.length)})`, [...part, ...some])) add(`${r.entry_id} cut ${r.retired_seq}`, r.audience);
    }
    return (cs, id, base, wrote) => wrote ? found.get(`${id} wrote ${cs.id}`) ?? [] : [...found.get(`${id} ${base}`) ?? [], ...found.get(`${id} cut ${cs.published_seq}`) ?? []];
  }
  /**
   * The entries under these names, each with who may read what is in force or to come, or else its last version.
   * Asked for together, in parts, and good only inside the transaction that asked.
   */
  async #standing(c: Ctx, names: { space?: string; key: string }[]) {
    const out = new Map<string, Standing>(), byId = new Map<string, Standing>();
    const spaces = new Map<string, Set<string>>();
    for (const { space = MAIN, key } of names) spaces.set(space, (spaces.get(space) ?? new Set()).add(key));
    for (const [space, keys] of spaces) for (const part of chunks([...keys]))
      for (const e of await c.db.all(`SELECT * FROM akb_entry WHERE space=? AND key IN (${marks(part.length)})`, [space, ...part])) { const one: Standing = { e, lives: [], last: [] }; out.set(nameOf(space, e.key), one); byId.set(e.id, one); }
    for (const part of chunks([...byId.keys()]))
      for (const p of await c.db.all(`SELECT p.entry_id, p.layer AS pl, p.valid_from AS pf, p.valid_to AS pt, r.audience FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id WHERE p.entry_id IN (${marks(part.length)}) AND p.retired_seq IS NULL AND p.valid_to>? ORDER BY p.valid_from`, [...part, c.now])) byId.get(p.entry_id)?.lives.push(p);
    for (const part of chunks([...byId].flatMap(([id, x]) => x.lives.length ? [] : [id])))
      for (const r of await c.db.all(`SELECT r.entry_id, r.audience FROM akb_entry e JOIN akb_revision r ON r.entry_id=e.id WHERE e.id IN (${marks(part.length)}) AND r.rev=(SELECT MAX(x.rev) FROM akb_revision x WHERE x.entry_id=e.id)`, part)) { const one = byId.get(r.entry_id); if (one) one.last = [r]; }
    return out;
  }
  /** Those of these names that lead to something this caller may not know of, or did before it was replaced. */
  async #unknown(c: Ctx, actor: Pick<Actor, "audience" | "spaces">, space: string, keys: string[]): Promise<Set<string>> {
    if (!keys.length || new View(c.schema).seesAll(actor)) return new Set();
    const near = await this.#slice(c, around(space), [...new Set(keys)], LATEST, c.now);
    return new Set(keys.filter((k) => { const n = near.named(actor, space, k, c.now); return n === null || (n !== undefined && n !== k); }));
  }
  /** A change set as this caller may read it. Every view of one goes through here, after `#sees`. */
  async #shown(c: Ctx, actor: Actor, cs: ChangeRow): Promise<{ ops: StoredOp[]; evidence: Evidence[] }> {
    const evidence: Evidence[] = [], ops: StoredOp[] = [], view = new View(c.schema), whose = cs.author_id === actor.id || view.seesAll(actor);
    // Where text can be erased, a name that leads nowhere may be that of something this caller could not know of, unless this very change makes it.
    const makes = new Set(parsed(cs.ops).flatMap((o) => o.op === "create" || o.op === "supersede" ? [nameOf(o.space ?? MAIN, o.key)] : []));
    const gone = async (space: string, keys: string[]) => { const out = new Set<string>(); if (!whose && c.schema.erasable(space)) for (const k of keys) if (!makes.has(nameOf(space, k)) && !makes.has(k) && !(await this.#entry(c, space, k)) && !(await this.#entry(c, MAIN, k))) out.add(k); return out; };
    for (const e of parsed(cs.evidence)) { const n = e.type === "entry" ? named(e.ref) : undefined; if (!n || !((await this.#unknown(c, actor, n.space, [n.key])).size || (await gone(n.space, [n.key])).size)) evidence.push(e); }
    for (const o of parsed(cs.ops)) {
      if (o.op === "schema" || o.key === ERASED) { ops.push(o); continue; }
      const space = o.space ?? MAIN, apart = "distinct_from" in o ? o.distinct_from : undefined, no = await this.#unknown(c, actor, space, apart ?? []);
      const whole = o.op === "update" && cs.author_id !== actor.id ? await this.#filled(c, actor, cs, o) : undefined;
      const op: ContentOp = whole && o.op === "update" ? { ...o, set: { ...o.set, data: whole } } : { ...o };
      const data = op.op === "update" ? op.set.data : op.op === "create" || op.op === "supersede" ? op.data : undefined, kind = data && ("kind" in op ? op.kind : (await this.#entry(c, space, op.key))?.kind);
      const lost = await gone(space, [...apart ?? [], ...refsIn(data), ...(data && kind ? view.related(c.schema.kind(kind), data) : []), ...(op.op === "supersede" ? op.replaces.map((r) => r.key) : [])]);
      if (lost.size) {
        const bare = data && mapStrings(data, (s) => lost.has(s) ? ERASED : s.replace(REF, (as: string, k: string) => lost.has(k) ? UNAVAILABLE : as));
        if (bare && op.op === "update") op.set = { ...op.set, data: bare }; else if (bare && (op.op === "create" || op.op === "supersede")) op.data = bare;
        if (op.op === "supersede") op.replaces = op.replaces.map((r) => lost.has(r.key) ? { ...r, key: ERASED } : r);
      }
      const left = apart?.filter((k) => !no.has(k) && !lost.has(k));
      if ("distinct_from" in op) { if (left?.length) op.distinct_from = left; else delete op.distinct_from; }
      // When a version applied, and which fields it had, is for those who may read that version, not for all who may read what this change made of it.
      if (op.op === "update" && (op.read || Object.values(op.set.data ?? {}).includes(null))) {
        const e = await this.#entry(c, space, op.key), [was] = e ? await c.db.all("SELECT audience FROM akb_revision WHERE entry_id=? AND rev=?", [e.id, op.base]) : [];
        if (!was || !c.schema.canRead(actor.audience, was.audience)) { delete op.read; if (op.set.data) op.set = { ...op.set, data: patch({}, op.set.data) }; }
      }
      ops.push(op);
    }
    return { ops, evidence };
  }
  /** An update with the names that its author could only see marks for, each from the version of this same entry that the mark cites. A mark that is no such thing stays. */
  async #restored(c: Ctx, author: Pick<Actor, "audience" | "spaces">, space: string, key: string, data: Json, /** Its author is writing it now, so it holds only marks for what is hidden from them. */ now = false): Promise<Json> {
    const names = new Map<string, string>();
    for (const [mark, from, n] of strings(data).flatMap((s) => [...s.matchAll(UNSEEN)])) {
      const v = from ? named(from) : undefined, k = mark && v?.rev !== undefined && cite(space, key, v.rev) === from ? placesIn((await this.#version(c, author, space, key, v.rev))?.data ?? {})[Number(n) - 1] : undefined;
      if (mark && k && (!now || (await this.#unknown(c, author, space, [k])).size)) names.set(mark, `{{${k}}}`);
    }
    return names.size ? mapStrings(data, (s) => s.replace(UNSEEN, (mark) => names.get(mark) ?? mark)) : data;
  }
  /** The same for someone else who reads the change, if they may know every name in it. Otherwise nothing, and the marks stay. */
  async #filled(c: Ctx, actor: Actor, cs: ChangeRow, op: Extract<ContentOp, { op: "update" }>): Promise<Json | undefined> {
    const data = op.set.data, author = parsed(cs.options).author, space = op.space ?? MAIN;
    if (!data || !author) return;
    const full = await this.#restored(c, author, space, op.key, data);
    return full === data || (await this.#unknown(c, actor, space, refsIn(full))).size ? undefined : full;
  }
  /** Refuses marks that stand for nothing. Text of this entry that only looks like one, from before they were refused, may stay. */
  async #unmarked(c: Ctx, said: JsonValue | undefined, e?: EntryRow) {
    const found = strings(said).flatMap((s) => s.match(MARKLIKE) ?? []);
    if (!found.length) return;
    const had = e ? (await c.db.all("SELECT title, tags, data FROM akb_revision WHERE entry_id=?", [e.id])).flatMap((r) => [r.title, ...strings(parsed(r.tags)), ...strings(parsed(r.data))]) : [];
    if (found.some((m) => !had.some((s) => s.includes(m)))) throw unread();
  }

  /** Take back a change of your own that is still waiting. */
  async withdraw(actor: Actor, id: string): Promise<void> {
    this.assertActor(actor);
    await this.#write(async (c) => {
      const [cs] = await c.db.all("SELECT status FROM akb_changeset WHERE id=? AND author_id=?", [id, actor.id]);
      if (!cs) throw new AkbError("NOT_FOUND", `no change set ${id} of yours`);
      if (cs.status !== "pending") throw new AkbError("NOT_PENDING", `this change set is already ${cs.status}`);
      await c.db.all("UPDATE akb_changeset SET status='withdrawn' WHERE id=?", [id]);
      await this.#event(c, actor, "changeset.withdrawn", id, {});
    });
  }

  /** Who has to approve a waiting change. If the approval setting became stricter after it was filed, the stricter one counts. */
  async #wants(c: Ctx, actor: Actor, cs: ChangeRow): Promise<Need> {
    const { floor, need } = this.#bar(c, actor, []);
    for (const o of parsed(cs.ops)) {
      if (o.op === "schema") { floor("policy"); continue; }
      const space = o.space ?? MAIN, kind = o.op === "create" || o.op === "supersede" ? o.kind : (await this.#entry(c, space, o.key))?.kind;
      floor(kind && c.schema.kind(kind).governed ? "policy" : c.schema.shared(space) ? "knowledge" : "memory");
    }
    const stricter = need();
    return stricter.reviews > cs.reviews_needed ? stricter : { reviews: cs.reviews_needed, by: parsed(cs.review_by) };
  }
  /** What keeps this caller from reviewing a waiting change. The review screen shows it, and `review` refuses with it. */
  async #bars(c: Ctx, actor: Actor, cs: ChangeRow, by: string[]): Promise<AkbError | undefined> {
    if (actor.kind !== "human") return new AkbError("DENIED", "only a person can review");
    if (cs.author_id === actor.id) return new AkbError("DENIED", "you cannot review your own change");
    if (by.length && !by.some((r) => actor.roles?.includes(r))) return new AkbError("DENIED", `needs a reviewer with role ${by.join(" or ")}`);
    if ((await c.db.all("SELECT 1 FROM akb_review WHERE changeset_id=? AND reviewer_id=?", [cs.id, actor.id])).length) return new AkbError("EXISTS", "you already reviewed this");
    return undefined;
  }

  /** Approve or reject. People only, never the author. Publishes when enough have approved. */
  async review(actor: Actor, id: string, decision: Decision, comment = ""): Promise<{ status: string; approvals: number; needed: number; seq: number | null; why?: string }> {
    this.assertActor(actor);
    if (actor.kind !== "human") throw new AkbError("DENIED", "only a person can review");
    comment = tidy(comment);
    unmarked(comment);
    const result = await this.#write(async (c) => {
      const [cs] = await c.db.all("SELECT * FROM akb_changeset WHERE id=?", [id]);
      if (!cs || !(await this.#sees(c, actor, cs))) throw new AkbError("NOT_FOUND", `no change set ${id}`);
      if (cs.status !== "pending") throw new AkbError("NOT_PENDING", `this change set is already ${cs.status}`);
      const want = await this.#wants(c, actor, cs);
      const raised = want.reviews > cs.reviews_needed;
      if (raised) { cs.reviews_needed = want.reviews; await c.db.all("UPDATE akb_changeset SET reviews_needed=?, review_by=? WHERE id=?", [want.reviews, stored(want.by), id]); }
      const no = await this.#bars(c, actor, cs, want.by);
      if (no) throw no;
      const said = { changeset_id: id, reviewer_id: actor.id, decision, comment, at: c.now };
      await insert(c.db, "akb_review", said);
      await this.#event(c, actor, `changeset.${decision}`, id, { review: reviewRow(cs, said), ...(raised ? { reviews_needed: want.reviews, review_by: want.by } : {}) });
      if (decision === "reject") { await c.db.all("UPDATE akb_changeset SET status='rejected' WHERE id=?", [id]); return { status: "rejected", approvals: 0, needed: cs.reviews_needed, seq: null }; }
      const approvals = await tally(c.db, "akb_review", "changeset_id=? AND decision='approve'", [id]);
      if (approvals < cs.reviews_needed) return { status: "pending", approvals, needed: cs.reviews_needed, seq: null };
      await c.db.all("SAVEPOINT publish_it");
      try {
        const { seq } = await this.#publish(c, cs, actor);
        return { status: "published", approvals, needed: cs.reviews_needed, seq };
      } catch (e) {
        // The knowledge base moved on since this was written. Keep the record, publish nothing, and say why.
        if (!(e instanceof AkbError)) throw e;
        await c.db.all("ROLLBACK TO SAVEPOINT publish_it");
        const why = `${e.code}: ${e.message}`;
        await c.db.all("UPDATE akb_changeset SET status='stale', stale_why=? WHERE id=?", [why, id]);
        await this.#event(c, actor, "changeset.stale", id, { code: e.code, why: whyRow(cs, why) });
        return { status: "stale", approvals, needed: cs.reviews_needed, seq: null, why: e.message };
      }
    });
    // An approved schema is in force from here on, in `kb.schema` too.
    if (result.status === "published") await this.#read(async () => {});
    return result;
  }

  /** @internal Whether a change set that this caller sent for this reason still waits. Nothing of what it says is told, so this also holds for one they may no longer see. */
  async _waits(actor: Actor, reason: string): Promise<boolean> { return this.#read(async (c) => (await c.db.all("SELECT 1 FROM akb_changeset WHERE status='pending' AND author_id=? AND reason=?", [actor.id, reason])).length > 0); }
  /** Change sets waiting for people. Only those whose every part the caller may see; agents see only their own. */
  async pending(actor: Actor) {
    return this.#read(async (c) => {
      const out = [];
      for (const r of await c.db.all("SELECT * FROM akb_changeset WHERE status='pending' ORDER BY id")) {
        if ((actor.kind === "agent" && r.author_id !== actor.id) || !(await this.#sees(c, actor, r))) continue;
        const approved = (await c.db.all("SELECT reviewer_id FROM akb_review WHERE changeset_id=? AND decision='approve' ORDER BY at", [r.id])).map((x) => x.reviewer_id);
        const want = await this.#wants(c, actor, r), no = await this.#bars(c, actor, r, want.by);
        const { ops, evidence } = await this.#shown(c, actor, r);
        out.push({ id: r.id, author: r.author_id, reason: r.reason, run: r.run, ops: dressed<K>(ops), evidence, reviews_needed: want.reviews, review_by: want.by, approved_by: approved, created_at: r.created_at,
          /** Why this caller cannot review it. Null when they can. */ barred: no?.message ?? null });
      }
      return out;
    });
  }

  /** Change sets that were published, newest first, for looking back and undoing. Only those whose every part the caller may see; agents see only their own. */
  async published(actor: Actor, opts: { limit?: number; /** For reading page by page: the `seq` of the last one before. */ before?: number } = {}): Promise<{ id: string; seq: number; author: string; reason: string; at: string; run: string | null; evidence: Evidence[]; ops: Op<K>[]; approved_by: string[]; undone: boolean }[]> {
    this.assertActor(actor);
    const limit = count(opts.limit, PAGE.published), { before } = opts;
    if (before !== undefined && !Number.isSafeInteger(before)) throw new AkbError("INVALID", "before is the seq of a change");
    // No change has a higher number than the last one, so asking from further on is asking for the newest.
    return this.#read(async (c) => {
      const out = [];
      for (let from = Math.min(before ?? LATEST, LATEST), more = isStaff(c.schema, actor); more;) {
        const part = await c.db.all("SELECT * FROM akb_changeset WHERE status='published' AND published_seq<? ORDER BY published_seq DESC LIMIT ?", [from, PART.changes]);
        const seen = await this.#seen(c, actor, part.filter((r) => actor.kind !== "agent" || r.author_id === actor.id));
        for (const r of part) {
          from = must(r.published_seq, "a change");
          if (!seen.has(r.id)) continue;
          const [event] = await c.db.all("SELECT at FROM akb_event WHERE seq=?", [from]);
          const { ops, evidence } = await this.#shown(c, actor, r);
          out.push({ id: r.id, seq: from, author: r.author_id, reason: r.reason, at: must(event, "a change").at, run: r.run, evidence, ops: dressed<K>(ops),
            approved_by: (await c.db.all("SELECT reviewer_id FROM akb_review WHERE changeset_id=? AND decision='approve' ORDER BY at", [r.id])).map((x) => x.reviewer_id), undone: r.undone_seq !== null });
          if (out.length === limit) return out;
        }
        more = part.length === PART.changes;
      }
      return out;
    });
  }

  /** A copy in memory, history and waiting changes included, for trying things out. Nothing done to it reaches this store. Close it after use. */
  async rehearse(): Promise<Akb<K>> {
    const copy = await Akb.restore<K>(sqlite(":memory:"), await this.dump(), { clock: this.#opts.clock, embedder: this.#opts.embedder, checkEvidence: this.#opts.checkEvidence });
    copy.#rehearsal = true;
    return copy;
  }
  /** @internal Publishes a waiting change without its reviewers. Only in a copy made by `rehearse`, where nothing is at stake. */
  async _publishRehearsal(actor: Actor, id: string): Promise<void> {
    if (!this.#rehearsal) throw new AkbError("DENIED", "only a rehearsal publishes without reviewers");
    await this.#write(async (c) => {
      const [cs] = await c.db.all("SELECT * FROM akb_changeset WHERE id=? AND status='pending'", [id]);
      if (!cs || !(await this.#sees(c, actor, cs))) throw new AkbError("NOT_FOUND", `no change set ${id}`);
      await this.#publish(c, cs, actor);
    });
    await this.#read(async () => {}); // it may have been a schema
  }

  // ---------------------------------------------------------------- publishing
  async #publish(c: Ctx, cs: ChangeRow, actor: Actor, /** It is being submitted, so the log does not have it yet. */ filing = false): Promise<{ seq: number; citations: string[] }> {
    const seq = await this.#nextSeq(c), all = parsed(cs.ops), options = parsed(cs.options), schema = all.find((o) => o.op === "schema");
    await attempt(c, undefined, () => unmarked(cs.reason, cs.run ?? undefined, cs.idempotency_key ?? undefined, schema && canonical(schema.schema), ...parsed(cs.evidence).flatMap((e) => Object.values(e))));
    // A schema is always proposed on its own.
    if (schema) return this.#adopt(c, cs, actor, schema);
    const ops = all.filter((o) => o.op !== "schema");
    c.empty = 0;
    const touched = new Set<string>(), places = new Map<string, string>(), citations: string[] = [], hashes: string[] = [], verified: string[] = [], ties: { e: EntryName; field: string; key: string; reader: string; at: string; /** Said by this change, not carried over from the version before. */ fresh: boolean }[] = [], own = new Set<string>();
    // Read before anything is written, so the copy in memory never holds half a change.
    const snap = ops.some((o) => o.op === "retire") ? await this.#sync(c.db, "now", true) : undefined;
    // Only ending something takes it away. What it had replaced a moment before, in this same change, counts as well.
    const naming = snap?.naming(new Set(ops.flatMap((o) => [o, ...(o.op === "supersede" ? o.replaces : [])]).flatMap((o) => snap.find(o.space ?? MAIN, o.key)?.id ?? []))) ?? [];
    // Refusals may reach the reviewer and the author, so they name only what both may read.
    const readers: Pick<Actor, "audience" | "spaces">[] = [actor, ...(options.author && c.schema.audiences().includes(options.author.audience) ? [options.author] : [])];
    const see: See = (space, audience) => readers.every((r) => this.#may(r, c.schema, space) && c.schema.canRead(r.audience, audience));
    const newest = (id: string) => newestOf(c.db, id);
    const seesEntry = async (e: EntryRow) => { const held: { audience: string }[] = (await this.#lives(c, e.id)).filter((p) => p.pt > c.now); return (held.length ? held : [await newest(e.id)]).every((p) => see(e.space, p.audience)); };
    // An imported pack is not human-checked just because a person ran the import.
    const trust = options.imported ? "machine" : cs.author_kind === "human" || cs.reviews_needed > 0 ? "human" : "machine";
    /** How each entry stood before this change set: its newest revision, those in force or scheduled, and every period. Null for entries it made. */
    const start = new Map<string, { max: number; live: Set<number>; periods: Live[]; last: RevisionRow } | null>();
    const author = must(readers.at(-1), "a reader"), known = (p: { audience: string }) => c.schema.canRead(author.audience, p.audience);
    // The event with which a change that waited was sent.
    const sent = cs.reviews_needed && !filing ? await highest(c.db, "akb_event", "seq", "action='changeset.submitted' AND object_id=?", [cs.id]) : 0;
    type Then = { /** How the entry stood when this was sent. */ before: (Span & { audience: string })[]; /** The same after the parts of this change so far, had it been published then. */ next: Span[] };
    const stood = new Map<string, Then>();
    /** What one part of a change that waited would have done when it was sent. `most` is all that an edit without dates may apply for, unless the entry had ended by then. */
    const asSent = async (e: EntryRow, op: Touch): Promise<{ before: Then["before"]; most: Stretch[] | undefined }> => {
      let was = stood.get(e.id);
      if (!was) {
        const before = await c.db.all("SELECT r.id, r.rev, p.layer AS pl, p.valid_from AS pf, p.valid_to AS pt, r.audience FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id WHERE p.entry_id=? AND p.published_seq<=? AND (p.retired_seq IS NULL OR p.retired_seq>?) ORDER BY p.valid_from", [e.id, sent, sent]);
        stood.set(e.id, was = { before, next: before });
      }
      const { before, next } = was, at = cs.created_at, { pieces } = this.#reach({ ...c, now: at }, next, op, c.schema.kind(e.kind).expiresDays, undefined);
      if (op.op !== "update") { was.next = pieces.reduce((l, x) => cleared(l, x), next); return { before, most: undefined }; }
      const pl = layerOf(op), id = uuidv7(Date.parse(at));
      was.next = [...pieces.reduce((l, x) => cleared(l, x, pl), next), ...pieces.map(([pf, pt]): Span => ({ id, rev: op.base, pl, pf, pt }))].sort((a, b) => a.pf < b.pf ? -1 : 1);
      return { before, most: !op.valid?.from && !op.valid?.to && next.some((p) => p.pl === pl && p.pt > at) ? pieces : undefined };
    };
    /**
     * Does the entry still apply as the author of this change could know? Ending it makes no revision, so only the period they read tells, or
     * for a change that waited, the log. What they may not read counts for nothing, so no answer here tells of it, and no guess can test it.
     */
    const lasts = (op: Touch, pieces: Stretch[], all: Live[], then: Awaited<ReturnType<typeof asSent>> | undefined): boolean => {
      const periods = all.filter(known);
      if (op.op === "update" && op.read) {
        const from = op.read.from === null ? MIN_TIME : toTime(op.read.from), to = op.read.to === null ? MAX_TIME : toTime(op.read.to);
        if (!periods.some((p) => p.rev === op.base && p.pf === from && p.pt === to)) return false;
      }
      if (!then) return true;
      const most = then.most?.map(([pf, pt]) => ({ pf, pt }));
      if (most && !pieces.every((x) => holds(most, x))) return false;
      return pieces.every(([a, b]) => holds(periods, [a, b]) || then.before.filter(known).every((p) => holds(periods, [p.pf > a ? p.pf : a, p.pt < b ? p.pt : b])));
    };
    const base = async (space: string, op: Touch & { key: string }, rev: number): Promise<{ e: EntryRow; reach: Reach }> => {
      const e = await this.#entry(c, space, op.key);
      if (!e) throw new AkbError("NOT_FOUND", `no entry ${op.key} in ${space}`);
      const next = await this.#next(c, e.id);
      const live = await this.#lives(c, e.id), reach = this.#reach(c, live, op, c.schema.kind(e.kind).expiresDays, await this.#newest(c, e.id, live));
      // Until its successor takes over, an entry can still be changed for the time it has left.
      const its = live.some((p) => p.pt > c.now) && (op.op === "verify" || op.op === "retire" || (op.op === "update" && reach.pieces.every((x) => holds(live, x))));
      if (next && !its) { if (!(await seesEntry(next))) throw new AkbError("NOT_FOUND", `no entry ${op.key} in ${space}`); throw new AkbError("SUPERSEDED", `${nameOf(space, op.key)} was replaced by ${nameOf(next.space, next.key)}; change that instead`, { key: next.key }); }
      if (!start.has(e.id)) { const last = await newest(e.id); start.set(e.id, { max: last.rev, live: new Set(live.filter((p) => p.pt > c.now).map((p) => p.rev)), periods: live, last }); }
      const s = start.get(e.id);
      if (s) {
        // A confirmation may name a version that this same change makes. Its number is the one it had when this was sent only if the entry got no other since. An erasure keeps the numbers, and a restored store has the same log.
        const had = sent && op.op === "verify" ? await highest(c.db, "akb_revision", "rev", "entry_id=? AND changeset_id IN (SELECT id FROM akb_changeset WHERE published_seq<=?)", [e.id, sent]) : s.max;
        const current = overtaken(op, rev, s, reach) ?? (had < s.max && rev > had ? s.max : undefined);
        if (current !== undefined) {
          // Every version counts for the guard, and only those that all who hear of it may read for what it says.
          const open = [...s.periods, s.last].filter((p) => see(e.space, p.audience)).map((p) => p.rev), told = open.includes(current) ? current : Math.max(0, ...open.filter((r) => s.live.has(r)));
          throw told ? outdated(nameOf(space, op.key), told, rev) : hidden();
        }
        const then = sent ? await asSent(e, op) : undefined;
        if ((op.op === "update" || op.op === "supersede") && !lasts(op, reach.pieces, s.periods, then)) throw [...s.periods, await newest(e.id)].some((p) => see(e.space, p.audience)) ? outdated(nameOf(space, op.key), rev, rev) : hidden();
      }
      touched.add(e.id); places.set(e.id, typeOf(e.space));
      return { e, reach };
    };
    const write = async (e: EntryName, f: { title: string; audience: string; tags: string[]; pinned: boolean; data: Json; layer: Layer; pieces: Stretch[]; first?: boolean; was?: { audience: string; data: Json }; /** Names its author gave without knowing them, as "field key". */ guessed?: string[] }) => {
      const kind = c.schema.kind(e.kind), type = c.schema.spaceType(e.space);
      if (!kind.spaces.includes(type)) throw new AkbError("INVALID", `${e.kind} cannot live in a ${type} space`, { allowed: kind.spaces });
      if (!f.title?.trim()) refuse(c, new AkbError("INVALID", `${nameOf(e.space, e.key)}: title is required`));
      c.schema.readable(f.audience);
      if (!f.pieces.every(([a, b]) => a < b)) throw new AkbError("INVALID_TIME", `${nameOf(e.space, e.key)}: the period ends before it starts`);
      const data = await attempt(c, undefined, () => c.schema.check(e.kind, f.data)) ?? f.data;
      this.#named(c, kind, "title", f.title);
      for (const t of f.tags) this.#named(c, kind, "tag", t);
      for (const [x, d] of Object.entries(kind.fields)) if (d["x-akb-name"] && typeof data[x] === "string") this.#named(c, kind, x, data[x]);
      if (kind.inline && refsIn(data).length) refuse(c, new AkbError("INVALID", `${nameOf(e.space, e.key)}: a ${e.kind} cannot embed another entry`));
      const rev = f.first ? 1 : await highest(c.db, "akb_revision", "rev", "entry_id=?", [e.id]) + 1;
      const id = uuidv7(Date.parse(c.now)), s = salt();
      const identity = identityOf(kind, e.key, data), from = must(f.pieces[0], "a period")[0], to = must(f.pieces.at(-1), "a period")[1];
      const row = { entry: e.id, rev, title: f.title, audience: f.audience, tags: [...new Set(f.tags)].sort(), pinned: f.pinned, layer: f.layer, from, to, data };
      const hash = sha256(s + revisionText(row));
      await insert(c.db, "akb_revision", { id, entry_id: e.id, rev, title: f.title, audience: f.audience, tags: stored(row.tags), pinned: f.pinned ? 1 : 0, layer: f.layer, valid_from: from, valid_to: to, data: stored(data),
        schema_digest: c.schema.digest, changeset_id: cs.id, author_id: cs.author_id, trust, recorded_at: c.now, salt: s, hash });
      if (identity !== null) await insert(c.db, "akb_identity", { revision_id: id, identity });
      await refer(c.db, view, kind, id, data, f.audience);
      for (const field in kind.relations) for (const key of textsIn(data[field])) {
        if (kind.relations[field] === "requires") own.add(e.id);
        const { was } = f, fresh = !textsIn(was?.data[field]).includes(key) || !!f.guessed?.includes(`${field} ${key}`), reader = view.fieldAudience(kind, field, f.audience);
        // What an edit leaves as it was is not judged again, unless more people read it now.
        if (!was || fresh || reader !== view.fieldAudience(kind, field, was.audience)) ties.push({ e, field, key, reader, at: from > c.now ? from : c.now, fresh });
      }
      for (const [a, b] of f.pieces) {
        if (!f.first) await this.#cut(c, e.id, f.layer, a, b, seq);
        await this.#put(c, e.id, id, f.layer, a, b, seq);
      }
      hashes.push(hash);
      citations.push(cite(e.space, e.key, rev));
    };
    const view = new View(c.schema);

    for (const [i, op] of ops.entries()) await attempt(c, op.key, async () => {
      const space = op.space ?? MAIN, author = options.author ?? actor;
      // Every write passes here. A mark is a name in the data of an edit, and nothing anywhere else.
      const text = op.op === "update" && op.set.data ? options.imported ? op.set.data : await this.#restored(c, author, space, op.key, op.set.data, actor.id === cs.author_id) : undefined;
      await this.#unmarked(c, strings(readJson(JSON.stringify({ ...op, ...(op.op === "update" ? { set: { ...op.set, data: text } } : {}) }))), op.op === "update" ? await this.#entry(c, space, op.key) : undefined);
      if (op.op === "create" || op.op === "supersede") {
        if (!KEY.test(op.key)) throw new AkbError("INVALID", `"${op.key}" is not a key; use lower-case words joined by dots, like returns.window`);
        const taken = await this.#entry(c, space, op.key);
        if (taken) throw await seesEntry(taken) ? new AkbError("EXISTS", `${nameOf(space, op.key)} already exists; update it, or supersede it with a new key`) : hidden();
        const kind = c.schema.kind(op.kind);
        this.#named(c, kind, "key", op.key, true);
        if (!c.schema.erasable(space) && space !== MAIN) this.#named(c, undefined, "space", space.slice(space.indexOf(":") + 1), true);
        const [from, to] = this.#span(c, op);
        const id = uuidv7(Date.parse(c.now));
        await insert(c.db, "akb_entry", { id, space, key: op.key, kind: op.kind, topic: topicOf(op.key), created_at: c.now, managed_by: options.package ?? null });
        start.set(id, null); touched.add(id); places.set(id, typeOf(space));
        await write({ id, space, key: op.key, kind: op.kind }, { title: op.title, audience: op.audience ?? DEFAULT_AUDIENCE, tags: op.tags ?? [], pinned: op.pinned ?? false, data: op.data, layer: layerOf(op), pieces: [[from, to]], first: true });
        if (op.op === "supersede") {
          if (!op.replaces?.length) throw new AkbError("INVALID", "supersede needs replaces");
          for (const r of op.replaces) {
            const { e } = await base(r.space ?? MAIN, { op: "supersede", key: r.key, from, to }, r.base);
            if (e.space !== space) throw new AkbError("INVALID", "an entry can only replace one in the same space");
            for (const layer of LAYERS) await this.#cut(c, e.id, layer, from, to, seq);
            await insert(c.db, "akb_successor", { entry_id: e.id, successor_id: id, published_seq: seq });
          }
        }
      } else if (op.op === "update") {
        const { e, reach } = await base(space, op, op.base), set = op.set;
        // An entry whose creation was undone keeps its name and nothing of the text that was taken back.
        const was = reach.content ?? { ...await newest(e.id), data: stored<Json>({}) }, held = parsed(was.data), built = c.built?.[i];
        // Lists were added to in the text of one version, so they fit no other. One that this same change made is known to whoever sent it.
        if (built !== undefined && was.rev !== built && was.rev <= (start.get(e.id)?.max ?? 0)) throw outdated(nameOf(space, op.key), op.base, op.base);
        // A writer who was never shown a name cannot have meant to drop it.
        const data = patch(held, text), guessed: string[] = [];
        if (!options.imported && set.data && !view.seesAll(author)) for (const f in c.schema.kind(e.kind).relations) if (f in set.data && textsIn(held[f]).length) {
          const near = await this.#slice(c, around(space), textsIn(held[f]), LATEST, c.now), kept = textsIn(held[f]).filter((k) => !near.named(author, space, k, c.now) && !textsIn(data[f]).includes(k));
          // A name they were never shown is a guess, also where the entry holds it, and is answered like any other.
          const sent = textsIn(text?.[f]);
          guessed.push(...textsIn(held[f]).filter((k) => { const n = near.named(author, space, k, c.now); return sent.includes(k) && n !== undefined && n !== k; }).map((k) => `${f} ${k}`));
          if (kept.length) data[f] = [...textsIn(data[f]), ...kept];
        }
        await write(e, { title: set.title ?? was.title, audience: set.audience ?? was.audience, tags: set.tags ?? parsed(was.tags), pinned: set.pinned ?? was.pinned === 1, data, layer: layerOf(op), pieces: reach.pieces, was: { audience: was.audience, data: held }, guessed });
      } else if (op.op === "retire") {
        const { e } = await base(space, op, op.base);
        const at = op.from ? toTime(op.from) : c.now;
        for (const layer of LAYERS) await this.#cut(c, e.id, layer, at, MAX_TIME, seq);
      } else {
        const { e, reach } = await base(space, op, op.base), r = reach.cut[0] ?? await newest(e.id), by = trust === "human" ? "human" : cs.author_kind;
        await insert(c.db, "akb_verification", { seq, revision_id: r.id, by_id: cs.author_id, by_kind: by, at: c.now }, "ON CONFLICT DO NOTHING");
        verified.push(`${r.id} ${by}`);
        citations.push(cite(e.space, e.key, r.rev));
      }
    });
    // What an entry names has to exist and be readable to the same people.
    const line = answering(c, see), told = new Set<string>();
    for (const t of ties) {
      const no = (e: AkbError) => { refuse(c, e); told.add(`${t.e.id} ${t.key}`); };
      if (t.key === t.e.key) { no(new AkbError("INVALID", `${nameOf(t.e.space, t.e.key)} cannot rest on itself`)); continue; }
      const to = (await line(t.e.space, t.key)).find((x) => x.from <= t.at && t.at < x.to), known = to?.open ? to : undefined;
      // The entry says so when it is read.
      if (!known && t.fresh && options.needs?.includes(t.key)) continue;
      if (!known && t.fresh) { no(new AkbError("BROKEN_REFERENCE", `${nameOf(t.e.space, t.e.key)} names ${t.key}, which does not exist`, { missing: t.key })); continue; }
      if (!to || c.schema.canRead(t.reader, to.audience)) continue;
      if (!known) { no(new AkbError("AUDIENCE_LEAK", `${t.field} of ${nameOf(t.e.space, t.e.key)} names something its readers may not know of`, { entry: t.e.key, field: t.field })); continue; }
      // An old name may be hidden from the caller, who reads the one that came after.
      const name = t.fresh ? t.key : known.key;
      no(new AkbError("AUDIENCE_LEAK", `${nameOf(t.e.space, t.e.key)} names ${name}, which is ${known.audience}; its readers may not know of it`, { entry: t.e.key, names: name }));
    }
    // A guess at a hidden name in one text, or in a change that was refused, must not tell that another text holds it.
    const filed = ops.filter((o) => !c.without?.has(o.key)), changed = new Set(filed.flatMap((o) => [o.key, ...(o.op === "supersede" ? o.replaces.map((r) => r.key) : [])]));
    const quoted = new Set(filed.flatMap((o) => o.op === "retire" || o.op === "verify" ? [] : refsIn(o.op === "update" ? o.set.data : o.data).map((key) => `${nameOf(o.space ?? MAIN, o.key)} ${key}`)));
    await this.#consistent(c, touched, see, { seq, line, own, naming, told, fresh: new Set(ties.filter((t) => t.fresh).map((t) => `${t.e.id} ${t.key}`)), needs: options.needs }, (u, key) => changed.has(key) || quoted.has(`${nameOf(u.space, u.key)} ${key}`));
    if (c.wrong?.[0]) throw c.wrong[0];
    await c.db.all("UPDATE akb_changeset SET status='published', published_seq=? WHERE id=?", [seq, cs.id]);
    const spaces = [...places.values()];
    // `entries` tells every reader's copy in memory what to refresh.
    await this.#event(c, actor, "changeset.published", cs.id, { revisions: hashes, schema: c.schema.digest, rules: sha256(JSON.stringify(c.schema.source)), entries: [...touched], spaces: new Set(spaces).size > 1 ? spaces : spaces.slice(0, 1), states: await this.#states(c, [...touched]), ...(verified.length ? { verified } : {}), ...(c.empty ? { empty: c.empty } : {}), row: filedRow(cs) });
    return { seq, citations };
  }
  /** A hash of where each entry stands, for the log: its name, its successor and what is published when. */
  async #states(c: Ctx, ids: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {}, pubs = new Map<string, Pick<PublicationRow, "layer" | "valid_from" | "valid_to" | "revision_id">[]>(ids.map((id) => [id, []]));
    for (const part of chunks(ids)) {
      const list = marks(part.length);
      for (const p of await c.db.all(`SELECT entry_id, revision_id, layer, valid_from, valid_to FROM akb_publication WHERE entry_id IN (${list}) AND retired_seq IS NULL`, part)) pubs.get(p.entry_id)?.push(p);
      for (const e of await rows<EntryRow & { salt: string; successor: string | null }>(c.db, `SELECT e.*, (SELECT salt FROM akb_revision WHERE entry_id=e.id AND rev=1) AS salt, (SELECT successor_id FROM akb_successor WHERE entry_id=e.id AND retired_seq IS NULL) AS successor FROM akb_entry e WHERE id IN (${list})`, part))
        out[e.id] = stateHash(e, e.successor, e.salt, pubs.get(e.id) ?? []);
    }
    return out;
  }
  /** Names say what something is. Revisions are counted by the engine, and dates belong in `valid`. */
  #named(c: Ctx, kind: CompiledKind | undefined, what: string, name: string, key = false) {
    // Memory that expires describes a moment, so it may carry a date.
    const { names } = c.schema, v = versionIn(name, { key, dates: names.dates && !!kind && kind.expiresDays === null, allow: names.allow });
    if (v) refuse(c, new AkbError("VERSIONED_NAME", `${what} "${name}" contains "${v}", and a name never carries a version or date; keep one entry under a plain name and update it, or put dates in valid`, { found: v, in: what }));
  }
  async #put(c: Ctx, entryId: string, revisionId: string, layer: Layer, from: string, to: string, seq: number) {
    c.lives?.delete(entryId);
    await insert(c.db, "akb_publication", { id: uuidv7(Date.parse(c.now)), entry_id: entryId, revision_id: revisionId, layer, valid_from: from, valid_to: to, published_seq: seq });
  }
  /** Clear a period in one layer. Versions that stick out on either side keep those parts. */
  async #cut(c: Ctx, entryId: string, layer: Layer, from: string, to: string, seq: number) {
    c.lives?.delete(entryId);
    for (const p of await c.db.all("SELECT * FROM akb_publication WHERE entry_id=? AND layer=? AND retired_seq IS NULL AND valid_from<? AND ?<valid_to", [entryId, layer, to, from])) {
      await c.db.all("UPDATE akb_publication SET retired_seq=? WHERE id=?", [seq, p.id]);
      if (p.published_seq === seq) c.empty = (c.empty ?? 0) + 1;
      if (p.valid_from < from) await this.#put(c, entryId, p.revision_id, layer, p.valid_from, from, seq);
      if (to < p.valid_to) await this.#put(c, entryId, p.revision_id, layer, to, p.valid_to, seq);
    }
  }

  /** Which of these entries share an identity or a topic with another while both are in force. One question for all of them, since the answer is nearly always none. */
  async #doubled(c: Ctx, ids: string[]): Promise<EntryRow[]> {
    const meet = `o.id<>e.id AND o.space=e.space AND p.retired_seq IS NULL AND q.retired_seq IS NULL AND p.valid_to>? AND q.valid_to>? AND q.valid_from<p.valid_to AND p.valid_from<q.valid_to`, args = [...ids, c.now, c.now], list = marks(ids.length), found = new Map<string, EntryRow>();
    for (const q of [
      `SELECT e.* FROM akb_publication p CROSS JOIN akb_identity i CROSS JOIN akb_identity j CROSS JOIN akb_publication q CROSS JOIN akb_entry e CROSS JOIN akb_entry o WHERE p.entry_id IN (${list}) AND i.revision_id=p.revision_id AND j.identity=i.identity AND j.revision_id<>i.revision_id AND q.revision_id=j.revision_id AND e.id=p.entry_id AND o.id=q.entry_id AND ${meet}`,
      `SELECT e.* FROM akb_entry e CROSS JOIN akb_entry o CROSS JOIN akb_publication q CROSS JOIN akb_publication p WHERE e.id IN (${list}) AND o.topic=e.topic AND q.entry_id=o.id AND p.entry_id=e.id AND ${meet}`,
    ]) for (const e of await rows<EntryRow>(c.db, q, args)) found.set(e.id, e);
    return ids.flatMap((id) => { const e = found.get(id); found.delete(id); return e ? [e] : []; });
  }
  /** The checks that make the whole trustworthy, run after every change and before it commits. */
  async #consistent(c: Ctx, touched: Set<string>, see: See, ground?: Ground, /** Whether the caller wrote this key in this entry, or changed what it names. Only those are said back to someone who may not know them. */ wrote: (u: Pick<EntryRow, "space" | "key">, key: string) => boolean = () => false) {
    const ids = [...touched], entries: EntryRow[] = [], line = ground?.line ?? answering(c, see);
    // Said last, so that it never takes the place of something the caller can be told.
    let blocked = false;
    for (const part of chunks(ids)) entries.push(...await this.#doubled(c, part));
    // 1. No two entries say the same thing, or hold one topic under two spellings of its key.
    const later = (a: string) => a > c.now ? a : c.now;
    for (const e of entries) for (const p of await c.db.all("SELECT i.identity, p.valid_from, p.valid_to FROM akb_publication p LEFT JOIN akb_identity i ON i.revision_id=p.revision_id WHERE p.entry_id=? AND p.retired_seq IS NULL AND p.valid_to>?", [e.id, c.now])) {
      const clash = "o.id<>? AND o.space=? AND p.retired_seq IS NULL AND p.valid_from<? AND ?<p.valid_to", args = [e.id, e.space, p.valid_to, later(p.valid_from)];
      const [twin] = p.identity === null ? [] : await c.db.all(`SELECT o.key, r.rev, r.audience FROM akb_identity i CROSS JOIN akb_publication p CROSS JOIN akb_revision r CROSS JOIN akb_entry o WHERE i.identity=? AND p.revision_id=i.revision_id AND r.id=i.revision_id AND o.id=p.entry_id AND ${clash}`, [p.identity, ...args]);
      if (twin && !see(e.space, twin.audience)) blocked = true;
      else if (twin) refuse(c, new AkbError("DUPLICATE", `${nameOf(e.space, e.key)} says the same thing as ${nameOf(e.space, twin.key)}; update or supersede that one`, { existing: cite(e.space, twin.key, twin.rev) }));
      const [same] = await c.db.all(`SELECT o.key, r.rev, r.audience FROM akb_entry o CROSS JOIN akb_publication p CROSS JOIN akb_revision r WHERE o.topic=? AND p.entry_id=o.id AND r.id=p.revision_id AND ${clash}`, [e.topic, ...args]);
      if (same && !see(e.space, same.audience)) blocked = true;
      else if (same && same.key !== twin?.key) refuse(c, new AkbError("DUPLICATE", `${nameOf(e.space, e.key)} and ${nameOf(e.space, same.key)} are two spellings of one topic; update or supersede that one`, { existing: cite(e.space, same.key, same.rev) }));
    }
    // 2. Every embedded fact exists for as long as it is used, and its reader may see it.
    // A fact that replaced another also answers to the old name.
    const keys = await this.#names(c, ids);
    type User = Pick<PublicationRow, "entry_id" | "valid_from" | "valid_to" | "revision_id"> & Pick<EntryRow, "space" | "key"> & { pid: string; audience: string };
    const users = new Map<string, User>(), used = new Set<string>(), order = new Map(ids.map((id, i) => [id, i]));
    const take = (list: User[]) => list.forEach((r) => users.set(r.pid, r));
    const q = "SELECT p.id AS pid, p.entry_id, p.valid_from, p.valid_to, p.revision_id, e.space, e.key, r.audience FROM akb_publication p JOIN akb_entry e ON e.id=p.entry_id JOIN akb_revision r ON r.id=p.revision_id WHERE p.retired_seq IS NULL AND p.valid_to>?";
    const own: User[] = [];
    for (const part of chunks(ids)) own.push(...await rows<User>(c.db, `${q} AND p.entry_id IN (${marks(part.length)}) AND EXISTS (SELECT 1 FROM akb_reference f WHERE f.revision_id=p.revision_id)`, [c.now, ...part]));
    take(own.sort((a, b) => (order.get(a.entry_id) ?? 0) - (order.get(b.entry_id) ?? 0)));
    for (const part of chunks(keys)) for (const r of await c.db.all(`SELECT DISTINCT key FROM akb_reference WHERE key IN (${marks(part.length)})`, part)) used.add(r.key);
    for (const key of keys) if (used.has(key)) take(await rows<User>(c.db, `${q} AND p.revision_id IN (SELECT revision_id FROM akb_reference WHERE key=?) ORDER BY e.space, e.key, p.valid_from`, [c.now, key]));
    const told = new Set<string>();
    // A query plan must not change the order of refusals when a guessed name is hidden.
    for (const u of users.values()) for (const ref of await c.db.all("SELECT key, audience FROM akb_reference WHERE revision_id=? ORDER BY key, audience", [u.revision_id])) {
      if ((c.wrong?.length ?? 0) > MOST.problems) break;
      const start = u.valid_from > c.now ? u.valid_from : c.now, spaces = around(u.space);
      const points = new Set<string>([start]);
      let frontier = [ref.key];
      const seen = new Set<string>();
      while (frontier.length) {
        const next: string[] = [];
        for (const key of frontier) for (const s of spaces) {
          const e = await this.#entry(c, s, key);
          if (!e || seen.has(e.id)) continue;
          seen.add(e.id);
          for (const p of await c.db.all("SELECT valid_from, valid_to FROM akb_publication WHERE entry_id=? AND retired_seq IS NULL", [e.id])) for (const t of [p.valid_from, p.valid_to]) if (t > start && t < u.valid_to) points.add(t);
          const after = await this.#next(c, e.id);
          if (after) next.push(after.key);
        }
        frontier = next;
      }
      for (const t of points) {
        const found = await this.#resolve(c, spaces, ref.key, t, LATEST);
        // Some fields are for fewer readers than their author, whose guess in one is answered like any other.
        const led = (await line(u.space, ref.key)).find((x) => x.from <= t && t < x.to)?.led !== false && (!found || see(u.space, found.rev.audience)), ok = found && c.schema.kind(found.entry.kind).inline && c.schema.canRead(ref.audience, found.rev.audience) && (led || !wrote(u, ref.key) || !touched.has(u.entry_id));
        if (ok) continue;
        if (!see(u.space, u.audience)) { blocked = true; break; }
        // Another version of the same entry has the same problem.
        if (told.has(`${u.entry_id} ${ref.key}`)) break;
        told.add(`${u.entry_id} ${ref.key}`);
        // A fact the caller may not read looks like one that does not exist.
        const f = found && led && see(found.entry.space, found.rev.audience) ? found : undefined;
        const says = wrote(u, ref.key) || c.schema.audiences().every((a) => see(MAIN, a));
        if (!f) { refuse(c, new AkbError("BROKEN_REFERENCE", `${nameOf(u.space, u.key)} uses ${says ? `{{${ref.key}}}, which` : "something that"} has no value ${t === c.now ? "now" : `from ${t}`}`, { used_by: u.key, ...(says ? { missing: ref.key } : {}), at: t })); break; }
        const name = says ? ref.key : f.entry.key;
        refuse(c, c.schema.kind(f.entry.kind).inline ? new AkbError("AUDIENCE_LEAK", `${nameOf(u.space, u.key)} is readable by ${ref.audience} but uses {{${name}}}, which is ${f.rev.audience}`, { entry: u.key, fact: name })
          : new AkbError("BROKEN_REFERENCE", `${nameOf(u.space, u.key)}: {{${name}}} is a ${f.entry.kind}, which cannot be embedded`));
        break;
      }
    }
    // 3. Everything an entry rests on is there too.
    if (ground && await this.#grounded(c, see, ground)) blocked = true;
    if (blocked) refuse(c, hidden());
  }

  /** True when only something the caller may not see stands in the way. What an entry rests on is there for as long as the entry is. Only a gap this change makes counts: one that was there before has nothing to do with it. */
  async #grounded(c: Ctx, see: See, g: Ground): Promise<boolean> {
    let blocked = false;
    const view = new View(c.schema), before = new View(g.was ?? c.schema), left = new Map<Held, Set<string>>(), ids = [...new Set([...g.own, ...g.naming.map((n) => n.user)])];
    const needs = (v: View, kind: string, data: Json) => v.related(v.schema.kind(kind), data, "requires");
    for (const part of chunks(ids)) {
      const all = await c.db.all(`SELECT e.id, e.space, e.key, e.kind, p.layer, p.valid_from, p.valid_to, r.rev, r.audience, r.data FROM akb_publication p JOIN akb_entry e ON e.id=p.entry_id JOIN akb_revision r ON r.id=p.revision_id WHERE p.entry_id IN (${marks(part.length)}) AND p.retired_seq IS NULL AND p.valid_to>? ORDER BY e.key, p.valid_from`, [...part, c.now]);
      for (const p of all) for (const key of needs(view, p.kind, parsed(p.data))) {
        if (g.told?.has(`${p.id} ${key}`)) continue;
        const { id } = p, start = p.valid_from > c.now ? p.valid_from : c.now, l = await g.line(p.space, key), over = all.filter((o) => o.id === id && o.layer > p.layer);
        for (const t of [...new Set([start, ...[...l.flatMap((x) => [x.from, x.to]), ...over.map((o) => o.valid_to)].filter((t) => t > start && t < p.valid_to)])].sort()) {
          // While a temporary version covers it, nobody is told what this one says.
          if (l.some((x) => x.from <= t && t < x.to) || over.some((o) => o.valid_from <= t && t < o.valid_to)) continue;
          const had = await this.#resolve(c, around(p.space), key, t, g.seq - 1);
          // What a package says comes from elsewhere may be absent, though not end too soon, and what the law has erased stays gone. The entry says so when it is read.
          if (!had && ((!l.length && g.needs?.includes(key)) || (await c.db.all("SELECT r.data FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id WHERE p.entry_id=? AND p.published_seq<? AND (p.retired_seq IS NULL OR p.retired_seq>=?) AND p.valid_from<=? AND ?<p.valid_to ORDER BY p.layer DESC LIMIT 1", [id, g.seq, g.seq, t, t])).some((r) => needs(before, p.kind, parsed(r.data)).includes(key)))) continue;
          if (!see(p.space, p.audience)) { blocked = true; break; }
          // Undo can touch both ends of a replacement in either order. Prefer the name the dependent actually used.
          const affected = g.naming.filter(n => n.user === id && n.key === key);
          const on = had && (affected.find(n => n.on.key === key) ?? affected.find(n => n.on.id === had.entry.id) ?? affected[0])?.on;
          if (on) { left.set(on, (left.get(on) ?? new Set()).add(cite(p.space, p.key, p.rev))); break; }
          // Whoever did not write the name here and may not look there does not learn it.
          const named = g.fresh.has(`${id} ${key}`) || (l.length > 0 && l.every((x) => x.open)) || c.schema.audiences().every((a) => see(MAIN, a));
          refuse(c, new AkbError("BROKEN_REFERENCE", `${p.key} rests on ${named ? `${key}, which` : "something that"} has nothing ${t === c.now ? "now" : `from ${t}`}; ${g.undo ? "bring that back first, or submit the earlier text without it" : named ? "end it by then, or rest it on something that stays" : "end it by then, or ask someone who can see that"}`, { used_by: p.key, ...(named ? { missing: key } : {}), at: t }));
          break;
        }
      }
    }
    // One that was replaced already cannot be replaced again.
    for (const [on, who] of left) { const used_by = [...who], many = used_by.length > 1; refuse(c, new AkbError("BROKEN_REFERENCE", `${used_by.join(", ")} still rest${many ? "" : "s"} on ${on.key}; ${on.successor ? "" : "supersede it, or "}change ${many ? "them" : "that"} first`, { used_by })); }
    return blocked;
  }

  /** Fills missing embeddings. Search works without them; run this after publishes. */
  async embedPending(batch: number = PART.vectors): Promise<number> {
    const em = this.#opts.embedder;
    if (!em) return 0;
    let done = 0;
    const have = new Set((await this.#read((c) => c.db.all("SELECT revision_id, audience FROM akb_vector WHERE model=?", [em.model]))).map((r) => `${r.revision_id} ${r.audience}`));
    for (;;) {
      const todo = (await this.#view()).unembedded(have, batch);
      if (!todo.length) return done;
      const vectors = await em.embed(todo.map((t) => t.text), "entry");
      await this.#write(async (c) => {
        const entries = new Set<string>();
        for (const [i, t] of todo.entries()) {
          have.add(`${t.revision} ${t.audience}`);
          // Erased while we were waiting for the model: store nothing.
          if (!(await c.db.all("SELECT 1 FROM akb_revision WHERE id=? AND erased_at IS NULL", [t.revision])).length) continue;
          await insert(c.db, "akb_vector", { revision_id: t.revision, audience: t.audience, model: em.model, vector: pack(must(vectors[i], "a vector the embedder should have given")) }, "ON CONFLICT (revision_id,audience) DO UPDATE SET model=excluded.model, vector=excluded.vector");
          entries.add(t.entry);
        }
        await this.#event(c, { id: "akb-embed", kind: "system" }, "index.embedded", null, { entries: [...entries], model: em.model });
      });
      done += todo.length;
    }
  }

  // ---------------------------------------------------------------- undo and erase
  /** Put back exactly what one change set replaced. Refuses if later changes built on it. */
  async undo(actor: Actor, id: string, reason: string): Promise<number> {
    this.assertActor(actor);
    if (actor.kind !== "human" || !actor.roles?.some((r) => r === "owner" || r === "editor")) throw new AkbError("DENIED", "undo needs a person with role owner or editor");
    return this.#write((c) => this.#undo(c, actor, id, tidy(reason)));
  }
  /** Undo what one agent run published, newest first. Skips what later work depends on, and says so. Its `note` says what it cannot tell. */
  async undoRun(actor: Actor, run: string, reason: string): Promise<{ undone: string[]; skipped: { id: string; why: string }[]; note: string }> {
    this.assertActor(actor);
    if (actor.kind !== "human" || !actor.roles?.some((r) => r === "owner" || r === "editor")) throw new AkbError("DENIED", "undo needs a person with role owner or editor");
    return this.#write(async (c) => {
      const undone: string[] = [], skipped: { id: string; why: string }[] = [];
      for (const cs of await c.db.all("SELECT * FROM akb_changeset WHERE run=? AND status='published' AND undone_seq IS NULL ORDER BY published_seq DESC", [run])) {
        // Not even named as skipped: what the caller may not see is as good as not there.
        if (!(await this.#sees(c, actor, cs))) continue;
        await c.db.all("SAVEPOINT one");
        try { await this.#undo(c, actor, cs.id, tidy(reason)); undone.push(cs.id); }
        catch (e) { if (!(e instanceof AkbError)) throw e; await c.db.all("ROLLBACK TO SAVEPOINT one"); if (e.code !== "NOT_FOUND") skipped.push({ id: cs.id, why: e.message }); }
        await c.db.all("RELEASE SAVEPOINT one");
      }
      return { undone, skipped, note: UNDO_RUN_NOTE };
    });
  }
  async #undo(c: Ctx, actor: Actor, id: string, reason: string): Promise<number> {
    unmarked(reason);
    const [cs] = await c.db.all("SELECT * FROM akb_changeset WHERE id=?", [id]);
    if (!cs || cs.status !== "published" || cs.undone_seq || !(await this.#sees(c, actor, cs))) throw new AkbError("NOT_FOUND", "no published change set with that id to undo");
    if (parsed(cs.ops).some((o) => o.op === "schema")) throw new AkbError("DENIED", "a schema change is not undone; apply the earlier schema instead");
    // Read before anything is written, so the copy in memory never holds half a change.
    const before = await this.#sync(c.db, "now", true), was = must(cs.published_seq, "a change"), seq = await this.#nextSeq(c), { judge, floor, need } = this.#bar(c, actor, []);
    const touched = new Set((await c.db.all("SELECT entry_id FROM akb_publication WHERE published_seq=? OR retired_seq=? UNION SELECT entry_id FROM akb_successor WHERE published_seq=? UNION SELECT r.entry_id FROM akb_verification v JOIN akb_revision r ON r.id=v.revision_id WHERE v.seq=?", [was, was, was, was])).map((r) => r.entry_id));
    const stateAt = (e: string, s: number) => c.db.all("SELECT p.*, r.audience FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id WHERE p.entry_id=? AND p.published_seq<=? AND (p.retired_seq IS NULL OR p.retired_seq>?) ORDER BY p.layer, p.valid_from", [e, s, s]);
    type Stood = PublicationRow & { audience: string };
    const shape = (list: Stood[]) => canonical(list.map((p) => [p.revision_id, p.layer, p.valid_from, p.valid_to]));
    const plan: { e: EntryRow; now: Stood[]; left: Stood[]; back: Stood[] }[] = [];
    for (const id of touched) {
      const e = must((await c.db.all("SELECT * FROM akb_entry WHERE id=?", [id]))[0], "an entry"), now = await stateAt(id, seq), left = await stateAt(id, was), back = await stateAt(id, was - 1);
      if (!this.#may(actor, c.schema, e.space) || [...now, ...left, ...back].some((p) => !c.schema.canRead(actor.audience, p.audience))) throw new AkbError("NOT_FOUND", "no published change set with that id to undo");
      plan.push({ e, now, left, back });
    }
    // Only once all of it is known to be the caller's to see: a refusal before that would tell of the rest.
    for (const { e, now, back } of plan) {
      // Going back is a change like any other: it needs whoever a change to this entry needs.
      for (const a of new Set([...now, ...back].map((p) => p.audience))) judge(back.length ? "update" : "retire", e.space, e.key, e.kind, a, false);
      if (await this.#governs(c, e)) floor("policy");
    }
    const { reviews, by } = need();
    if (reviews) throw new AkbError("DENIED", `going back on this needs ${reviews} approval(s)${by.length ? ` from ${by.join(" or ")}` : ""}; submit the earlier text as a change, so they can review it`);
    // Also when what was erased is a part that changed nothing: the reason of this undo would stand where the erasure left none.
    if (cs.erased || plan.some(({ e }) => e.key.startsWith(ERASED_KEY))) throw new AkbError("UNDO_CONFLICT", "the text this change is about was erased");
    for (const { e, now, left, back } of plan) {
      // Safe only while the entry still looks the way this change left it.
      if (shape(now) !== shape(left)) throw new AkbError("UNDO_CONFLICT", `${nameOf(e.space, e.key)} was changed again afterwards; undo that first`, { key: e.key });
      if (shape(now) === shape(back)) continue;
      for (const p of now) await c.db.all("UPDATE akb_publication SET retired_seq=? WHERE id=?", [seq, p.id]);
      for (const p of back) await this.#put(c, e.id, p.revision_id, p.layer, p.valid_from, p.valid_to, seq);
    }
    await c.db.all("UPDATE akb_successor SET retired_seq=? WHERE published_seq=? AND retired_seq IS NULL", [seq, was]);
    const see: See = (space, audience) => this.#may(actor, c.schema, space) && c.schema.canRead(actor.audience, audience);
    await this.#consistent(c, touched, see, { seq, line: answering(c, see), own: touched, naming: before.naming(touched), fresh: new Set(), undo: true });
    // The log keeps only a hash of the reason, so that erasing can reach it.
    await c.db.all("UPDATE akb_changeset SET undone_seq=?, stale_why=? WHERE id=?", [seq, reason, id]);
    const done = await this.#event(c, actor, "changeset.undone", id, { why: whyRow(cs, reason), entries: [...touched], states: await this.#states(c, [...touched]) });
    // Text that comes back is as wrong as it was.
    for (const { e, now, back } of plan) if (back.some((p) => p.valid_to > c.now && !now.some((n) => n.revision_id === p.revision_id && n.valid_to > c.now))) await this.#reopen(c, actor, e, was);
    return done;
  }
  /** Reports on an entry that were open when change `since` was made and settled afterwards count again. */
  async #reopen(c: Ctx, actor: Actor, e: EntryRow, since: number) {
    const settled = await c.db.all("SELECT * FROM akb_signal WHERE status='closed' AND space=? AND key=? ORDER BY id", [e.space, e.key]);
    if (!settled.length) return;
    const first = new Map<string, string>();
    for (const x of await c.db.all("SELECT action, object_id, details FROM akb_event WHERE seq>? AND action IN ('signal.opened','signal.closed') ORDER BY seq", [since])) { const h = parsed(x.details).row ?? x.object_id; if (h && !first.has(h)) first.set(h, x.action); }
    for (const s of settled) {
      const row = reportRow(s);
      if (first.get(row ?? s.id) !== "signal.closed") continue;
      await c.db.all("UPDATE akb_signal SET status='open' WHERE id=?", [s.id]);
      await this.#event(c, actor, "signal.opened", row ? null : s.id, { row, spaces: [typeOf(s.space)], reports: await tally(c.db, "akb_signal", "1=1") });
    }
  }

  /**
   * Permanently erase a person's memory: one entry, or without a key the whole space. Works only in erasable spaces, and leaves proof that it happened. What reviewers wrote,
   * their comments and reasons, stays as it is, so do not write personal data there. Other entries may hold the erased name in their own text or history; `still_in` lists them.
   */
  async forget(actor: Actor, space: string, key?: string): Promise<Erased> {
    this.assertActor(actor);
    if (actor.kind === "agent") throw new AkbError("DENIED", "an agent cannot erase history; ask the host to");
    // A key that came out empty or undefined is a mistake, such as a missing field, and must not count as "everything".
    // Only a call without the argument does, which `key === undefined` cannot tell apart: hence `arguments.length`.
    if (arguments.length > 2 && (typeof key !== "string" || !key.trim())) throw new AkbError("INVALID", "the key to erase is empty; name one, or call without the key argument to erase the whole space");
    const done = await this.#write(async (c): Promise<Erased> => {
      this.#allowed(actor, c.schema, space);
      if (!c.schema.erasable(space)) throw new AkbError("DENIED", `${space} keeps its history; retire entries instead`);
      const seq = await this.#nextSeq(c);
      const entries = (await c.db.all("SELECT * FROM akb_entry WHERE space=?", [space])).filter((e) => !key || e.key === key);
      const freed = new Set<string>(), left: Record<string, string> = {}, sets: Record<string, string> = {}, packages: Record<string, string> = {};
      for (const e of entries) {
        await c.db.all("UPDATE akb_publication SET retired_seq=? WHERE entry_id=? AND retired_seq IS NULL", [seq, e.id]);
        for (const r of await c.db.all("SELECT id, erased_at FROM akb_revision WHERE entry_id=?", [e.id])) {
          await c.db.all("DELETE FROM akb_vector WHERE revision_id=?", [r.id]);
          await c.db.all("DELETE FROM akb_cited WHERE revision_id=?", [r.id]);
          await c.db.all("DELETE FROM akb_reference WHERE revision_id=?", [r.id]);
          await c.db.all("DELETE FROM akb_identity WHERE revision_id=?", [r.id]);
          // The salt goes too, so the kept hash cannot be used to guess the text.
          if (!r.erased_at) await c.db.all("UPDATE akb_revision SET title=?, tags='[]', data='{}', salt='', erased_at=? WHERE id=?", [ERASED, c.now, r.id]);
        }
        await c.db.all("UPDATE akb_entry SET key=?, topic='' WHERE id=?", [`${ERASED_KEY}${e.id}`, e.id]);
        // What it replaced is free to be used again.
        for (const p of await c.db.all("SELECT entry_id FROM akb_successor WHERE successor_id=? AND retired_seq IS NULL", [e.id])) freed.add(p.entry_id);
        await c.db.all("UPDATE akb_successor SET retired_seq=? WHERE (successor_id=? OR entry_id=?) AND retired_seq IS NULL", [seq, e.id, e.id]);
        left[e.id] = entryLeft(must((await c.db.all("SELECT * FROM akb_entry WHERE id=?", [e.id]))[0], "an entry"), await c.db.all("SELECT * FROM akb_revision WHERE entry_id=?", [e.id]), await c.db.all("SELECT * FROM akb_publication WHERE entry_id=?", [e.id]));
      }
      for (const e of entries) freed.delete(e.id);
      // Proposals carry the same text, including ones that were never published.
      const gone = new Set(entries.map((e) => e.key));
      for (const cs of await c.db.all("SELECT * FROM akb_changeset")) {
        const ops = parsed(cs.ops), hit = (o: { space?: string; key: string }) => o.space === space && (!key || gone.has(o.key) || o.key === key);
        if (!ops.some((o) => o.op !== "schema" && (hit(o) || (o.op === "supersede" && o.replaces?.some(hit))))) continue;
        await c.db.all("UPDATE akb_changeset SET ops=?, options=?, evidence='[]', reason=?, stale_why=NULL, idempotency_key=?, erased=1, status=CASE WHEN status='pending' THEN 'withdrawn' ELSE status END WHERE id=?",
          [stored(ops.map((o) => o.op !== "schema" && hit(o) ? { op: o.op, space, key: ERASED } : o.op === "supersede" ? { ...o, replaces: o.replaces?.map((r) => hit(r) ? { ...r, key: ERASED } : r) } : o)), stored({ ...parsed(cs.options), author: undefined, salt: salt(), needs: undefined, sent: undefined }), ERASED, cs.erased || cs.idempotency_key === null ? cs.idempotency_key : erasedKey(sha256(cs.idempotency_key)), cs.id]);
        sets[cs.id] = setLeft(must((await c.db.all("SELECT * FROM akb_changeset WHERE id=?", [cs.id]))[0], "a change set"), await c.db.all("SELECT * FROM akb_review WHERE changeset_id=?", [cs.id]));
      }
      // A package keeps a plain hash of each entry it brought, which would confirm a guess of the text.
      const held = new Map<string, string[]>();
      for (const i of await c.db.all("SELECT package, item FROM akb_package_item")) if (key ? i.item === `${space}/${key}` || i.item.startsWith(`${space}/${key}#`) : i.item.startsWith(`${space}/`)) held.set(i.package, [...held.get(i.package) ?? [], i.item]);
      for (const [name, items] of held) {
        for (const i of [...items, SALT_ITEM]) await c.db.all("DELETE FROM akb_package_item WHERE package=? AND item=?", [name, i]);
        await c.db.all("UPDATE akb_package SET digest=? WHERE name=?", [ERASED, name]);
        packages[name] = await this.#packed(c, name);
      }
      const reports = (await c.db.all("SELECT * FROM akb_signal WHERE space=?", [space])).filter((s) => !key || s.key === key);
      for (const s of reports) await c.db.all("DELETE FROM akb_signal WHERE id=?", [s.id]);
      await this.#event(c, actor, "space.erased", null, { entries: entries.map((e) => e.id), left, sets, packages, gone: reports.flatMap((s) => reportRow(s) ?? []), reports: await tally(c.db, "akb_signal", "1=1"), ...(freed.size ? { states: await this.#states(c, [...freed]) } : {}) });
      if (!key) return { erased: entries.length, still_in: [] };
      return { erased: entries.length, /* A name that is not there may be that of something this caller could not know of, so what holds it is no answer to a guess. */ still_in: entries.length || new View(c.schema).seesAll(actor) ? await this.#holders(c, actor, space, key) : [], ...(c.schema.readable(actor.audience).size < c.schema.audiences().length ? { note: HELD_UNSEEN } : {}) };
    });
    // Push the overwritten pages out of the write-ahead log as well.
    this.#copies = { now: {}, past: {} }; this.#parts = undefined;
    if (this.#driver.scrub && !(await this.#driver.scrub())) throw new AkbError("BUSY", "the text is erased, but another reader still holds an old copy in the -wal file; call forget again once it is done", done);
    return done;
  }
  /** The entries and proposals of a space that hold a name anywhere in their history, as far as this caller may read them. */
  async #holders(c: Ctx, actor: Actor, space: string, key: string): Promise<string[]> {
    const name = holding(key), view = new View(c.schema), newest = new Map<string, string>(), found = new Set<string>(), holds = (...said: Parameters<typeof strings>[0][]) => said.some((s) => strings(s).some((x) => name.test(x)));
    for (const r of await c.db.all("SELECT e.key, e.kind, r.title, r.tags, r.data, r.audience FROM akb_revision r JOIN akb_entry e ON e.id=r.entry_id WHERE e.space=? AND r.erased_at IS NULL ORDER BY e.id, r.rev DESC", [space])) {
      const last = newest.get(r.key) ?? r.audience;
      newest.set(r.key, last);
      if ([last, r.audience].every((a) => c.schema.canRead(actor.audience, a)) && holds(r.title, parsed(r.tags), view.visible(c.schema.kind(r.kind), parsed(r.data), r.audience, actor.audience))) found.add(r.key);
    }
    for (const cs of await c.db.all("SELECT * FROM akb_changeset")) for (const o of parsed(cs.ops)) {
      if (o.op === "schema" || o.space !== space || o.key === ERASED) continue;
      // What was published is in the versions already, but not why, nor what it was told apart from.
      const set = cs.status === "published" ? undefined : o.op === "update" ? o.set : o.op === "create" || o.op === "supersede" ? o : undefined;
      if (holds(set?.title, set?.tags, set?.data, o.op === "retire" || o.op === "verify" ? undefined : o.distinct_from, cs.reason, parsed(cs.evidence).flatMap((e) => [e.ref, e.quote ?? ""])) && await this.#sees(c, actor, cs)) found.add(o.key);
    }
    return [...found].sort();
  }

  // ---------------------------------------------------------------- looking after itself
  async signal(actor: Actor, s: { kind: ReportKind; note: string; key?: string; space?: string }): Promise<string> {
    this.assertActor(actor);
    const { kind, note, ...about } = checked(Signal, tidy(s), "signal"), said = about.key ? named(about.key) : undefined;
    unmarked(note, about.key);
    return this.#write(async (c) => {
      // A report can be about something that is no entry, such as a file. Then what it says is kept as it is.
      const n = said && KEY.test(said.key) && c.schema.hasSpace(said.space) ? said : undefined, space = spaceOf(n, about.space);
      this.#allowed(actor, c.schema, space);
      // What a replaced key says now is in its successor, so that is what the report is about.
      const key = n ? (await this.#slice(c, [space], [n.key], LATEST, c.now)).seen(actor, [space], n.key, c.now)?.entry.key ?? n.key : about.key || null;
      // The part after the dot is the salt of the hash in the log, so the log must not hold the id: once the report is erased, the hash tells nothing.
      const row = { id: `${uuidv7(Date.parse(c.now))}.${salt()}`, at: c.now, actor_id: actor.id, kind, space, key, note, audience: actor.audience }, { id } = row;
      await insert(c.db, "akb_signal", row);
      // The log says that something was reported, so every reader's copy can show it.
      await this.#event(c, actor, "signal.opened", null, { row: reportRow(row), spaces: [typeOf(space)], reports: await tally(c.db, "akb_signal", "1=1") });
      return id;
    });
  }
  /** Settle a report the caller may see. What a person reported, only a person settles. */
  async closeSignal(actor: Actor, id: string): Promise<void> {
    this.assertActor(actor);
    await this.#write(async (c) => {
      const [s] = await c.db.all("SELECT * FROM akb_signal WHERE id=?", [id]);
      if (!s || !this.#may(actor, c.schema, s.space) || !mayKnow(c.schema, actor, s.actor_id, s.audience)) throw new AkbError("NOT_FOUND", `no signal ${id}`);
      // Closing it again changes nothing, and a second event would say that something had.
      if (s.status !== "open") return;
      // The log knows a report by its hash. Release 0.8 did not log who made one, so those wait for a person.
      const row = reportRow(s), opened = row ? (await c.db.all("SELECT actor_kind, details FROM akb_event WHERE action='signal.opened' AND at=? AND actor_id=?", [s.at, s.actor_id])).find((x) => parsed(x.details).row === row) : undefined;
      if (actor.kind !== "human" && opened?.actor_kind !== "agent" && opened?.actor_kind !== actor.kind) throw new AkbError("DENIED", "only a person can settle this report");
      await c.db.all("UPDATE akb_signal SET status='closed' WHERE id=?", [id]);
      await this.#event(c, actor, "signal.closed", row ? null : id, { row, reports: await tally(c.db, "akb_signal", "1=1") });
    });
  }
  /** Everything that needs attention, found by rules rather than by a model. The curator's to-do list. */
  async worklist(actor: Actor) {
    const { v, now } = await this.#moment(), spaces = this.#lookIn(actor, v.schema), can = v.schema.readable(actor.audience);
    const soon = addDays(now, ENDING_DAYS), quarter = addDays(now, -UNUSED_DAYS), stale: string[] = [], expiring: { citation: string; ends: string }[] = [], unchecked: string[] = [], unused: string[] = [];
    const db = await this.#read(async (c) => ({
      cited: new Set((await c.db.all("SELECT revision_id FROM akb_cited WHERE at>?", [quarter])).map((r) => r.revision_id)),
      signals: await c.db.all(`SELECT * FROM akb_signal WHERE status='open' AND space IN (${marks(spaces.length)}) ORDER BY id`, spaces),
      rejected: await c.db.all("SELECT cs.id, cs.reason, r.reviewer_id, r.comment, r.at FROM akb_changeset cs JOIN akb_review r ON r.changeset_id=cs.id AND r.decision='reject' WHERE cs.status='rejected' AND cs.author_id=? AND r.at>? ORDER BY r.at", [actor.id, addDays(now, -ENDING_DAYS)]),
      stale: await c.db.all("SELECT id, reason, stale_why FROM akb_changeset WHERE status='stale' AND author_id=?", [actor.id]),
    }));
    for (const { entry: e, period: { rev, to } } of v.attention(actor, spaces, now)) {
      const kind = v.schema.kind(e.kind), late = v.isStale(kind, rev, now), ends = to < soon && !kind.expiresDays, unseen = !rev.human && rev.audience === PUBLIC, old = rev.recorded_at < quarter && !db.cited.has(rev.id);
      if (!(late || ends || unseen || old)) continue;
      const id = cite(e.space, e.key, rev.rev);
      if (late) stale.push(id);
      // Unless something follows it that this reader will see: a scheduled version, its successor, or the standing one under a temporary one.
      const after = ends ? v.resolve([e.space], e.key, to) : undefined;
      if (ends && !(after && can.has(after.period.rev.audience))) expiring.push({ citation: id, ends: to });
      if (unseen) unchecked.push(id);
      if (old) unused.push(id);
    }
    const alike = v.competing(can, spaces, now);
    return {
      // A note may quote what its writer could read, so readers with less access do not get it.
      signals: db.signals.filter((s) => mayKnow(v.schema, actor, s.actor_id, s.audience) && mayQuote(v.schema, actor, s.actor_id)).map((s) => ({ id: s.id, kind: s.kind, space: s.space, key: s.key, note: s.note, from: s.actor_id })),
      stale_changes: db.stale.map((s) => ({ id: s.id, reason: s.reason, why: s.stale_why })),
      /** The caller's own changes that a reviewer turned down in the last 30 days, with what the reviewer said. */
      rejected_changes: db.rejected.map((s) => ({ id: s.id, reason: s.reason, by: s.reviewer_id, comment: s.comment, at: s.at })),
      /** Pairs that read like one topic with two homes, closest first, and how many there are in all: at least that many when there are too many to look for. */
      may_compete: alike.pairs.map(({ entries, score }) => ({ entries, score: rounded(score) })), may_compete_total: alike.total, may_compete_at_least: alike.stopped,
      /** Entries that rest on something which changed after they were last confirmed. */
      basis_changed: v.shaken(actor, spaces, now),
      overdue_review: stale, ending_within_30_days: expiring, public_but_not_human_checked: unchecked, not_cited_in_90_days: unused,
    };
  }
  /** Recompute every hash. An empty list means history is intact. */
  async verifyIntegrity(): Promise<string[]> { return (await this.checkIntegrity()).problems; }
  /** The same check, which also tells what earlier releases wrote with less in the log. That part is no problem in itself: a change to some of its fields would not show. */
  async checkIntegrity(): Promise<{ problems: string[]; /** Null when the log speaks for everything. */ older: OlderCover | null; /** What an earlier release may have done after a newer one used the store, and the log cannot tell from a change by hand. A person has to judge it. */ unvouched: string[] }> { return this.#read((c) => this.#prove(c)); }
  /**
   * The same answer for the price of what changed since the last check here that found nothing wrong. The database must be able
   * to say that only this connection has written since. If it cannot, as on Postgres, or if someone else has, everything is checked.
   * Neither sees damage to the file that the database has not read again: a full check in a new process does.
   */
  async verifyChanges(): Promise<string[]> { return (await this.#read((c) => this.#prove(c, this.#proven?.others === this.#driver.others?.() ? this.#proven : undefined))).problems; }
  async #prove({ db, schema }: Pick<Ctx, "db" | "schema">, since?: Proof): Promise<{ problems: string[]; older: OlderCover | null; unvouched: string[] }> {
    const others = this.#driver.others?.(), [last] = await db.all("SELECT seq, hash FROM akb_event ORDER BY seq DESC LIMIT 1");
    this.#proven = undefined;
    // The change it all rests on has to be there still.
    if (since && since.seq && (await db.all("SELECT hash FROM akb_event WHERE seq=?", [since.seq]))[0]?.hash !== since.hash) since = undefined;
    const found = await this.#integrity(db, schema, since);
    if (!found.problems.length && others !== undefined) this.#proven = { seq: last?.seq ?? 0, hash: last?.hash ?? "", others };
    return found;
  }
  async #integrity(db: Db, schema: Schema, since?: Proof): Promise<{ problems: string[]; older: OlderCover | null; unvouched: string[] }> {
    const bad = new Set<string>(), known = new Set<string>(), erased = new Set<string>(), rules = new Set<string>(), content = new Map<string, string>();
    const group = <R extends { entry_id: string }>(list: R[]) => { const m = new Map<string, R[]>(); for (const r of list) { const l = m.get(r.entry_id); if (l) l.push(r); else m.set(r.entry_id, [r]); } return m; };
    const log: Logged[] = [], damaged = new Set<number>(), made = new Set<string | null>();
    // Earlier or extended logs can carry free text. Keep only the fields used to cross-check other tables.
    const fields = new Set(["entries", "states", "revisions", "verified", "rules", "digest", "reviews_needed", "review_by", "row", "review", "why", "empty", "spaces", "left", "sets", "packages", "gone", "reports", "began", "code", "name", "schema", "version"]);
    let cursor = since?.seq, prev = since?.hash ?? "", older = false;
    // Hash the original text before dropping it. Keep the chain across pages, including gaps and a nonpositive first key.
    for (;;) {
      const page: Tables["akb_event"][] = cursor === undefined ? await db.all("SELECT * FROM akb_event ORDER BY seq LIMIT ?", [PART.proof])
        : await db.all("SELECT * FROM akb_event WHERE seq>? ORDER BY seq LIMIT ?", [cursor, PART.proof]);
      for (const { details, hash, prev_hash, ...e } of page) {
        const actual = sha256(prev + canonical({ seq: e.seq, at: e.at, actor: e.actor_id, kind: e.actor_kind, action: e.action, object: e.object_id, details }));
        if (e.seq !== (cursor ?? 0) + 1 || prev_hash !== prev || hash !== actual) damaged.add(e.seq);
        prev = hash; cursor = e.seq;
        const d = parsed(details), metadata: EventDetails = {};
        for (const field of Object.keys(d)) if (fields.has(field)) metadata[field] = d[field];
        if (d.reason !== undefined) metadata.reason = true;
        log.push({ e, d: metadata });
        if (e.action === "space.erased") for (const id of d.entries ?? []) erased.add(id);
        for (const h of d.revisions ?? []) known.add(h);
        for (const r of [d.rules, d.replaced]) if (r) rules.add(r);
        if (e.action === "changeset.submitted" && e.object_id && d.content) content.set(e.object_id, d.content);
        // Format 1 logged less, so what it wrote is checked by revision only.
        if (e.action === "changeset.published") { made.add(e.object_id); if (!d.states) older = true; }
      }
      if (page.length < PART.proof) break;
    }
    // Every change names the entries it touched, so those are all that can differ.
    const near = since ? [...new Set(log.flatMap(({ d }) => [...d.entries ?? [], ...Object.keys(d.states ?? {})]))] : [];
    const those = async <const Q extends string>(select: Q, by: string, ids: string[]): Promise<RowOf<Q>[]> => { if (!since) return db.all(select); const out: RowOf<Q>[] = []; for (const part of chunks(ids)) out.push(...await rows<RowOf<Q>>(db, `${select} WHERE ${by} IN (${marks(part.length)})`, part)); return out; };
    const entries = await those("SELECT id, space, key, kind, topic, created_at, managed_by FROM akb_entry", "id", near);
    const pubs = group(await those("SELECT entry_id, revision_id, layer, valid_from, valid_to, published_seq, retired_seq FROM akb_publication", "entry_id", near)), after = group(await those("SELECT * FROM akb_successor", "entry_id", near)), byId = new Map(entries.map((e) => [e.id, e]));
    const first = new Map<string, string>(), broken: string[] = [];
    // One entry may have more than a page of history. (entry_id, rev) is unique on both databases.
    async function* revisions(): AsyncGenerator<{ r: RevisionRow; data: Json }[], void, void> {
      for (const part of since ? chunks(near) : [[]]) {
        const where = part.length ? `entry_id IN (${marks(part.length)})` : "1=1";
        let key: SqlValue[] = [];
        for (;;) {
          const page: RevisionRow[] = await db.all(`SELECT * FROM akb_revision WHERE ${where}${key.length ? " AND (entry_id, rev)>(?,?)" : ""} ORDER BY entry_id, rev LIMIT ?`, [...part, ...key, PART.proof]);
          if (!page.length) break;
          yield page.map((r) => {
            if (r.rev === 1) first.set(r.entry_id, r.salt);
            const data = parsed(r.data);
            const hash = sha256(r.salt + revisionText({ entry: r.entry_id, rev: r.rev, title: r.title, audience: r.audience, tags: r.tags === "[]" ? [] : parsed(r.tags), pinned: r.pinned === 1, layer: r.layer, from: r.valid_from, to: r.valid_to, data }));
            const intact = r.erased_at ? erased.has(r.entry_id) && r.data === "{}" && r.title === ERASED : hash === r.hash;
            // What was there at the last check was in the log then.
            if (!intact || !(known.has(r.hash) || (since && !made.has(r.changeset_id)))) broken.push(`revision ${r.id}`);
            return { r, data };
          });
          if (page.length < PART.proof) break;
          const end = must(page.at(-1), "the last revision on a full page");
          if (key[0] === end.entry_id && key[1] === end.rev) { broken.push(`revision ${end.id}`); break; }
          key = [end.entry_id, end.rev];
        }
      }
    }
    const more = await recheck(db, schema, log, { entries, revisions: revisions(), spans: [...pubs.values()].flat(), successors: [...after.values()].flat() }, those, since?.seq);
    // An entry nobody touched after change `s` still stands as it did then, and is hashed once.
    const now = new Map<string, { hash: string; from: number }>();
    const standing = (id: string, s: number) => {
      let n = now.get(id);
      if (!n) { let from = 0; for (const r of [...pubs.get(id) ?? [], ...after.get(id) ?? []]) from = Math.max(from, r.published_seq, r.retired_seq ?? 0); now.set(id, n = { hash: stood(id, LATEST), from }); }
      return s >= n.from ? n.hash : stood(id, s);
    };
    const stood = (id: string, s: number) => { const at = (r: { published_seq: number; retired_seq: number | null }) => r.published_seq <= s && (r.retired_seq === null || r.retired_seq > s); return stateHash(must(byId.get(id), "an entry"), (after.get(id) ?? []).find(at)?.successor_id ?? null, first.get(id) ?? "", (pubs.get(id) ?? []).filter(at)); };
    const last = new Map<string, string>();
    for (const { e, d } of log) {
      if (damaged.has(e.seq)) bad.add(`event ${e.seq}`);
      for (const [id, h] of Object.entries(d.states ?? {})) {
        last.set(id, h);
        if (!erased.has(id) && (!byId.has(id) || standing(id, e.seq) !== h)) bad.add(`entry ${id} at change ${e.seq}`);
      }
    }
    for (const problem of broken) bad.add(problem);
    for (const e of entries) if (!erased.has(e.id) && (last.has(e.id) ? standing(e.id, LATEST) !== last.get(e.id) : !older && !since)) bad.add(`entry ${e.id}`);
    if (!older) {
      // The body of an old core is not used once a later release has put its own in place, and that release logs its own.
      if (rules.size) for (const s of await db.all(`SELECT seq, digest, body FROM akb_schema${since ? " ORDER BY seq DESC LIMIT 1" : ""}`)) if (!rules.has(sha256(s.body)) && !(PAST_CORES.has(s.digest) && !log.some(({ d }) => d.schema === s.digest))) bad.add(`schema ${s.seq}`);
      for (const cs of await db.all("SELECT * FROM akb_changeset WHERE erased=0 AND (status='pending' OR reviews_needed>0)")) {
        // Filed before the last check, and an approval since then says nothing about its text.
        if (since && !content.has(cs.id)) continue;
        if (content.get(cs.id) !== contentHash(parsed(cs.options).salt ?? "", { ops: parsed(cs.ops), reason: cs.reason, evidence: parsed(cs.evidence) })) bad.add(`change set ${cs.id}`);
      }
    }
    for (const b of more.bad) bad.add(b);
    return { problems: [...bad], older: Object.values(more.older).some((n) => n > 0) ? more.older : null, unvouched: more.unvouched };
  }

  /**
   * Change the schema, its policy or its approval settings. An owner may act alone when `approval.policy` allows it;
   * otherwise this files a proposal that waits for `review`. The rules in force decide, so nobody can switch off
   * the need for approval on their own. Agents may only propose.
   */
  async setSchema(actor: Actor, file: SchemaFile, opts: { reason?: string } = {}): Promise<SubmitResult> {
    this.assertActor(actor);
    const next = new Schema(checked(SchemaFile, tidy(file), "", "INVALID_SCHEMA"));
    const result = await this.#write(async (c): Promise<SubmitResult> => {
      if (next.digest === c.schema.digest) return { id: "", status: "published" as const, seq: null, reviews_needed: 0, review_by: [], citations: [] };
      const open = (await c.db.all("SELECT * FROM akb_changeset WHERE author_id=? AND status='pending'", [actor.id])).find((r) => { return parsed(r.ops).some((o) => o.op === "schema" && o.digest === next.digest); });
      if (open) return { id: open.id, status: "pending" as const, seq: null, reviews_needed: open.reviews_needed, review_by: parsed(open.review_by), citations: [] };
      const { approvers, by } = c.schema.approval.policy, trusted = actor.kind === "system" || (actor.kind === "human" && !!actor.roles?.includes("owner"));
      const reviews = Math.max(approvers, trusted ? 0 : 1);
      return this.#file(c, actor, { ops: [{ op: "schema", base: c.schema.digest, digest: next.digest, schema: next.source }], reason: tidy(opts.reason ?? `Adopt ${next.source.name} ${next.source.version}`), evidence: [] }, { reviews, by: reviews ? by : [] }, {});
    });
    if (result.status === "published") this.#schema = next;
    return result;
  }
  /** Refused, with a list, if anything in force would stop being valid. */
  async #adopt(c: Ctx, cs: ChangeRow, actor: Actor, op: SchemaOp): Promise<{ seq: number; citations: string[] }> {
    if (op.base !== c.schema.digest) throw new AkbError("STALE_BASE", "the schema changed after this was proposed; propose it again");
    const next = new Schema(op.schema), bad: string[] = [], see: See = (space, audience) => actor.kind === "system" || (this.#may(actor, c.schema, space) && c.schema.canRead(actor.audience, audience));
    let more = false;
    for (const r of await c.db.all("SELECT DISTINCT e.space, e.key, e.kind, r.rev, r.data, r.audience FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id JOIN akb_entry e ON e.id=p.entry_id WHERE p.retired_seq IS NULL AND p.valid_to>?", [c.now])) {
      try { next.check(r.kind, parsed(r.data)); next.readable(r.audience); next.spaceType(r.space); }
      catch (e) { if (see(r.space, r.audience)) bad.push(`${cite(r.space, r.key, r.rev)}: ${errorOf(e).message}`); else more = true; }
    }
    // Old history must stay readable too.
    const lost = new Set<string>();
    for (const r of await c.db.all("SELECT DISTINCT e.space, e.kind, r.audience FROM akb_entry e JOIN akb_revision r ON r.entry_id=e.id")) if (!next.kinds.has(r.kind)) { if (see(r.space, r.audience)) lost.add(r.kind); else more = true; }
    for (const k of lost) bad.push(`kind ${k} is still used in history`);
    // What makes two entries the same, what may be embedded and who reads a field may all have changed, so those are checked again.
    if (!bad.length && !more) {
      await identify(c.db, next);
      const view = new View(next), ids = new Set<string>();
      await c.db.all("DELETE FROM akb_reference");
      for (const r of await c.db.all("SELECT r.id, r.entry_id, r.data, r.audience, e.kind FROM akb_revision r JOIN akb_entry e ON e.id=r.entry_id WHERE r.erased_at IS NULL")) { ids.add(r.entry_id); await refer(c.db, view, next.kind(r.kind), r.id, parsed(r.data), r.audience); }
      for (const id of ids) try { await this.#consistent({ ...c, schema: next }, new Set([id]), see); } catch (e) { if (!(e instanceof AkbError)) throw e; if (!bad.includes(e.message)) bad.push(e.message); }
      // What was only a link may now be something an entry rests on.
      const grew = (kind: string) => { const old = c.schema.kinds.get(kind)?.relations ?? {}, now = next.kinds.get(kind)?.relations ?? {}; return Object.keys(now).some((f) => now[f] === "requires" && old[f] !== "requires"); };
      const at = { ...c, schema: next }, line = answering(at, see), seq = await this.#nextSeq(c);
      for (const e of await c.db.all("SELECT id, kind FROM akb_entry")) if (grew(e.kind)) try { if (await this.#grounded(at, see, { seq, line, own: new Set([e.id]), naming: [], fresh: new Set(), was: c.schema })) more = true; } catch (x) { if (!(x instanceof AkbError)) throw x; if (!bad.includes(x.message)) bad.push(x.message); }
    }
    if (bad.length || more) throw new AkbError("INVALID_SCHEMA", `${bad.length ? `${bad.length} entries do not` : "something outside your access does not"} fit the new schema${more && bad.length ? ", and something outside your access" : ""}`, bad.sort());
    await this.#saveSchema(c.db, next, c.now);
    const seq = await this.#event(c, actor, "schema.changed", cs.id, { digest: next.digest, name: next.source.name, version: next.source.version, rules: sha256(JSON.stringify(next.source)), replaced: sha256(JSON.stringify(c.schema.source)), row: filedRow(cs) });
    await c.db.all("UPDATE akb_changeset SET status='published', published_seq=? WHERE id=?", [seq, cs.id]);
    return { seq, citations: [] };
  }

  // ---------------------------------------------------------------- moving
  /** @internal Everything in force or scheduled, for export and import planning. With `ended`, also what is over. */
  async _live(actor: Actor, spaces: string[], ended = false) {
    const { v, now } = !ended ? await this.#moment() : await this.#read(async (c) => ({ v: new View(c.schema, await loadEntries(c.db, LATEST, { spaces: [...new Set([...spaces, MAIN])] }, "")), now: c.now }));
    const can = v.schema.readable(actor.audience), out = [];
    for (const space of spaces) this.#allowed(actor, v.schema, space);
    for (const space of [...spaces].sort()) for (const key of v.keys(space)) {
      const e = must(v.find(space, key), "an entry"), kind = v.schema.kind(e.kind);
      for (const p of [...e.periods].sort((a, b) => a.layer - b.layer || (a.from < b.from ? -1 : 1))) {
        if ((p.to <= now && !ended) || !can.has(p.rev.audience)) continue;
        let data = v.visible(kind, p.rev.data, p.rev.audience, actor.audience);
        const refs: string[] = [], at = p.from > now ? p.from : now;
        // The names of what is gone stay, so that an import still knows its own entry. Those the caller may not know do not.
        for (const f in kind.relations) if (data[f]) { const known = textsIn(data[f]).flatMap((k) => { const n = v.named(actor, space, k, at, now); return n === null ? [] : [n ?? k]; }); if (known.length) data[f] = known; else delete data[f]; }
        if (p.rev.refs.length) {
          data = v.seesAll(actor) ? data : v.masked(actor, space, data, cite(space, key, p.rev.rev), at, now);
          // Point references at the current key, so an export never needs entries that were replaced.
          const map = new Map(refsIn(data).flatMap((k) => { const f = v.seen(actor, around(space), k, at, now); return f ? [[k, f.entry.key] as const] : []; }));
          data = mapStrings(data, (s) => s.replace(REF, (_: string, k: string) => `{{${map.get(k) ?? k}}}`));
          refs.push(...map.values());
        }
        out.push({ space, key, kind: e.kind, managed_by: e.managed_by, rev: p.rev.rev, /** The revision a change must name: the newest in force or scheduled, else the newest of all. */ last_rev: Math.max(...e.periods.filter((x) => x.to > now).map((x) => x.rev.rev), 0) || e.last_rev, title: p.rev.title, audience: p.rev.audience, tags: p.rev.tags, pinned: p.rev.pinned, layer: p.layer, valid_from: p.from, valid_to: p.to, current: p.from <= now && now < p.to, data, refs });
      }
    }
    return out;
  }
  /** @internal */
  async _package(name: string) { return this.#read(async (c) => ({ now: c.now, row: (await c.db.all("SELECT * FROM akb_package WHERE name=?", [name]))[0], items: new Map((await c.db.all("SELECT item, hash FROM akb_package_item WHERE package=? AND item<>?", [name, SALT_ITEM])).map((r) => [r.item, r.hash])) })); }
  /** @internal Those of a package's items this caller may not read, and whether each still counts. */
  async _hidden(actor: Actor, items: string[]): Promise<Map<string, boolean>> {
    return this.#read(async (c) => {
      const out = new Map<string, boolean>();
      for (const id of items) {
        const n = named(id.split("#")[0] ?? ""), e = n && await this.#entry(c, n.space, n.key);
        if (!e) continue;
        const live = (await this.#lives(c, e.id)).filter((p) => p.pt > c.now), said = live.length ? live : await c.db.all("SELECT audience FROM akb_revision WHERE entry_id=? ORDER BY rev DESC LIMIT 1", [e.id]);
        if (!this.#may(actor, c.schema, e.space) || said.some((r) => !c.schema.canRead(actor.audience, r.audience))) out.set(id, live.length > 0);
      }
      return out;
    });
  }
  /** @internal Refuses marks an import may not bring in, as publishing would. */
  async _unmarked(ops: ContentOp[]): Promise<void> {
    await this.#read(async (c) => { for (const o of ops) await this.#unmarked(c, strings(readJson(JSON.stringify(o))), o.op === "update" ? await this.#entry(c, o.space ?? MAIN, o.key) : undefined); });
  }
  /** @internal */
  async _recordPackage(actor: Actor, p: { name: string; version: string; digest: string; changeset: string | null; items: Map<string, string> }) {
    await this.#write(async (c) => {
      await insert(c.db, "akb_package", { name: p.name, version: p.version, digest: p.digest, changeset_id: p.changeset, at: c.now }, "ON CONFLICT (name) DO UPDATE SET version=excluded.version, digest=excluded.digest, changeset_id=excluded.changeset_id, at=excluded.at");
      await c.db.all("DELETE FROM akb_package_item WHERE package=?", [p.name]);
      for (const [i, h] of p.items) await insert(c.db, "akb_package_item", { package: p.name, item: i, hash: h });
      await this.#event(c, actor, "package.imported", null, { name: p.name, version: p.version, row: await this.#packed(c, p.name) });
    });
  }
  /** Gives the record of a package a new salt, and hashes it for the log. */
  async #packed(c: Ctx, name: string): Promise<string> {
    await insert(c.db, "akb_package_item", { package: name, item: SALT_ITEM, hash: salt() });
    return packageRow(must((await c.db.all("SELECT * FROM akb_package WHERE name=?", [name]))[0], "a package"), await c.db.all("SELECT * FROM akb_package_item WHERE package=?", [name]));
  }
  /** @internal Compare with visible publications so a partial history cannot be mistaken for a complete one. */
  async _reconcileRange(since: number) {
    return this.#read(async ({ db }) => {
      const events = await db.all("SELECT action FROM akb_event WHERE seq>? AND action IN ('changeset.published','space.erased','changeset.undone','schema.changed')", [since]);
      if (events.some(e => e.action !== "changeset.published")) throw new AkbError("CONFLICT", "review undo, erasure or schema changes before importing");
      return events.length;
    });
  }
  /** Where this store stands: its last event. Keep it somewhere else, and `compare` can tell later whether a file is the same store, moved on. Null when nothing has happened yet. */
  async checkpoint(): Promise<Checkpoint | null> {
    const [e] = await this.#driver.read((db) => typed(db).all("SELECT seq, hash, at FROM akb_event ORDER BY seq DESC LIMIT 1"));
    return e ? e : null;
  }
  /**
   * Does this store contain that moment? `held`: yes, with everything before it. `older`: it ends earlier, as a backup does.
   * `forked`: something else happened in that place. An event's hash covers the one before it, so one event speaks for all.
   * It is `forked` too when an erasure took something from a space where nothing can be erased: this library never does that.
   */
  async compare(mark: Pick<Checkpoint, "seq" | "hash">): Promise<"held" | "older" | "forked"> {
    if (!Number.isSafeInteger(mark?.seq) || mark.seq < 1 || typeof mark.hash !== "string") throw new AkbError("INVALID", "compare needs a checkpoint: { seq, hash }");
    return this.#read(async ({ db, schema }) => {
      const [e] = await db.all("SELECT hash FROM akb_event WHERE seq=?", [mark.seq]);
      if (e?.hash !== mark.hash) return e ? "forked" : "older";
      if (!(await db.all("SELECT seq FROM akb_event WHERE seq>? AND action='space.erased' LIMIT 1", [mark.seq])).length) return "held";
      const log = (await db.all("SELECT * FROM akb_event WHERE action IN ('changeset.submitted','changeset.published','signal.opened','space.erased') ORDER BY seq")).map((x) => ({ e: x, d: parsed(x.details) }));
      return wronglyErased(log, await erasable(db, schema)).length ? "forked" : "held";
    });
  }
  /** Complete copy with history, for backup or for moving between SQLite and Postgres. */
  async dump(): Promise<{ akb_dump: 1; tables: Record<string, Cells[]> }> {
    return this.#read(async (c) => { const tables: Record<string, Cells[]> = {}; for (const t of TABLE_NAMES) tables[t] = (await rows<Cells>(c.db, `SELECT * FROM ${t} ORDER BY 1, 2`)).map((r) => ({ ...r })); return { akb_dump: 1 as const, tables }; });
  }
  static async restore<K extends object = CoreKinds>(driver: Driver, dump: { tables: Record<string, Loose[]> }, opts: OpenOptions = {}): Promise<Akb<K>> {
    if (!dump?.tables || TABLE_NAMES.some((t) => dump.tables[t] && !Array.isArray(dump.tables[t]))) throw new AkbError("INVALID", "not an AKB dump");
    const kb = new Akb<K>(driver, opts);
    // All or nothing: a copy that fails its own checks leaves an empty database behind.
    await driver.write(async (raw) => {
      const db = typed(raw);
      await create(db, driver.dialect);
      for (const t of TABLE_NAMES) for (const r of t === "akb_publication" ? [...dump.tables[t] ?? []].sort((a, b) => Number(a.retired_seq === null) - Number(b.retired_seq === null)) : dump.tables[t] ?? []) {
        // A dump from format 1 has no topics, and kept successors and identities elsewhere.
        const { superseded_by: _, superseded_seq: __, identity: ___, ...row }: Loose = t === "akb_entry" ? { ...r, topic: r.topic ?? (String(r.key).startsWith(ERASED_KEY) ? "" : topicOf(String(r.key))) } : r, cols = Object.keys(row);
        if (cols.some((x) => !/^[a-z_]+$/.test(x))) throw new AkbError("INVALID", "not an AKB dump");
        await raw.all(`INSERT INTO ${t} (${cols.join(",")}) VALUES (${marks(cols.length)})`, Object.values(row).map(cell));
      }
      for (const r of dump.tables.akb_entry ?? []) if (r.superseded_by) await raw.all("INSERT INTO akb_successor (entry_id,successor_id,published_seq) VALUES (?,?,?)", [r.id ?? null, r.superseded_by, r.superseded_seq ?? null].map(cell));
      kb.#schema = await kb.#loadSchema(db);
      await identify(db, kb.#schema);
      const bad = (await kb.#integrity(db, kb.#schema)).problems;
      if (bad.length) throw new AkbError("BAD_DIGEST", "the copy does not match its own hashes", bad);
    });
    return kb;
  }
}
/** The last revision of an entry. Every entry has one. */
const newestOf = async (db: Db, id: string) => must((await db.all("SELECT * FROM akb_revision WHERE entry_id=? ORDER BY rev DESC LIMIT 1", [id]))[0], "a revision");
/** When a key has an answer from now on, and whether whoever hears of it may look there: from each space, and from whatever replaced the entry there. The first that covers a moment answers. */
function answering(c: Ctx, see: See) {
  const lines = new Map<string, { key: string; from: string; to: string; audience: string; /** Not when only an old name leads there that they could never read anything under. */ led: boolean; open: boolean }[]>();
  return async (space: string, key: string) => {
    let l = lines.get(`${space} ${key}`);
    if (l) return l;
    lines.set(`${space} ${key}`, l = []);
    for (const s of around(space)) for (let [e] = await c.db.all("SELECT id, space, key FROM akb_entry WHERE space=? AND key=?", [s, key]), first = e?.id, led = true; e; [e] = await c.db.all("SELECT e.id, e.space, e.key FROM akb_successor s JOIN akb_entry e ON e.id=s.successor_id WHERE s.entry_id=? AND s.retired_seq IS NULL", [e.id])) {
      for (const p of await c.db.all("SELECT p.valid_from, p.valid_to, r.audience FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id WHERE p.entry_id=? AND p.retired_seq IS NULL AND p.valid_to>? ORDER BY p.layer DESC", [e.id, c.now])) l.push({ key: e.key, from: p.valid_from, to: p.valid_to, audience: p.audience, led, open: led && see(e.space, p.audience) });
      if (e.id === first) { const had = await c.db.all("SELECT DISTINCT r.audience FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id WHERE p.entry_id=? AND p.retired_seq IS NULL", [e.id]); led = !had.length || had.some((r) => see(s, r.audience)); }
      // Nothing after one that is there for good is ever asked.
      if (l.some((x) => x.from <= c.now && x.to === MAX_TIME)) return l;
    }
    return l;
  };
}
/** Records which facts a revision embeds, and who can read the fields that do. */
async function refer(db: Db, view: View, kind: CompiledKind, id: string, data: Json, audience: string) {
  for (const r of referencesOf(view, kind, data, audience)) await insert(db, "akb_reference", { revision_id: id, ...r }, "ON CONFLICT DO NOTHING");
}
/** Records what makes each revision the same as another, under one schema. */
async function identify(db: Db, schema: Schema) {
  await db.all("DELETE FROM akb_identity");
  for (const r of await db.all("SELECT r.id, r.data, e.key, e.kind FROM akb_revision r JOIN akb_entry e ON e.id=r.entry_id WHERE r.erased_at IS NULL")) {
    const identity = identityOf(schema.kind(r.kind), r.key, parsed(r.data));
    if (identity !== null) await insert(db, "akb_identity", { revision_id: r.id, identity });
  }
}
/** A row of a dump. */
type Cells = Record<string, SqlValue>;
const cell = (v: unknown): SqlValue => { if (v === null || typeof v === "string" || (typeof v === "number" && Number.isFinite(v))) return v; throw new AkbError("INVALID", "not an AKB dump: a cell is a text, a number or null"); };
const create = (db: Pick<Sql, "script">, dialect: "sqlite" | "postgres") => db.script(`${ddl(dialect)}\nINSERT INTO akb_meta (format) VALUES (${FORMAT});`);
