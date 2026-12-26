import { sqlite } from "./driver.ts";
import type { Driver, Sql, Row } from "./driver.ts";
import { AkbAgent } from "./agent.ts";
import { COLUMNS, ddl, FORMAT, TABLE_NAMES } from "./ddl.ts";
import { Kernel, topicOf, versionIn } from "./kernel.ts";
import { PAST_CORES, Schema, type ActorKind, type CompiledKind, type Json, type OpName, type SchemaFile } from "./schema.ts";
import type { Kinds as CoreKinds } from "./core-types.ts";
import { wordsOf, type Situation } from "./triggers.ts";
import { AkbError, MAX_TIME, MIN_TIME, canonical, revisionText, salt, sha256, tidy, toTime, uuidv7 } from "./util.ts";
import { z } from "zod";
import { ALIKE, ENDING_DAYS, LATEST, REF, UNUSED_DAYS, chunks, count, Snapshot, View, addDays, around, cite, claimOf, identityOf, loadEntries, mapStrings, marks, pack, refsIn, snippet, strings, type Found, type Held } from "./view.ts";

/** Who is calling. The host builds this from a login or key; it is never read from a tool argument. */
export type Actor = {
  id: string; kind: ActorKind; roles?: string[];
  /** Highest audience this caller may read. */
  audience: string;
  /** Spaces this caller may use, most specific first: ["user:42", "main"]. `type:*` allows any of a type. */
  spaces?: string[];
};
export type Evidence = { type: "document" | "human" | "system" | "conversation" | "web" | "entry"; ref: string; quote?: string };
export type Period = { from?: string; to?: string };
export type KindMap = Record<string, any>;

type Common = { space?: string; key: string; valid?: Period; override?: boolean };
export type CreateFields<K extends KindMap = CoreKinds> = { [N in keyof K & string]: Common & {
  kind: N; title: string; audience?: string; tags?: string[]; pinned?: boolean; data: K[N];
  /** Keys of existing entries that read alike but are about something else. Kept on record with the change. */
  distinct_from?: string[];
} }[keyof K & string];
export type Op<K extends KindMap = CoreKinds> =
  | ({ op: "create" } & CreateFields<K>)
  | ({ op: "supersede"; replaces: { space?: string; key: string; base: number }[] } & CreateFields<K>)
  | ({ op: "update"; base: number; correct?: boolean; distinct_from?: string[]; set: { title?: string; audience?: string; tags?: string[]; pinned?: boolean; data?: { [f: string]: unknown } } } & Common)
  | { op: "retire"; space?: string; key: string; base: number; from?: string }
  | { op: "verify"; space?: string; key: string; base: number };
export type Submission<K extends KindMap = CoreKinds> = { ops: Op<K>[]; reason: string; evidence?: Evidence[]; run?: string; idempotency_key?: string };
export type SubmitResult = { id: string; status: "published" | "pending"; seq: number | null; reviews_needed: number; review_by: string[]; citations: string[];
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
  unresolved?: string[];
};
export type ReadOptions = { spaces?: string[]; at?: string; known?: number | string; raw?: boolean };
export type SearchHit = { citation: string; space: string; key: string; kind: string; title: string; snippet: string; trust: string; stale: boolean; score: number;
  /** Which parts of the entry's trigger fitted the situation, such as "command gh pr merge". */
  matched?: string[] };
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

type Ctx = { db: Sql; schema: Schema; now: string };
type Pub = Row;
type Need = { reviews: number; by: string[] };
type InternalOptions = { package?: string; /** A package that no longer locks its entries, but once did. */ from?: string; imported?: boolean; /** What the author may read, so a later refusal names nothing else. */ author?: { audience: string; spaces?: string[] }; salt?: string };
/** Tells whether everyone who will read a message may see an entry it names. */
type See = (space: string, audience: string) => boolean;
/** What a change to an entry builds on and touches. Policy, the read guard and publishing all work from this one answer. */
type Reach = {
  /** The version whose content an update edits. */
  content?: Row;
  /** The periods the new version takes. */
  pieces: [string, string][];
  /** Published versions that lose some of their time. */
  cut: Row[];
  /** Standing versions a temporary one hides. */
  under: Row[];
};

const text = (max: number) => z.string().max(max), keyed = { space: text(200).optional(), key: text(200) }, revision = z.number().int().min(0).max(LATEST);
const Valid = z.strictObject({ from: text(40).optional(), to: text(40).optional() }).optional();
const Data = z.record(z.string(), z.unknown()).refine((d) => JSON.stringify(d).length <= 1_000_000, "is over 1,000,000 characters; split it into several entries");
const Tags = z.array(text(100)).max(100), Others = z.array(text(400)).max(100).optional();
const made = { ...keyed, valid: Valid, override: z.boolean().optional(), kind: text(100), title: text(500), audience: text(100).optional(), tags: Tags.optional(), pinned: z.boolean().optional(), data: Data, distinct_from: Others };
/** The only changes anyone can submit. Checked here because hosts and files bypass the tools' own checks. */
const Changes = z.array(z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("create"), ...made }),
  z.strictObject({ op: z.literal("supersede"), ...made, replaces: z.array(z.strictObject({ ...keyed, base: revision })).min(1) }),
  z.strictObject({ op: z.literal("update"), ...keyed, valid: Valid, override: z.boolean().optional(), base: revision, correct: z.boolean().optional(), distinct_from: Others,
    set: z.strictObject({ title: text(500).optional(), audience: text(100).optional(), tags: Tags.optional(), pinned: z.boolean().optional(), data: Data.optional() }) }),
  z.strictObject({ op: z.literal("retire"), ...keyed, base: revision, from: text(40).optional() }),
  z.strictObject({ op: z.literal("verify"), ...keyed, base: revision }),
])).min(1, "a change set needs at least one change");
const Submitted = z.object({ ops: Changes, reason: text(10_000).refine((r) => !!r.trim(), "say why: reason is required"), run: text(200).optional(), idempotency_key: text(200).optional(),
  evidence: z.array(z.strictObject({ type: z.enum(["document", "human", "system", "conversation", "web", "entry"]), ref: text(4000).min(1), quote: text(20_000).optional() })).max(10_000) });
const some = (n: number, each: number) => z.array(text(each)).max(n).optional();
const Doing = z.strictObject({ task: text(10_000).optional(), files: some(1000, 1000), commands: some(100, 100_000), errors: some(100, 300), labels: some(100, 300) }).optional();
const Wordings = z.array(text(1000)).max(8).optional();
/** Salted, and the salt goes when the text is erased, so the hash that stays in the log cannot be used to guess it. */
const contentHash = (s: string, sub: { ops: unknown; reason: string; evidence: unknown }) => sha256(s + canonical({ ops: sub.ops, reason: sub.reason, evidence: sub.evidence }));
/** Fields given replace those held; null removes one. */
const patch = (held: Json, set: Json = {}): Json => Object.fromEntries(Object.entries({ ...held, ...set }).filter(([, v]) => v !== null));
const stateHash = (e: Row, successor: string | null, secret: string, pubs: Row[]) =>
  // A list of plain text is its own canonical form.
  sha256(secret + JSON.stringify([e.space, e.key, e.kind, e.managed_by, successor, pubs.map((p) => `${p.layer} ${p.valid_from} ${p.valid_to} ${p.revision_id}`).sort()]));
/** Is something published for the whole of this stretch? */
const holds = (live: Row[], [from, to]: [string, string]) => { let t = from; for (const p of live) if (p.pf <= t && t < p.pt) t = p.pt; return t >= to; };
const hidden = () => new AkbError("DENIED", "this change clashes with something outside your access; ask someone who can see it");

/** Where a check that found nothing wrong got to. */
type Proof = { seq: number; hash: string; others: number };
const KEY = /^[a-z0-9]+([._-][a-z0-9]+)*$/;
/** Lists of what an agent may do about a lookalike come from `competing` in the schema. */
type Alike = { op: Row; hits: Lookalike[]; undeclared: Lookalike[] };

export class Akb<K extends KindMap = CoreKinds> {
  #driver: Driver; #schema!: Schema; #clock: () => Date; #opts: OpenOptions;
  #snap: Snapshot | undefined; #loading: { started: boolean; done: Promise<Snapshot> } | undefined; #coldReads = 0; #wrote = 0; #deaf = false; #rehearsal = false; #proven: Proof | undefined;
  /** The schema last read, by the digest it was stored under. A newer core changes the digest worked out here, not the one stored. */
  #held: { stored: string; schema: Schema } | undefined;
  private constructor(driver: Driver, opts: OpenOptions) { this.#driver = driver; this.#opts = opts; this.#clock = opts.clock ?? (() => new Date()); }

  static async open<K extends KindMap = CoreKinds>(driver: Driver, opts: OpenOptions = {}): Promise<Akb<K>> {
    const kb = new Akb<K>(driver, opts);
    // On Postgres, to_regclass could answer from a cache that predates the wait for the lock.
    const there = async (db: Sql) => (await db.all(driver.dialect === "sqlite" ? "SELECT 1 FROM sqlite_master WHERE name='akb_schema'" : "SELECT 1 FROM pg_class WHERE relname='akb_schema' AND pg_table_is_visible(oid)")).length > 0;
    // One transaction, checked again under its lock: two processes may start at once, and either may die halfway.
    if (!(await driver.read(there))) await driver.write(async (db) => {
      if (await there(db)) return;
      kb.#schema = new Schema(opts.schema);
      await create(db, driver.dialect);
      await kb.#saveSchema(db);
    });
    {
      const format = await driver.read(async (db) => (await db.all("SELECT format FROM akb_meta"))[0]?.format as number).catch(() => 1);
      if (format !== FORMAT) throw new AkbError("STORE_FORMAT", `this store has format ${format} and this version of akb-core reads format ${FORMAT}; write it out with akb dump from the version that made it, then akb restore here`, { format });
      // The number alone would let a store from an unreleased build open and then fail at its first read.
      const have = new Set((await driver.read((db) => db.all(driver.dialect === "sqlite" ? "SELECT m.name AS t, c.name AS c FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type='table'" : "SELECT c.relname AS t, a.attname AS c FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.relname LIKE 'akb%' AND pg_table_is_visible(c.oid) AND a.attnum>0 AND NOT a.attisdropped"))).map((r) => `${r.t}.${r.c}`));
      const lacks = [...COLUMNS].flatMap(([t, list]) => list.map((c) => `${t}.${c}`)).filter((c) => !have.has(c));
      if (lacks.length) throw new AkbError("STORE_FORMAT", `this store says it has format ${format} but was made by a build that was never released: it lacks ${lacks.slice(0, 5).join(", ")}; write it out with akb dump from that build, then akb restore here`, { format, lacks });
      kb.#schema = await driver.read((db) => kb.#loadSchema(db));
      if (opts.schema) {
        // Adopting it is refused below if it gives too much away. A store that has it already still opens.
        const want = new Schema(opts.schema, true);
        if (want.digest !== kb.#schema.digest) {
          if (!opts.migrate) throw new AkbError("SCHEMA_DRIFT", `the database uses ${kb.#schema.source.name}@${kb.#schema.source.version}, the code expects ${want.source.name}@${want.source.version}`);
          const r = await kb.setSchema({ id: "akb-migrate", kind: "system", audience: kb.#schema.audiences()[0]! }, opts.schema, { reason: `Adopt ${want.source.name} ${want.source.version}` });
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
    const x = a as Partial<Actor> | null, strings = (l: unknown) => l === undefined || (Array.isArray(l) && l.every((s) => typeof s === "string"));
    if (!x || typeof x !== "object" || typeof x.id !== "string" || !x.id || x.id.includes("\0") || !x.id.isWellFormed() || !["human", "agent", "system"].includes(x.kind!) || typeof x.audience !== "string" || !this.schema.audiences().includes(x.audience) || !strings(x.roles) || !strings(x.spaces))
      throw new AkbError("DENIED", `the host did not say who is calling; an actor needs an id, a kind and an audience of ${this.schema.audiences().join(", ")}`);
  }
  close() { return this.#driver.close(); }

  // ---------------------------------------------------------------- plumbing
  #now() { return this.#clock().toISOString(); }
  async #saveSchema(db: Sql) {
    const [r] = await db.all("SELECT COALESCE(MAX(seq),0) AS n FROM akb_schema");
    await db.all("INSERT INTO akb_schema (seq,digest,body,at) VALUES (?,?,?,?)", [r!.n + 1, this.#schema.digest, JSON.stringify(this.#schema.source), this.#now()]);
  }
  async #loadSchema(db: Sql): Promise<Schema> {
    const [r] = await db.all("SELECT seq, digest FROM akb_schema ORDER BY seq DESC LIMIT 1");
    if (this.#held?.stored === r!.digest) return this.#held!.schema;
    // A store without a schema of its own follows the core, as one that extends it does.
    const schema = PAST_CORES.has(r!.digest) ? new Schema() : new Schema(JSON.parse((await db.all("SELECT body FROM akb_schema WHERE seq=?", [r!.seq]))[0]!.body), true);
    // It stays open and is read as the core allows, so that it can be corrected here.
    if (schema.narrowed) process.emitWarning(`the schema in this store, ${schema.source.name}@${schema.source.version}, gives too much away, and that part is not followed. ${schema.narrowed}. Correct this in the project's schema file, or in the set that brings it, and adopt it with setSchema, migrate: true or akb schema apply`, "AkbWarning");
    this.#held = { stored: r!.digest, schema };
    return schema;
  }
  // Another process may have changed the schema, so each transaction starts from the stored one.
  async #write<T>(fn: (c: Ctx) => Promise<T>) {
    const r = await this.#driver.write(async (db) => { this.#schema = await this.#loadSchema(db); return fn({ db, schema: this.#schema, now: this.#now() }); });
    this.#wrote = Date.now(); // a caller always sees its own writes
    return r;
  }
  #read<T>(fn: (c: Ctx) => Promise<T>) { return this.#driver.read(async (db) => { this.#schema = await this.#loadSchema(db); return fn({ db, schema: this.#schema, now: this.#now() }); }); }

  async #event(c: Ctx, actor: { id: string; kind: string }, action: string, objectId: string | null, details: unknown): Promise<number> {
    const [last] = await c.db.all("SELECT seq, hash FROM akb_event ORDER BY seq DESC LIMIT 1");
    const seq = (last?.seq ?? 0) + 1, prev = last?.hash ?? "", d = canonical(details);
    const hash = sha256(prev + canonical({ seq, at: c.now, actor: actor.id, kind: actor.kind, action, object: objectId, details: d }));
    await c.db.all("INSERT INTO akb_event (seq,at,actor_id,actor_kind,action,object_id,details,prev_hash,hash) VALUES (?,?,?,?,?,?,?,?,?)", [seq, c.now, actor.id, actor.kind, action, objectId, d, prev, hash]);
    return seq;
  }
  async #nextSeq(c: Ctx) { return ((await c.db.all("SELECT COALESCE(MAX(seq),0) AS n FROM akb_event"))[0]!.n as number) + 1; }

  // ---------------------------------------------------------------- the copy in memory
  /** The current state, in memory. SQLite says without a query whether anything was committed; Postgres is asked for its last change number. */
  async #view(): Promise<Snapshot> {
    const s = this.#snap, version = this.#driver.version;
    if (s && !s.kernel.dead && (version ? version() === s.version : s.checked > this.#wrote && Date.now() - s.checked < (this.#opts.maxStaleMs ?? 0))) return s;
    // Callers that arrive before a load begins share it. One already running may have missed the caller's own write.
    if (this.#loading && !this.#loading.started) return this.#loading.done;
    const before = this.#loading?.done.catch(() => {}), mine: { started: boolean; done: Promise<Snapshot> } = { started: false, done: undefined as never };
    mine.done = (async () => {
      await before;
      try {
        return await this.#driver.read((db) => { mine.started = true; return this.#sync(db); });
      } finally { if (this.#loading === mine) this.#loading = undefined; }
    })();
    this.#loading = mine;
    return mine.done;
  }
  /** Brings the copy up to date inside a transaction. What a write sees is not committed yet, so then readers must look again. */
  async #sync(db: Sql, writing = false): Promise<Snapshot> {
    const version = writing ? NaN : this.#driver.version?.() ?? 0, checked = writing ? 0 : Date.now();
    let s = this.#snap;
    if (!s || s.kernel.dead || s.worn || !(await s.follow(db))) {
      this.#schema = await this.#loadSchema(db);
      s = await Snapshot.load(db, this.#schema, this.#opts.embedder?.model);
      if (!this.#snap || this.#snap.kernel.dead || s.seq >= this.#snap.seq) this.#snap = s;
    }
    s.version = version; s.checked = checked;
    return s;
  }
  /** Loads the copy now instead of on the second read. Worth calling when a server starts. */
  async warm(): Promise<{ entries: number; head: number }> { const s = await this.#view(); return { entries: s.byId.size, head: s.head }; }
  /** Just enough of the state after change `seq` to read some keys: the entries, what replaced them, and the facts they embed. */
  async #slice(c: Ctx, spaces: string[], keys: string[], seq: number): Promise<View> {
    const v = new View(c.schema), asked = new Set<string>();
    const byKey = async (where: string[], list: string[]) => {
      const news = list.filter((k) => !asked.has(`${where} ${k}`));
      for (const k of news) asked.add(`${where} ${k}`);
      return news.length ? (await c.db.all(`SELECT id FROM akb_entry WHERE space IN (${marks(where.length)}) AND key IN (${marks(news.length)})`, [...where, ...news])).map((r) => r.id as string) : [];
    };
    let ids = await byKey(spaces, keys);
    while (ids.length) {
      const next: string[] = [];
      for (const e of await loadEntries(c.db, seq, { ids })) {
        v.put(e);
        if (e.successor) next.push(e.successor);
        next.push(...await byKey(around(e.space), [...new Set(e.periods.flatMap((p) => p.rev.refs))]));
      }
      ids = [...new Set(next)].filter((id) => !v.byId.has(id));
    }
    return v;
  }
  /** The state a read asks for: the one in memory, or one rebuilt from history. */
  async #state(actor: Actor, opts: ReadOptions): Promise<{ v: View; spaces: string[]; at: string; now: string }> {
    const now = this.#now(), at = opts.at ? toTime(opts.at) : now;
    if (opts.known === undefined) { const v = await this.#view(); return { v, spaces: this.#lookIn(actor, v.schema, opts.spaces), at, now }; }
    return this.#read(async (c) => { const spaces = this.#lookIn(actor, c.schema, opts.spaces); return { v: new View(c.schema, await loadEntries(c.db, await this.#seqAt(c, opts.known), { spaces: [...new Set([...spaces, "main"])] })), spaces, at, now }; });
  }

  #may(actor: Pick<Actor, "spaces">, schema: Schema, space: string): boolean {
    const type = schema.spaceType(space);
    return (actor.spaces ?? ["main"]).some((s) => s === space || s === `${type}:*`);
  }
  #allowed(actor: Actor, schema: Schema, space: string) {
    if (!this.#may(actor, schema, space)) throw new AkbError("DENIED", `${actor.id} has no access to ${space}`);
  }
  #lookIn(actor: Actor, schema: Schema, opts?: string[]): string[] {
    const own = (actor.spaces ?? ["main"]).filter((s) => !s.endsWith(":*"));
    const list = [...new Set(opts ?? own)];
    for (const s of list) this.#allowed(actor, schema, s);
    // Specific spaces answer first; main is the fallback.
    return list.sort((a, b) => Number(a === "main") - Number(b === "main"));
  }
  #entry(c: Ctx, space: string, key: string) { return c.db.all("SELECT * FROM akb_entry WHERE space=? AND key=?", [space, key]).then((r) => r[0]); }
  async #inForce(c: Ctx, entryId: string, at: string, seq: number): Promise<Row | undefined> {
    return (await c.db.all(`SELECT r.*, p.valid_from AS pf, p.valid_to AS pt FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id
      WHERE p.entry_id=? AND p.published_seq<=? AND (p.retired_seq IS NULL OR p.retired_seq>?) AND p.valid_from<=? AND ?<p.valid_to
      ORDER BY p.layer DESC LIMIT 1`, [entryId, seq, seq, at, at]))[0];
  }
  /** Finds the version in force, following supersession when the old key has nothing. */
  async #resolve(c: Ctx, spaces: string[], key: string, at: string, seq: number): Promise<{ entry: Row; rev: Row } | undefined> {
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
  async #next(c: Ctx, id: string, seq = LATEST): Promise<Row | undefined> {
    return (await c.db.all("SELECT e.* FROM akb_successor s JOIN akb_entry e ON e.id=s.successor_id WHERE s.entry_id=? AND s.published_seq<=? AND (s.retired_seq IS NULL OR s.retired_seq>?)", [id, seq, seq]))[0];
  }
  async #seqAt(c: Ctx, known?: number | string): Promise<number> {
    if (known === undefined) return LATEST;
    if (typeof known === "number") { if (!Number.isSafeInteger(known)) throw new AkbError("INVALID", "known is a change number or a time"); return Math.min(known, LATEST); }
    return (await c.db.all("SELECT COALESCE(MAX(seq),0) AS n FROM akb_event WHERE at<=?", [toTime(known)]))[0]!.n;
  }

  // ---------------------------------------------------------------- reading
  /** The version in force for a business date (`at`), as the knowledge base stood at `known`. */
  async get<N extends keyof K & string>(actor: Actor, key: string, opts: ReadOptions & { kind?: N } = {}): Promise<Entry<K[N]> | null> {
    const now = this.#now(), at = opts.at ? toTime(opts.at) : now;
    if (!KEY.test(key)) return null;
    // A script that reads once should not load everything, so the first read goes to the database.
    const direct = opts.known !== undefined || (!this.#snap && this.#coldReads++ < 1);
    let v: View, spaces: string[];
    if (direct) [v, spaces] = await this.#read(async (c) => { const s = this.#lookIn(actor, c.schema, opts.spaces); return [await this.#slice(c, s, [key], await this.#seqAt(c, opts.known)), s] as const; });
    else { v = await this.#view(); spaces = this.#lookIn(actor, v.schema, opts.spaces); }
    const found = v.resolve(spaces, key, at);
    // Same answer for missing and forbidden, so a caller cannot probe for hidden keys.
    if (!found || !v.schema.canRead(actor.audience, found.period.rev.audience) || (opts.kind && found.entry.kind !== opts.kind)) return null;
    return v.present(actor, found, key, { at, now, raw: opts.raw }) as Entry<K[N]>;
  }
  /** The number of the last change to what the knowledge base says. Use it as a cache key. */
  async head(): Promise<number> { return (await this.#view()).head; }

  async list(actor: Actor, opts: ReadOptions & { kind?: string; prefix?: string; tag?: string; limit?: number; /** For reading page by page, in key order: the last key of the page before, or "" to start. */ after?: string } = {}): Promise<{ citation: string; key: string; space: string; kind: string; title: string }[]> {
    const { v, spaces, at } = await this.#state(actor, opts), out = [], limit = count(opts.limit, 200, 1_000_000);
    // Each space is in key order, but several together are not until they are sorted.
    const mixed = opts.after !== undefined && spaces.length > 1;
    for (const { entry: e, period: { rev } } of v.each(actor, spaces, at, opts.prefix, opts.after)) {
      if (out.length >= limit && !mixed) break;
      if (opts.kind && e.kind !== opts.kind || opts.tag && !rev.tags.includes(opts.tag)) continue;
      out.push({ citation: cite(e.space, e.key, rev.rev), key: e.key, space: e.space, kind: e.kind, title: rev.title });
    }
    return mixed ? out.sort((a, b) => (a.key < b.key ? -1 : 1)).slice(0, limit) : out;
  }

  /**
   * Keyword, typo and (if an embedder is set) meaning search, over versions in force only. `also` holds other ways the
   * entry might be worded. Whoever asks is usually a language model, and its rewordings find what one phrasing misses.
   */
  async search(actor: Actor, query: string, opts: { spaces?: string[]; kind?: string; at?: string; limit?: number; /** Up to eight other wordings: a likely title, technical terms, the cause or the fix. */ also?: string[]; /** What the caller is doing. Entries whose trigger fits it are found even without a query. */ situation?: Situation } = {}): Promise<SearchHit[]> {
    const read = Doing.safeParse(opts.situation);
    if (!read.success) throw new AkbError("INVALID", `situation: ${z.prettifyError(read.error)}`);
    const wordings = Wordings.safeParse(opts.also);
    if (!wordings.success) throw new AkbError("INVALID", `also: ${z.prettifyError(wordings.error)}`);
    const situation = read.data as Situation | undefined, also = wordings.data, vectors = await this.#meanings([query || situation?.task || "", ...also ?? []]);
    const v = await this.#view(), now = this.#now();
    return v.search(actor, this.#lookIn(actor, v.schema, opts.spaces), query, { now, at: opts.at ? toTime(opts.at) : now, kind: opts.kind, limit: opts.limit, also, vectors, situation });
  }
  /** Vectors for a question and its other wordings. A model that fails costs the meaning, never the answer. */
  async #meanings(texts: string[]): Promise<Float32Array[] | undefined> {
    const em = this.#opts.embedder, said = texts.filter((t) => /[\p{L}\p{N}]/u.test(t));
    if (!em || !said.length) return undefined;
    try { return (await em.embed(said, "question")).map((v) => Float32Array.from(v)); }
    catch (e) {
      if (!this.#deaf) process.emitWarning(`the embedder failed, so searches go by words alone: ${(e as Error)?.message ?? e}`, "AkbWarning");
      this.#deaf = true;
      return undefined;
    }
  }

  /** A prompt-ready block: pinned entries first, then search hits, inside a token budget. */
  async context(actor: Actor, opts: { query?: string; also?: string[]; budget?: number; spaces?: string[]; at?: string; situation?: Situation } = {}): Promise<{ text: string; citations: string[]; head: number; expires_at: string | null; left_out: string[] }> {
    const hits = opts.query || opts.situation || opts.also?.length ? await this.search(actor, opts.query ?? "", { also: opts.also, spaces: opts.spaces, at: opts.at, limit: 12, situation: opts.situation }) : [];
    const v = await this.#view(), now = this.#now(), at = opts.at ? toTime(opts.at) : now, spaces = this.#lookIn(actor, v.schema, opts.spaces);
    const pinned = [...v.pinned].map((id) => v.byId.get(id)!).filter((e) => spaces.includes(e.space) && v.inForce(e, at)?.rev.pinned)
      .sort((a, b) => spaces.indexOf(a.space) - spaces.indexOf(b.space) || (a.key < b.key ? -1 : 1)).map((e) => e.key);
    let left = opts.budget ?? 2000;
    const parts: string[] = [], citations = new Set<string>(), leftOut: string[] = [];
    for (const key of new Set([...pinned, ...hits.map((h) => h.key)])) {
      const found = v.resolve(spaces, key, at);
      if (!found || !v.schema.canRead(actor.audience, found.period.rev.audience)) continue;
      const e = v.present(actor, found, key, { at, now });
      const text = `[${e.citation}] ${e.title} (${e.kind}, ${e.trust === "human" ? "human-checked" : "agent-written"}${e.stale ? ", overdue for review" : ""})\n${JSON.stringify(v.content(e.kind, e.data))}`;
      const cost = Math.ceil(text.length / 4);
      if (cost > left) { leftOut.push(e.citation); continue; }
      left -= cost; parts.push(text); e.citations.forEach((x) => citations.add(x));
    }
    return { text: parts.join("\n\n"), citations: [...citations], head: v.head, expires_at: v.nextEdge(actor, spaces, now), left_out: leftOut };
  }

  /** Before a reply is sent: is everything it cites still in force? Records the answer either way. */
  async check(actor: Actor, opts: { citations: string[]; reference: string; at?: string }): Promise<{ ok: boolean; replaced: { cited: string; now: string | null }[] }> {
    const cites = [...new Set(opts.citations)].map((cited) => {
      const m = /^(?:([a-z]+:[A-Za-z0-9._-]+)\/)?([a-z0-9._-]+)@(\d+)$/.exec(cited);
      if (!m || Number(m[3]) > LATEST) throw new AkbError("INVALID", `"${cited}" is not a citation; use key@rev`);
      return { cited, space: m[1] ?? "main", key: m[2]!, rev: Number(m[3]) };
    });
    const v = await this.#view(), at = opts.at ? toTime(opts.at) : this.#now(), replaced: { cited: string; now: string | null }[] = [], ids: string[] = [], older: typeof cites = [];
    for (const x of cites) {
      this.#allowed(actor, v.schema, x.space);
      const f = v.resolve([x.space], x.key, at), now = f && v.schema.canRead(actor.audience, f.period.rev.audience) ? cite(f.entry.space, f.entry.key, f.period.rev.rev) : null;
      if (now === x.cited) ids.push(f!.period.rev.id); else { replaced.push({ cited: x.cited, now }); older.push(x); }
    }
    // A shipped copy has nowhere to record it.
    if (!this.#driver.readonly) await this.#write(async (c) => {
      for (const x of older) { const [r] = await c.db.all("SELECT r.id FROM akb_revision r JOIN akb_entry e ON e.id=r.entry_id WHERE e.space=? AND e.key=? AND r.rev=?", [x.space, x.key, x.rev]); if (r) ids.push(r.id); }
      await c.db.all("INSERT INTO akb_use (id,at,actor_id,reference,business_at,head,revisions,ok) VALUES (?,?,?,?,?,?,?,?)", [uuidv7(Date.parse(c.now)), c.now, actor.id, tidy(opts.reference), at, v.head, JSON.stringify(ids), replaced.length ? 0 : 1]);
      for (const id of ids) await c.db.all("INSERT INTO akb_cited (revision_id,at) VALUES (?,?) ON CONFLICT (revision_id) DO UPDATE SET at=excluded.at", [id, c.now]);
    });
    return { ok: replaced.length === 0, replaced };
  }

  async history(actor: Actor, key: string, opts: { space?: string } = {}) {
    return this.#read(async (c) => {
      const space = opts.space ?? "main";
      this.#allowed(actor, c.schema, space);
      const e = KEY.test(key) ? await this.#entry(c, space, key) : undefined;
      if (!e) return [];
      // Who changed it and why is for staff. Public readers get the versions themselves.
      const staff = c.schema.audiences().includes("internal") ? c.schema.canRead(actor.audience, "internal") : c.schema.readable(actor.audience).size === c.schema.audiences().length;
      const live = new Set((await this.#lives(c, e.id)).filter((p) => p.pt > c.now).map((p) => p.rev));
      const kind = c.schema.kind(e.kind), v = new View(c.schema);
      const rows = await c.db.all(`SELECT r.*, cs.reason, cs.run FROM akb_revision r JOIN akb_changeset cs ON cs.id=r.changeset_id WHERE r.entry_id=? ORDER BY r.rev DESC`, [e.id]);
      const out = [];
      for (const r of rows.filter((x) => c.schema.canRead(actor.audience, x.audience))) {
        const reviews = await c.db.all("SELECT reviewer_id FROM akb_review WHERE changeset_id=? AND decision='approve'", [r.changeset_id]);
        out.push({ citation: cite(space, key, r.rev), rev: r.rev as number, at: r.recorded_at as string, /** In force or scheduled. */ live: live.has(r.rev), kind: e.kind as string, author: staff ? r.author_id as string : null, approved_by: staff ? reviews.map((x) => x.reviewer_id as string) : [], reason: staff ? r.reason as string : null, run: staff ? r.run as string | null : null, changeset: r.changeset_id as string, title: r.title as string, data: v.visible(kind, JSON.parse(r.data), r.audience, actor.audience), erased: r.erased_at !== null });
      }
      return out;
    });
  }

  // ---------------------------------------------------------------- changing
  /** Propose a set of changes. Policy decides whether it publishes now or waits for people. All or nothing. */
  submit(actor: Actor, sub: Submission<K>): Promise<SubmitResult> { return this._submit(actor, sub, {}); }

  /** @internal Shared with package import. */
  async _submit(actor: Actor, sub: Submission<any>, options: InternalOptions): Promise<SubmitResult> {
    this.assertActor(actor);
    const read = Submitted.safeParse(tidy({ ...sub, evidence: sub.evidence ?? [] }));
    if (!read.success) throw new AkbError("INVALID", z.prettifyError(read.error));
    sub = read.data as Submission<any>;
    if (JSON.stringify(sub.ops).length > 64_000_000) throw new AkbError("INVALID", "this change set is over 64,000,000 characters; send it in parts");
    const evidence = sub.evidence!;
    for (const e of evidence) if (this.#opts.checkEvidence && !(await this.#opts.checkEvidence(e, actor))) throw new AkbError("EVIDENCE_REQUIRED", `evidence ${e.type}:${e.ref} could not be confirmed`);
    return this.#write(async (c) => {
      const body = { ops: sub.ops, reason: sub.reason, evidence };
      if (sub.idempotency_key) {
        const [old] = await c.db.all("SELECT * FROM akb_changeset WHERE author_id=? AND idempotency_key=?", [actor.id, sub.idempotency_key]);
        if (old) {
          if (canonical({ ops: JSON.parse(old.ops), reason: old.reason, evidence: JSON.parse(old.evidence) }) !== canonical(body)) throw new AkbError("IDEMPOTENCY_CONFLICT", "that idempotency_key was used for a different change", { id: old.id });
          return { id: old.id, status: old.status, seq: old.published_seq, reviews_needed: old.reviews_needed, review_by: JSON.parse(old.review_by), citations: [] };
        }
      }
      const need = await this.#decide(c, actor, sub.ops, evidence, options), alike = await this.#alike(c, actor, sub.ops, options);
      const undeclared = alike.flatMap((a) => a.undeclared);
      if (actor.kind === "agent" && undeclared.length) {
        const names = undeclared.map((u) => `${u.wrote} reads like ${u.existing}`).join("; ");
        throw new AkbError("COMPETING", c.schema.competing === "refuse" ? `${names}; update or supersede the existing entry` : `${names}; update or supersede the existing entry, or list its key in distinct_from if it is about something else`, { existing: undeclared });
      }
      if (actor.kind === "agent" && c.schema.competing === "review" && alike.some((a) => a.hits.length)) { need.by = need.reviews ? need.by : ["owner", "editor"]; need.reviews = Math.max(1, need.reviews); }
      return { ...await this.#file(c, actor, { ...sub, evidence }, need, options), ...(undeclared.length ? { may_compete: undeclared } : {}) };
    });
  }
  /** Records a change set, then publishes it or leaves it for reviewers. */
  async #file(c: Ctx, actor: Actor, sub: { ops: unknown[]; reason: string; evidence: Evidence[]; run?: string; idempotency_key?: string }, need: Need, options: InternalOptions): Promise<SubmitResult> {
    const id = uuidv7(Date.parse(c.now));
    options = { ...options, author: { audience: actor.audience, ...(actor.spaces ? { spaces: actor.spaces } : {}) }, salt: salt() };
    await c.db.all("INSERT INTO akb_changeset (id,status,ops,reason,evidence,author_id,author_kind,run,idempotency_key,reviews_needed,review_by,options,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [id, "pending", JSON.stringify(sub.ops), sub.reason, JSON.stringify(sub.evidence), actor.id, actor.kind, sub.run ?? null, sub.idempotency_key ?? null, need.reviews, JSON.stringify(need.by), JSON.stringify(options), c.now]);
    const cs = (await c.db.all("SELECT * FROM akb_changeset WHERE id=?", [id]))[0]!;
    if (need.reviews === 0) {
      const done = await this.#publish(c, cs, actor);
      return { id, status: "published", seq: done.seq, reviews_needed: 0, review_by: [], citations: done.citations };
    }
    // Rehearse it now, so a broken proposal fails for its author and not for the reviewer.
    await c.db.all("SAVEPOINT rehearse");
    await this.#publish(c, cs, actor);
    await c.db.all("ROLLBACK TO SAVEPOINT rehearse");
    await c.db.all("RELEASE SAVEPOINT rehearse");
    await this.#event(c, actor, "changeset.submitted", id, { ops: sub.ops.length, reviews_needed: need.reviews, content: contentHash(options.salt!, sub) });
    return { id, status: "pending", seq: null, reviews_needed: need.reviews, review_by: need.by, citations: [] };
  }

  /** New entries that read like an existing one, or like each other. Exact duplicates are refused later for everyone. */
  async #alike(c: Ctx, actor: Actor, ops: Op<any>[], options: InternalOptions): Promise<Alike[]> {
    type Named = { key: string; space: string; kind: string; title: string; data: Json; distinct_from?: string[]; self?: string; was?: string };
    const fresh: Named[] = [];
    if (options.imported && actor.kind !== "agent") return [];
    for (const o of ops) {
      const space = o.space ?? "main";
      if (o.op === "create" || o.op === "supersede") {
        // A versioned copy also reads like the original, and the name is the clearer thing to fix.
        this.#named(c.schema, c.schema.kind(o.kind), "key", o.key, true);
        fresh.push({ key: o.key, space, kind: o.kind, title: o.title, data: o.data as Json, distinct_from: o.distinct_from });
      } else if (o.op === "update") {
        // Renaming an entry can make it compete just as adding one can.
        const e = await this.#entry(c, space, o.key), was = e && this.#reach(c, await this.#lives(c, e.id), o, null).content;
        if (!e || !was) continue;
        const kind = c.schema.kind(e.kind), old = JSON.parse(was.data) as Json, data = patch(old, o.set.data), title = o.set.title ?? was.title as string, before = claimOf(kind, o.key, was.title, old);
        if (claimOf(kind, o.key, title, data) !== before) fresh.push({ key: o.key, space, kind: e.kind, title, data, distinct_from: o.distinct_from, self: e.id, was: before });
      }
    }
    if (!fresh.length) return [];
    const snap = await this.#sync(c.db, true), out: Alike[] = [], spaces = new Map<string, number>(), kinds = [...c.schema.kinds.keys()];
    // An entry this same change set ends is not a competitor.
    const settled = new Set(ops.flatMap((o) => o.op === "supersede" ? o.replaces.map((r) => `${r.space ?? "main"}/${r.key}`) : o.op === "retire" && !o.from ? [`${o.space ?? "main"}/${o.key}`] : []));
    const batch = actor.kind === "agent" && fresh.length > 1 ? new Kernel() : undefined;
    const earlier: typeof fresh = [];
    for (const op of fresh) {
      const kind = c.schema.kind(op.kind), { space, data } = op;
      if (kind.expiresDays !== null) continue;
      const claim = claimOf(kind, op.key, op.title, data), can = c.schema.readable(actor.audience), hits: Lookalike[] = [];
      // Entries it already read like are old news, listed in the worklist.
      const known = new Set(op.was === undefined ? [] : snap.lookalikes(can, space, kind, op.was, undefined, c.now).map((x) => x.entry.id));
      for (const { entry, rev, score } of snap.lookalikes(can, space, kind, claim, data.value, c.now)) {
        if (settled.has(`${space}/${entry.key}`) || entry.id === op.self || known.has(entry.id) || entry.key === op.key) continue;
        hits.push({ wrote: op.key, existing: cite(space, entry.key, rev.rev), title: rev.title, score: Math.round(score * 100) / 100 });
      }
      if (batch) {
        if (!spaces.has(space)) spaces.set(space, spaces.size);
        const where = spaces.get(space)!, what = kinds.indexOf(op.kind);
        for (const h of batch.lookalikes(where, what, claim, ALIKE)) hits.push({ wrote: op.key, existing: earlier[h.doc]!.key, title: earlier[h.doc]!.title, score: Math.round(h.score * 100) / 100 });
        batch.add([{ audience: 0, space: where, kind: what, head: "", body: "", claim }]);
        earlier.push(op);
      }
      const declared = new Set((op.distinct_from ?? []).map((k) => k.replace(/@\d+$/, "").replace(/^.*\//, "")));
      // A few are enough to act on. They are counted last, so what is hidden, ended or declared different lets nothing by unseen.
      const undeclared = hits.filter((h) => c.schema.competing === "refuse" || !declared.has(h.existing.replace(/@\d+$/, "").replace(/^.*\//, ""))).slice(0, 5);
      if (hits.length) out.push({ op: op as Row, hits, undeclared });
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
    const judge = (op: OpName, space: string, key: string, kind: string, audience: string, widens: boolean) => {
      this.#allowed(actor, c.schema, space);
      const type = c.schema.spaceType(space), has = (list: string[] | undefined, v: string) => !list || list.includes(v);
      const rule = c.schema.policy.find(({ when: w }) => has(w.actor, actor.kind) && (!w.role || w.role.some((r) => actor.roles?.includes(r))) && has(w.op, op) && has(w.kind, kind) && has(w.audience, audience) && has(w.space, type)
        && (!w.key || w.key.some((g) => g === key || (g.endsWith(".*") && key.startsWith(g.slice(0, -1))))))?.then ?? { review: 1 };
      if ("deny" in rule) throw new AkbError("DENIED", `policy does not allow ${op} on ${key}`);
      const shared = !c.schema.spaces[type]!.erasable && type !== "agent";
      if (actor.kind === "agent" && shared && !evidence.length) throw new AkbError("EVIDENCE_REQUIRED", `${op} ${key}: cite at least one source`);
      if (rule.evidence && actor.kind === "agent" && !evidence.some((e) => rule.evidence!.includes(e.type))) throw new AkbError("EVIDENCE_REQUIRED", `${op} ${key}: needs evidence of type ${rule.evidence.join(" or ")}`, { accepted: rule.evidence });
      let n = "review" in rule ? rule.review : 0;
      if (widens && actor.kind !== "human") n = Math.max(n, 1);
      if (n > 0 && "review" in rule) narrow(rule.by);
      reviews = Math.max(reviews, n);
      floor(!shared ? "memory" : c.schema.kind(kind).governed ? "policy" : "knowledge");
    };
    return { judge, floor, need: (): Need => ({ reviews, by: by === undefined ? [] : by.length ? by : ["owner"] }) };
  }
  /** Is this fact part of the wording of a policy or decision? Changing it then changes what people approved. */
  async #governs(c: Ctx, e: Row, space: string = e.space): Promise<boolean> {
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
  #lives(c: Ctx, entryId: string): Promise<Row[]> {
    return c.db.all("SELECT p.id AS pid, p.layer AS pl, p.valid_from AS pf, p.valid_to AS pt, r.* FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id WHERE p.entry_id=? AND p.retired_seq IS NULL ORDER BY p.valid_from", [entryId]);
  }
  #reach(c: Ctx, live: Row[], op: Row, expiresDays: number | null): Reach {
    const within = (list: Row[], pieces: [string, string][]) => list.filter((p) => pieces.some(([a, b]) => p.pf < b && a < p.pt));
    if (op.op === "verify") return { pieces: [], cut: live.filter((p) => p.rev === op.base && p.pt > c.now), under: [] };
    if (op.op !== "update") { const pieces: [string, string][] = [[op.from ? toTime(op.from) : c.now, op.to ?? MAX_TIME]]; return { pieces, cut: within(live, pieces), under: [] }; }
    const layer = op.override ? 1 : 0, mine = live.filter((p) => p.pl === layer), standing = live.filter((p) => p.pl === 0);
    const from = op.valid?.from ? toTime(op.valid.from) : undefined, to = op.valid?.to ? toTime(op.valid.to) : undefined, at = from ?? c.now;
    const covers = (list: Row[]) => list.find((p) => p.pf <= at && at < p.pt), next = (list: Row[]) => list.find((p) => p.pf > at);
    const own = covers(mine) ?? (from ? undefined : next(mine)) ?? (op.correct && !from ? mine.filter((p) => p.pt <= at).at(-1) : undefined);
    // Without dates, an edit applies from now on, wherever the version it edits applies. What is scheduled separately stays.
    // `correct` fixes a mistake for the whole time that version covered.
    const start = (p: Row) => op.correct || p.pf > c.now ? p.pf as string : c.now;
    const pieces: [string, string][] = from || to || !own ? [[from ?? (own ? start(own) : c.now), to ?? (expiresDays ? addDays(at, expiresDays) : MAX_TIME)]]
      : mine.filter((p) => p.id === own.id && (op.correct || p.pt > c.now)).map((p) => [start(p), p.pt]);
    const ended = live.filter((p) => p.pt <= at).sort((a, b) => (a.pt < b.pt ? 1 : -1))[0];
    return { content: own ?? covers(standing) ?? next(standing) ?? ended ?? live[0], pieces, cut: within(mine, pieces), under: layer ? within(standing, pieces) : [] };
  }
  /** When a new entry applies. */
  #span(c: Ctx, op: { op: string; kind: string; valid?: Period }): [string, string] {
    const kind = c.schema.kind(op.kind), from = op.valid?.from ? toTime(op.valid.from) : op.op === "supersede" || kind.expiresDays ? c.now : MIN_TIME;
    return [from, op.valid?.to ? toTime(op.valid.to) : kind.expiresDays ? addDays(from, kind.expiresDays) : MAX_TIME];
  }

  async #decide(c: Ctx, actor: Actor, ops: Op<any>[], evidence: Evidence[], options: InternalOptions): Promise<Need> {
    const { judge, floor, need } = this.#bar(c, actor, evidence);
    // What this same change set already did to an entry, for the changes after it.
    const made = new Map<string, { kind: string; audiences: string[] }>();
    // An entry in a nearer space hides the one in `main` from everyone who looks there first. That is a change to what they read.
    const hides = async (space: string, key: string, op: OpName, [from, to]: [string, string]) => {
      const e = space === "main" ? undefined : await this.#entry(c, "main", key);
      if (!e) return;
      const under = (await this.#lives(c, e.id)).filter((p) => p.pt > c.now && p.pf < to && from < p.pt), seen = this.#may(actor, c.schema, "main");
      for (const a of new Set(under.map((p) => p.audience as string))) judge(seen ? "update" : op, seen ? "main" : space, key, e.kind, a, false);
      if (under.length && await this.#governs(c, e, space)) floor("policy");
    };
    const look = async (space: string, key: string, op: Row): Promise<{ kind: string; audiences: string[] }> => {
      this.#allowed(actor, c.schema, space);
      const id = `${space}/${key}`, m = made.get(id), e = await this.#entry(c, space, key);
      if (!e) { if (m) return m; throw new AkbError("NOT_FOUND", `no entry ${key} in ${space}`); }
      const live = await this.#lives(c, e.id), { content, cut, under, pieces } = this.#reach(c, live, op, c.schema.kind(e.kind).expiresDays), rows = [...(content ? [content] : []), ...cut, ...under];
      if (!rows.length) rows.push((await c.db.all("SELECT * FROM akb_revision WHERE entry_id=? ORDER BY rev DESC LIMIT 1", [e.id]))[0]!);
      if (rows.some((r) => !c.schema.canRead(actor.audience, r.audience))) throw new AkbError("NOT_FOUND", `no entry ${key} in ${space}`);
      if (e.managed_by && e.managed_by !== options.package && e.managed_by !== options.from) throw new AkbError("MANAGED", `${key} is owned by package ${e.managed_by}; change it there and import again`);
      if (op.op !== "verify" && await this.#governs(c, e)) floor("policy");
      if (op.op === "update") for (const x of pieces) if (!holds(live, x)) await hides(space, key, "update", x);
      return { kind: e.kind, audiences: [...new Set([...m?.audiences ?? [], ...rows.map((r) => r.audience as string)])] };
    };
    for (const op of ops) {
      const space = op.space ?? "main";
      c.schema.spaceType(space);
      const writes = (audience: string) => { if (!c.schema.canRead(actor.audience, audience)) throw new AkbError("DENIED", `${actor.id} cannot write for audience ${audience}`); };
      if (op.op === "create" || op.op === "supersede") {
        const audience = op.audience ?? "internal", old: string[] = [];
        writes(audience);
        // A replacement must clear the bar of everything it replaces.
        if (op.op === "supersede") for (const r of op.replaces) {
          const [from, to] = this.#span(c, op), was = await look(r.space ?? "main", r.key, { op: "supersede", from, to });
          for (const a of was.audiences) judge("supersede", r.space ?? "main", r.key, was.kind, a, false);
          old.push(...was.audiences);
        }
        await hides(space, op.key, op.op, this.#span(c, op));
        judge(op.op, space, op.key, op.kind, audience, old.some((a) => !c.schema.canRead(audience, a)));
        made.set(`${space}/${op.key}`, { kind: op.kind, audiences: [audience] });
      } else {
        const was = await look(space, op.key, op), audience = (op.op === "update" && op.set.audience) || was.audiences[0]!;
        writes(audience);
        for (const a of was.audiences) judge(op.op, space, op.key, was.kind, a, false);
        // The new text goes to `audience`. Anyone in it who could not read some of what it builds on is a wider reader.
        if (op.op === "update") {
          judge(op.op, space, op.key, was.kind, audience, op.set.audience !== undefined && was.audiences.some((a) => !c.schema.canRead(audience, a)));
          made.set(`${space}/${op.key}`, { kind: was.kind, audiences: [audience, ...was.audiences.filter((a) => a !== audience)] });
        }
      }
    }
    return need();
  }
  /** May this caller see everything a change set says? */
  async #sees(c: Ctx, actor: Actor, cs: Row): Promise<boolean> {
    const view = new View(c.schema), can = (a: string) => c.schema.canRead(actor.audience, a), made = new Map<string, Row>();
    for (const o of JSON.parse(cs.ops) as Row[]) {
      // The rules themselves are for those who decide on them.
      if (o.op === "schema") { if (cs.author_id === actor.id || actor.roles?.some((r) => r === "owner" || (JSON.parse(cs.review_by) as string[]).includes(r))) continue; return false; }
      if (!this.#may(actor, c.schema, o.space ?? "main")) return false;
      let kind = o.kind as string | undefined, audience = (o.audience ?? "internal") as string;
      for (const r of [...(o.kind ? [] : [o]), ...(o.replaces ?? [])]) {
        const e = await this.#entry(c, r.space ?? "main", r.key);
        // Perhaps an entry made earlier in this same change set.
        if (!e) { const m = r === o ? made.get(`${o.space ?? "main"}/${o.key}`) : undefined; if (m) { kind = m.kind; audience = o.set?.audience ?? m.audience ?? "internal"; } continue; }
        let held = (await this.#lives(c, e.id)).filter((p) => p.pt > c.now);
        if (!held.length) held = await c.db.all("SELECT audience FROM akb_revision WHERE entry_id=? ORDER BY rev DESC LIMIT 1", [e.id]);
        if (held.some((p) => !can(p.audience))) return false;
        if (r === o) { kind = e.kind; audience = o.set?.audience ?? held[0]!.audience; }
      }
      if (o.kind) made.set(`${o.space ?? "main"}/${o.key}`, o);
      if (!can(audience)) return false;
      if (kind) for (const f of Object.keys(o.data ?? o.set?.data ?? {})) if (!can(view.fieldAudience(c.schema.kind(kind), f, audience))) return false;
    }
    return true;
  }

  /** Approve or reject. People only, never the author. Publishes when enough have approved. */
  async review(actor: Actor, id: string, decision: "approve" | "reject", comment = ""): Promise<{ status: string; approvals: number; needed: number; seq: number | null; why?: string }> {
    this.assertActor(actor);
    if (actor.kind !== "human") throw new AkbError("DENIED", "only a person can review");
    comment = tidy(comment);
    const result = await this.#write(async (c) => {
      const [cs] = await c.db.all("SELECT * FROM akb_changeset WHERE id=?", [id]);
      if (!cs || !(await this.#sees(c, actor, cs))) throw new AkbError("NOT_FOUND", `no change set ${id}`);
      if (cs.status !== "pending") throw new AkbError("NOT_PENDING", `this change set is already ${cs.status}`);
      if (cs.author_id === actor.id) throw new AkbError("DENIED", "you cannot review your own change");
      // If the approval setting became stricter after this was filed, the stricter one counts.
      const { floor, need } = this.#bar(c, actor, []);
      for (const o of JSON.parse(cs.ops) as Row[]) {
        const kind = o.op === "schema" ? undefined : o.kind ?? (await this.#entry(c, o.space ?? "main", o.key))?.kind, type = o.op === "schema" ? undefined : c.schema.spaces[c.schema.spaceType(o.space ?? "main")]!;
        floor(o.op === "schema" || (kind && c.schema.kind(kind).governed) ? "policy" : type!.erasable || c.schema.spaceType(o.space ?? "main") === "agent" ? "memory" : "knowledge");
      }
      const stricter = need();
      if (stricter.reviews > cs.reviews_needed) { cs.reviews_needed = stricter.reviews; cs.review_by = JSON.stringify(stricter.by); await c.db.all("UPDATE akb_changeset SET reviews_needed=?, review_by=? WHERE id=?", [cs.reviews_needed, cs.review_by, id]); }
      const by = JSON.parse(cs.review_by) as string[];
      if (by.length && !by.some((r) => actor.roles?.includes(r))) throw new AkbError("DENIED", `needs a reviewer with role ${by.join(" or ")}`);
      if ((await c.db.all("SELECT 1 FROM akb_review WHERE changeset_id=? AND reviewer_id=?", [id, actor.id])).length) throw new AkbError("EXISTS", "you already reviewed this");
      await c.db.all("INSERT INTO akb_review (changeset_id,reviewer_id,decision,comment,at) VALUES (?,?,?,?,?)", [id, actor.id, decision, comment, c.now]);
      await this.#event(c, actor, `changeset.${decision}`, id, {});
      if (decision === "reject") { await c.db.all("UPDATE akb_changeset SET status='rejected' WHERE id=?", [id]); return { status: "rejected", approvals: 0, needed: cs.reviews_needed, seq: null }; }
      const approvals = (await c.db.all("SELECT COUNT(*) AS n FROM akb_review WHERE changeset_id=? AND decision='approve'", [id]))[0]!.n as number;
      if (Number(approvals) < cs.reviews_needed) return { status: "pending", approvals: Number(approvals), needed: cs.reviews_needed, seq: null };
      await c.db.all("SAVEPOINT publish_it");
      try {
        const { seq } = await this.#publish(c, cs, actor);
        return { status: "published", approvals: Number(approvals), needed: cs.reviews_needed, seq };
      } catch (e) {
        // The knowledge base moved on since this was written. Keep the record, publish nothing, and say why.
        if (!(e instanceof AkbError)) throw e;
        await c.db.all("ROLLBACK TO SAVEPOINT publish_it");
        await c.db.all("UPDATE akb_changeset SET status='stale', stale_why=? WHERE id=?", [`${e.code}: ${e.message}`, id]);
        await this.#event(c, actor, "changeset.stale", id, { code: e.code });
        return { status: "stale", approvals: Number(approvals), needed: cs.reviews_needed, seq: null, why: e.message };
      }
    });
    // An approved schema is in force from here on, in `kb.schema` too.
    if (result.status === "published") await this.#read(async () => {});
    return result;
  }

  /** Change sets waiting for people. Only those whose every part the caller may see; agents see only their own. */
  async pending(actor: Actor) {
    return this.#read(async (c) => {
      const out = [];
      for (const r of await c.db.all("SELECT * FROM akb_changeset WHERE status='pending' ORDER BY id")) {
        const ops = JSON.parse(r.ops) as Op<K>[];
        if ((actor.kind === "agent" && r.author_id !== actor.id) || !(await this.#sees(c, actor, r))) continue;
        const approved = (await c.db.all("SELECT reviewer_id FROM akb_review WHERE changeset_id=? AND decision='approve' ORDER BY at", [r.id])).map((x) => x.reviewer_id as string);
        out.push({ id: r.id as string, author: r.author_id as string, reason: r.reason as string, ops, evidence: JSON.parse(r.evidence) as Evidence[], reviews_needed: r.reviews_needed as number, review_by: JSON.parse(r.review_by) as string[], approved_by: approved, created_at: r.created_at as string });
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
  async #publish(c: Ctx, cs: Row, actor: Actor): Promise<{ seq: number; citations: string[] }> {
    const seq = await this.#nextSeq(c), ops = JSON.parse(cs.ops) as Op<any>[], options = JSON.parse(cs.options) as InternalOptions;
    if ((ops[0] as Row).op === "schema") return this.#adopt(c, cs, actor, ops[0] as Row);
    const touched = new Set<string>(), citations: string[] = [], hashes: string[] = [], verified: string[] = [];
    // Refusals may reach the reviewer and the author, so they name only what both may read.
    const readers: Pick<Actor, "audience" | "spaces">[] = [actor, ...(options.author && c.schema.audiences().includes(options.author.audience) ? [options.author] : [])];
    const see: See = (space, audience) => readers.every((r) => this.#may(r, c.schema, space) && c.schema.canRead(r.audience, audience));
    const newest = async (id: string) => (await c.db.all("SELECT * FROM akb_revision WHERE entry_id=? ORDER BY rev DESC LIMIT 1", [id]))[0]!;
    const seesEntry = async (e: Row) => { const held = (await this.#lives(c, e.id)).filter((p) => p.pt > c.now); return (held.length ? held : [await newest(e.id)]).every((p) => see(e.space, p.audience)); };
    // An imported pack is not human-checked just because a person ran the import.
    const trust = options.imported ? "machine" : cs.author_kind === "human" || cs.reviews_needed > 0 ? "human" : "machine";
    /** How each entry stood before this change set: its newest revision, and those in force or scheduled. Null for entries it made. */
    const start = new Map<string, { max: number; live: Set<number> } | null>();
    const base = async (space: string, op: Row, rev: number): Promise<{ e: Row; reach: Reach }> => {
      const e = await this.#entry(c, space, op.key);
      if (!e) throw new AkbError("NOT_FOUND", `no entry ${op.key} in ${space}`);
      const next = await this.#next(c, e.id);
      const live = await this.#lives(c, e.id), reach = this.#reach(c, live, op, c.schema.kind(e.kind).expiresDays);
      // Until its successor takes over, an entry can still be changed for the time it has left.
      const its = live.some((p) => p.pt > c.now) && (op.op === "verify" || op.op === "retire" || (op.op === "update" && reach.pieces.every((x) => holds(live, x))));
      if (next && !its) { if (!(await seesEntry(next))) throw new AkbError("NOT_FOUND", `no entry ${op.key} in ${space}`); throw new AkbError("SUPERSEDED", `${op.key} was replaced by ${next.key}; change that instead`, { key: next.key }); }
      if (!start.has(e.id)) start.set(e.id, { max: (await newest(e.id)).rev, live: new Set(live.filter((p) => p.pt > c.now).map((p) => p.rev as number)) });
      const s = start.get(e.id);
      if (s) {
        // The caller must have read what it changes. Naming the newest revision always does; so does naming the only one touched.
        const top = s.live.size ? Math.max(...s.live) : s.max, meets = [...new Set([...(reach.content ? [reach.content] : []), ...reach.cut].map((p) => p.rev as number))].filter((r) => r <= s.max);
        const read = op.op === "verify" ? reach.cut.length > 0 : rev === top || (meets.every((r) => r === rev) && (meets.length > 0 || s.live.has(rev)));
        const current = op.op !== "verify" && meets.length === 1 ? meets[0]! : top;
        if (!read) throw new AkbError("STALE_BASE", `${op.key} is at revision ${current}, not ${rev}; read it again and redo the change`, { current });
      }
      touched.add(e.id);
      return { e, reach };
    };
    const write = async (e: Row, f: { title: string; audience: string; tags: string[]; pinned: boolean; data: Json; layer: number; pieces: [string, string][]; first?: boolean }) => {
      const kind = c.schema.kind(e.kind), type = c.schema.spaceType(e.space);
      if (!kind.spaces.includes(type)) throw new AkbError("INVALID", `${e.kind} cannot live in a ${type} space`, { allowed: kind.spaces });
      if (!f.title?.trim()) throw new AkbError("INVALID", `${e.key}: title is required`);
      c.schema.readable(f.audience);
      if (!f.pieces.every(([a, b]) => a < b)) throw new AkbError("INVALID_TIME", `${e.key}: the period ends before it starts`);
      const data = c.schema.check(e.kind, f.data);
      this.#named(c.schema, kind, "title", f.title);
      for (const t of f.tags) this.#named(c.schema, kind, "tag", t);
      for (const [x, d] of Object.entries(kind.fields)) if (d["x-akb-name"] && typeof data[x] === "string") this.#named(c.schema, kind, x, data[x]);
      if (kind.inline && refsIn(data).length) throw new AkbError("INVALID", `${e.key}: a ${e.kind} cannot embed another entry`);
      const rev = f.first ? 1 : ((await c.db.all("SELECT COALESCE(MAX(rev),0) AS n FROM akb_revision WHERE entry_id=?", [e.id]))[0]!.n as number) + 1;
      const id = uuidv7(Date.parse(c.now)), s = salt();
      const identity = identityOf(kind, e.key, data), from = f.pieces[0]![0], to = f.pieces.at(-1)![1];
      const row = { entry: e.id, rev, title: f.title, audience: f.audience, tags: [...new Set(f.tags)].sort(), pinned: f.pinned, layer: f.layer, from, to, data };
      const hash = sha256(s + revisionText(row));
      await c.db.all(`INSERT INTO akb_revision (id,entry_id,rev,title,audience,tags,pinned,layer,valid_from,valid_to,data,schema_digest,changeset_id,author_id,trust,recorded_at,salt,hash) VALUES (${marks(18)})`,
        [id, e.id, rev, f.title, f.audience, JSON.stringify(row.tags), f.pinned ? 1 : 0, f.layer, from, to, JSON.stringify(data), c.schema.digest, cs.id, cs.author_id, trust, c.now, s, hash]);
      if (identity !== null) await c.db.all("INSERT INTO akb_identity (revision_id,identity) VALUES (?,?)", [id, identity]);
      await refer(c.db, view, kind, id, data, f.audience);
      for (const [a, b] of f.pieces) {
        if (!f.first) await this.#cut(c, e.id, f.layer, a, b, seq);
        await this.#put(c, e.id, id, f.layer, a, b, seq);
      }
      hashes.push(hash);
      citations.push(cite(e.space, e.key, rev));
    };
    const view = new View(c.schema);
    const layerOf = (o: Common) => o.override ? 1 : 0;

    for (const op of ops) {
      const space = op.space ?? "main";
      if (op.op === "create" || op.op === "supersede") {
        if (!KEY.test(op.key)) throw new AkbError("INVALID", `"${op.key}" is not a key; use lower-case words joined by dots, like returns.window`);
        const taken = await this.#entry(c, space, op.key);
        if (taken) throw await seesEntry(taken) ? new AkbError("EXISTS", `${op.key} already exists; update it, or supersede it with a new key`) : hidden();
        const kind = c.schema.kind(op.kind);
        this.#named(c.schema, kind, "key", op.key, true);
        if (!c.schema.spaces[c.schema.spaceType(space)]!.erasable && space !== "main") this.#named(c.schema, undefined, "space", space.slice(space.indexOf(":") + 1), true);
        const [from, to] = this.#span(c, op);
        const id = uuidv7(Date.parse(c.now));
        await c.db.all("INSERT INTO akb_entry (id,space,key,kind,topic,created_at,managed_by) VALUES (?,?,?,?,?,?,?)", [id, space, op.key, op.kind, topicOf(op.key), c.now, options.package ?? null]);
        start.set(id, null); touched.add(id);
        await write({ id, space, key: op.key, kind: op.kind }, { title: op.title, audience: op.audience ?? "internal", tags: op.tags ?? [], pinned: op.pinned ?? false, data: op.data, layer: layerOf(op), pieces: [[from, to]], first: true });
        if (op.op === "supersede") {
          if (!op.replaces?.length) throw new AkbError("INVALID", "supersede needs replaces");
          for (const r of op.replaces) {
            const { e } = await base(r.space ?? "main", { op: "supersede", key: r.key, from, to }, r.base);
            if (e.space !== space) throw new AkbError("INVALID", "an entry can only replace one in the same space");
            for (const layer of [0, 1]) await this.#cut(c, e.id, layer, from, to, seq);
            await c.db.all("INSERT INTO akb_successor (entry_id,successor_id,published_seq) VALUES (?,?,?)", [e.id, id, seq]);
          }
        }
      } else if (op.op === "update") {
        const { e, reach } = await base(space, op, op.base), set = op.set;
        // An entry whose creation was undone keeps its name and nothing of the text that was taken back.
        const was = reach.content ?? { ...await newest(e.id), data: "{}" };
        await write(e, { title: set.title ?? was.title, audience: set.audience ?? was.audience, tags: set.tags ?? JSON.parse(was.tags), pinned: set.pinned ?? was.pinned === 1, data: patch(JSON.parse(was.data), set.data), layer: layerOf(op), pieces: reach.pieces });
      } else if (op.op === "retire") {
        const { e } = await base(space, op, op.base);
        for (const layer of [0, 1]) await this.#cut(c, e.id, layer, op.from ? toTime(op.from) : c.now, MAX_TIME, seq);
      } else {
        const { e, reach } = await base(space, op, op.base), r = reach.cut[0] ?? await newest(e.id), by = trust === "human" ? "human" : cs.author_kind;
        await c.db.all("INSERT INTO akb_verification (seq,revision_id,by_id,by_kind,at) VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING", [seq, r.id, cs.author_id, by, c.now]);
        verified.push(`${r.id} ${by}`);
        citations.push(cite(e.space, e.key, r.rev));
      }
    }
    await this.#consistent(c, touched, see);
    await c.db.all("UPDATE akb_changeset SET status='published', published_seq=? WHERE id=?", [seq, cs.id]);
    // `entries` tells every reader's copy in memory what to refresh.
    await this.#event(c, actor, "changeset.published", cs.id, { revisions: hashes, schema: c.schema.digest, rules: sha256(JSON.stringify(c.schema.source)), entries: [...touched], states: await this.#states(c, [...touched]), ...(verified.length ? { verified } : {}) });
    return { seq, citations };
  }
  /** A hash of where each entry stands, for the log: its name, its successor and what is published when. */
  async #states(c: Ctx, ids: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {}, pubs = new Map<string, Row[]>(ids.map((id) => [id, []]));
    for (const part of chunks(ids)) {
      const list = marks(part.length);
      for (const p of await c.db.all(`SELECT entry_id, revision_id, layer, valid_from, valid_to FROM akb_publication WHERE entry_id IN (${list}) AND retired_seq IS NULL`, part)) pubs.get(p.entry_id)!.push(p);
      for (const e of await c.db.all(`SELECT e.*, (SELECT salt FROM akb_revision WHERE entry_id=e.id AND rev=1) AS salt, (SELECT successor_id FROM akb_successor WHERE entry_id=e.id AND retired_seq IS NULL) AS successor FROM akb_entry e WHERE id IN (${list})`, part))
        out[e.id] = stateHash(e, e.successor, e.salt, pubs.get(e.id)!);
    }
    return out;
  }
  /** Names say what something is. Revisions are counted by the engine, and dates belong in `valid`. */
  #named(schema: Schema, kind: CompiledKind | undefined, what: string, name: string, key = false) {
    // Memory that expires describes a moment, so it may carry a date.
    const v = versionIn(name, { key, dates: schema.names.dates && !!kind && kind.expiresDays === null, allow: schema.names.allow });
    if (v) throw new AkbError("VERSIONED_NAME", `${what} "${name}" contains "${v}", and a name never carries a version or date; keep one entry under a plain name and update it, or put dates in valid`, { found: v, in: what });
  }
  async #put(c: Ctx, entryId: string, revisionId: string, layer: number, from: string, to: string, seq: number) {
    await c.db.all("INSERT INTO akb_publication (id,entry_id,revision_id,layer,valid_from,valid_to,published_seq) VALUES (?,?,?,?,?,?,?)", [uuidv7(Date.parse(c.now)), entryId, revisionId, layer, from, to, seq]);
  }
  /** Clear a period in one layer. Versions that stick out on either side keep those parts. */
  async #cut(c: Ctx, entryId: string, layer: number, from: string, to: string, seq: number) {
    for (const p of await c.db.all("SELECT * FROM akb_publication WHERE entry_id=? AND layer=? AND retired_seq IS NULL AND valid_from<? AND ?<valid_to", [entryId, layer, to, from])) {
      await c.db.all("UPDATE akb_publication SET retired_seq=? WHERE id=?", [seq, p.id]);
      if (p.valid_from < from) await this.#put(c, entryId, p.revision_id, layer, p.valid_from, from, seq);
      if (to < p.valid_to) await this.#put(c, entryId, p.revision_id, layer, to, p.valid_to, seq);
    }
  }

  /** Which of these entries share an identity or a topic with another while both are in force. One question for all of them, since the answer is nearly always none. */
  async #doubled(c: Ctx, ids: string[]): Promise<Row[]> {
    const meet = `o.id<>e.id AND o.space=e.space AND p.retired_seq IS NULL AND q.retired_seq IS NULL AND p.valid_to>? AND q.valid_to>? AND q.valid_from<p.valid_to AND p.valid_from<q.valid_to`, args = [...ids, c.now, c.now], list = marks(ids.length), found = new Map<string, Row>();
    for (const q of [
      `SELECT e.* FROM akb_publication p CROSS JOIN akb_identity i CROSS JOIN akb_identity j CROSS JOIN akb_publication q CROSS JOIN akb_entry e CROSS JOIN akb_entry o WHERE p.entry_id IN (${list}) AND i.revision_id=p.revision_id AND j.identity=i.identity AND j.revision_id<>i.revision_id AND q.revision_id=j.revision_id AND e.id=p.entry_id AND o.id=q.entry_id AND ${meet}`,
      `SELECT e.* FROM akb_entry e CROSS JOIN akb_entry o CROSS JOIN akb_publication q CROSS JOIN akb_publication p WHERE e.id IN (${list}) AND o.topic=e.topic AND q.entry_id=o.id AND p.entry_id=e.id AND ${meet}`,
    ]) for (const e of await c.db.all(q, args)) found.set(e.id, e);
    return ids.flatMap((id) => { const e = found.get(id); found.delete(id); return e ? [e] : []; });
  }
  /** The checks that make the whole trustworthy, run after every change and before it commits. */
  async #consistent(c: Ctx, touched: Set<string>, see: See) {
    const ids = [...touched], entries: Row[] = [];
    for (const part of chunks(ids)) entries.push(...await this.#doubled(c, part));
    // 1. No two entries say the same thing, or hold one topic under two spellings of its key.
    const later = (a: string) => a > c.now ? a : c.now;
    for (const e of entries) for (const p of await c.db.all("SELECT i.identity, p.valid_from, p.valid_to FROM akb_publication p LEFT JOIN akb_identity i ON i.revision_id=p.revision_id WHERE p.entry_id=? AND p.retired_seq IS NULL AND p.valid_to>?", [e.id, c.now])) {
      const clash = "o.id<>? AND o.space=? AND p.retired_seq IS NULL AND p.valid_from<? AND ?<p.valid_to", args = [e.id, e.space, p.valid_to, later(p.valid_from)];
      const [twin] = p.identity === null ? [] : await c.db.all(`SELECT o.key, r.rev, r.audience FROM akb_identity i CROSS JOIN akb_publication p CROSS JOIN akb_revision r CROSS JOIN akb_entry o WHERE i.identity=? AND p.revision_id=i.revision_id AND r.id=i.revision_id AND o.id=p.entry_id AND ${clash}`, [p.identity, ...args]);
      if (twin && !see(e.space, twin.audience)) throw hidden();
      if (twin) throw new AkbError("DUPLICATE", `${e.key} says the same thing as ${twin.key}; update or supersede that one`, { existing: cite(e.space, twin.key, twin.rev) });
      const [same] = await c.db.all(`SELECT o.key, r.rev, r.audience FROM akb_entry o CROSS JOIN akb_publication p CROSS JOIN akb_revision r WHERE o.topic=? AND p.entry_id=o.id AND r.id=p.revision_id AND ${clash}`, [e.topic, ...args]);
      if (same && !see(e.space, same.audience)) throw hidden();
      if (same) throw new AkbError("DUPLICATE", `${e.key} and ${same.key} are two spellings of one topic; update or supersede that one`, { existing: cite(e.space, same.key, same.rev) });
    }
    // 2. Every embedded fact exists for as long as it is used, and its reader may see it.
    // A fact that replaced another also answers to the old name.
    const keys = await this.#names(c, ids);
    const users = new Map<string, Row>(), used = new Set<string>(), order = new Map(ids.map((id, i) => [id, i]));
    const take = (rows: Row[]) => rows.forEach((r) => users.set(r.pid, r));
    const q = "SELECT p.id AS pid, p.entry_id, p.valid_from, p.valid_to, p.revision_id, e.space, e.key, r.audience FROM akb_publication p JOIN akb_entry e ON e.id=p.entry_id JOIN akb_revision r ON r.id=p.revision_id WHERE p.retired_seq IS NULL AND p.valid_to>?";
    const own: Row[] = [];
    for (const part of chunks(ids)) own.push(...await c.db.all(`${q} AND p.entry_id IN (${marks(part.length)}) AND EXISTS (SELECT 1 FROM akb_reference f WHERE f.revision_id=p.revision_id)`, [c.now, ...part]));
    take(own.sort((a, b) => order.get(a.entry_id)! - order.get(b.entry_id)!));
    for (const part of chunks(keys)) for (const r of await c.db.all(`SELECT DISTINCT key FROM akb_reference WHERE key IN (${marks(part.length)})`, part)) used.add(r.key);
    for (const key of keys) if (used.has(key)) take(await c.db.all(`${q} AND p.revision_id IN (SELECT revision_id FROM akb_reference WHERE key=?)`, [c.now, key]));
    for (const u of users.values()) for (const ref of await c.db.all("SELECT key, audience FROM akb_reference WHERE revision_id=?", [u.revision_id])) {
      const start = u.valid_from > c.now ? u.valid_from : c.now, spaces = u.space === "main" ? ["main"] : [u.space, "main"];
      const points = new Set<string>([start]);
      let frontier = [ref.key as string];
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
        const found = await this.#resolve(c, spaces, ref.key, t, LATEST), ok = found && c.schema.kind(found.entry.kind).inline && c.schema.canRead(ref.audience, found.rev.audience);
        if (ok) continue;
        if (!see(u.space, u.audience)) throw hidden();
        // A fact the caller may not read looks like one that does not exist.
        const f = found && see(found.entry.space, found.rev.audience) ? found : undefined;
        if (!f) throw new AkbError("BROKEN_REFERENCE", `${u.key} uses {{${ref.key}}}, which has no value ${t === c.now ? "now" : `from ${t}`}`, { used_by: u.key, missing: ref.key, at: t });
        if (!c.schema.kind(f.entry.kind).inline) throw new AkbError("BROKEN_REFERENCE", `${u.key}: {{${ref.key}}} is a ${f.entry.kind}, which cannot be embedded`);
        throw new AkbError("AUDIENCE_LEAK", `${u.key} is readable by ${ref.audience} but uses {{${ref.key}}}, which is ${f.rev.audience}`, { entry: u.key, fact: ref.key });
      }
    }
  }

  /** Fills missing embeddings. Search works without them; run this after publishes. */
  async embedPending(batch = 64): Promise<number> {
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
          await c.db.all("INSERT INTO akb_vector (revision_id,audience,model,vector) VALUES (?,?,?,?) ON CONFLICT (revision_id,audience) DO UPDATE SET model=excluded.model, vector=excluded.vector", [t.revision, t.audience, em.model, pack(vectors[i]!)]);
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
  /** Undo everything one agent run published, newest first. Skips what later work depends on, and says so. */
  async undoRun(actor: Actor, run: string, reason: string): Promise<{ undone: string[]; skipped: { id: string; why: string }[] }> {
    this.assertActor(actor);
    if (actor.kind !== "human" || !actor.roles?.some((r) => r === "owner" || r === "editor")) throw new AkbError("DENIED", "undo needs a person with role owner or editor");
    return this.#write(async (c) => {
      const undone: string[] = [], skipped: { id: string; why: string }[] = [];
      for (const cs of await c.db.all("SELECT id FROM akb_changeset WHERE run=? AND status='published' AND undone_seq IS NULL ORDER BY published_seq DESC", [run])) {
        await c.db.all("SAVEPOINT one");
        try { await this.#undo(c, actor, cs.id, tidy(reason)); undone.push(cs.id); }
        catch (e) { if (!(e instanceof AkbError)) throw e; await c.db.all("ROLLBACK TO SAVEPOINT one"); skipped.push({ id: cs.id, why: e.message }); }
        await c.db.all("RELEASE SAVEPOINT one");
      }
      return { undone, skipped };
    });
  }
  async #undo(c: Ctx, actor: Actor, id: string, reason: string): Promise<number> {
    const [cs] = await c.db.all("SELECT * FROM akb_changeset WHERE id=?", [id]);
    if (!cs || cs.status !== "published" || cs.undone_seq) throw new AkbError("NOT_FOUND", "no published change set with that id to undo");
    for (const op of JSON.parse(cs.ops) as Row[]) if (op.op === "schema") throw new AkbError("DENIED", "a schema change is not undone; apply the earlier schema instead");
    const was = cs.published_seq as number, seq = await this.#nextSeq(c), { judge, floor, need } = this.#bar(c, actor, []);
    const touched = new Set((await c.db.all("SELECT entry_id FROM akb_publication WHERE published_seq=? OR retired_seq=? UNION SELECT entry_id FROM akb_successor WHERE published_seq=? UNION SELECT r.entry_id FROM akb_verification v JOIN akb_revision r ON r.id=v.revision_id WHERE v.seq=?", [was, was, was, was])).map((r) => r.entry_id as string));
    const stateAt = (e: string, s: number) => c.db.all("SELECT p.*, r.audience FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id WHERE p.entry_id=? AND p.published_seq<=? AND (p.retired_seq IS NULL OR p.retired_seq>?) ORDER BY p.layer, p.valid_from", [e, s, s]);
    const shape = (rows: Row[]) => canonical(rows.map((p) => [p.revision_id, p.layer, p.valid_from, p.valid_to]));
    const plan: { e: Row; now: Row[]; left: Row[]; back: Row[] }[] = [];
    for (const id of touched) {
      const e = (await c.db.all("SELECT * FROM akb_entry WHERE id=?", [id]))[0]!, now = await stateAt(id, seq), left = await stateAt(id, was), back = await stateAt(id, was - 1);
      if (!this.#may(actor, c.schema, e.space) || [...now, ...left, ...back].some((p) => !c.schema.canRead(actor.audience, p.audience))) throw new AkbError("NOT_FOUND", "no published change set with that id to undo");
      plan.push({ e, now, left, back });
      // Going back is a change like any other: it needs whoever a change to this entry needs.
      for (const a of new Set([...now, ...back].map((p) => p.audience as string))) judge(back.length ? "update" : "retire", e.space, e.key, e.kind, a, false);
      if (await this.#governs(c, e)) floor("policy");
    }
    const { reviews, by } = need();
    if (reviews) throw new AkbError("DENIED", `going back on this needs ${reviews} approval(s)${by.length ? ` from ${by.join(" or ")}` : ""}; submit the earlier text as a change, so they can review it`);
    for (const { e, now, left, back } of plan) {
      if (e.key.startsWith("erased.")) throw new AkbError("UNDO_CONFLICT", "the text this change is about was erased");
      // Safe only while the entry still looks the way this change left it.
      if (shape(now) !== shape(left)) throw new AkbError("UNDO_CONFLICT", `${e.key} was changed again afterwards; undo that first`, { key: e.key });
      if (shape(now) === shape(back)) continue;
      for (const p of now) await c.db.all("UPDATE akb_publication SET retired_seq=? WHERE id=?", [seq, p.id]);
      for (const p of back) await this.#put(c, e.id, p.revision_id, p.layer, p.valid_from, p.valid_to, seq);
    }
    await c.db.all("UPDATE akb_successor SET retired_seq=? WHERE published_seq=? AND retired_seq IS NULL", [seq, was]);
    await this.#consistent(c, touched, (space, audience) => this.#may(actor, c.schema, space) && c.schema.canRead(actor.audience, audience));
    await c.db.all("UPDATE akb_changeset SET undone_seq=? WHERE id=?", [seq, id]);
    return this.#event(c, actor, "changeset.undone", id, { reason, entries: [...touched], states: await this.#states(c, [...touched]) });
  }

  /** Permanently erase a person's memory: one entry, or without a key the whole space. Works only in erasable spaces, and leaves proof that it happened. */
  async forget(actor: Actor, space: string, key?: string): Promise<number> {
    this.assertActor(actor);
    if (actor.kind === "agent") throw new AkbError("DENIED", "an agent cannot erase history; ask the host to");
    // A key that came out empty is a mistake, and must not count as "everything".
    if (key !== undefined && (typeof key !== "string" || !key.trim())) throw new AkbError("INVALID", "the key to erase is empty; name one, or leave it out to erase the whole space");
    const n = await this.#write(async (c) => {
      this.#allowed(actor, c.schema, space);
      if (!c.schema.spaces[c.schema.spaceType(space)]!.erasable) throw new AkbError("DENIED", `${space} keeps its history; retire entries instead`);
      const seq = await this.#nextSeq(c);
      const entries = (await c.db.all("SELECT * FROM akb_entry WHERE space=?", [space])).filter((e) => !key || e.key === key);
      const freed = new Set<string>();
      for (const e of entries) {
        await c.db.all("UPDATE akb_publication SET retired_seq=? WHERE entry_id=? AND retired_seq IS NULL", [seq, e.id]);
        for (const r of await c.db.all("SELECT id, erased_at FROM akb_revision WHERE entry_id=?", [e.id])) {
          await c.db.all("DELETE FROM akb_vector WHERE revision_id=?", [r.id]);
          await c.db.all("DELETE FROM akb_cited WHERE revision_id=?", [r.id]);
          await c.db.all("DELETE FROM akb_reference WHERE revision_id=?", [r.id]);
          await c.db.all("DELETE FROM akb_identity WHERE revision_id=?", [r.id]);
          // The salt goes too, so the kept hash cannot be used to guess the text.
          if (!r.erased_at) await c.db.all("UPDATE akb_revision SET title='[erased]', tags='[]', data='{}', salt='', erased_at=? WHERE id=?", [c.now, r.id]);
        }
        await c.db.all("UPDATE akb_entry SET key=?, topic='' WHERE id=?", [`erased.${e.id}`, e.id]);
        // What it replaced is free to be used again.
        for (const p of await c.db.all("SELECT entry_id FROM akb_successor WHERE successor_id=? AND retired_seq IS NULL", [e.id])) freed.add(p.entry_id);
        await c.db.all("UPDATE akb_successor SET retired_seq=? WHERE (successor_id=? OR entry_id=?) AND retired_seq IS NULL", [seq, e.id, e.id]);
      }
      for (const e of entries) freed.delete(e.id);
      // Proposals carry the same text, including ones that were never published.
      const gone = new Set(entries.map((e) => e.key as string));
      for (const cs of await c.db.all("SELECT * FROM akb_changeset")) {
        const ops = JSON.parse(cs.ops) as Op<any>[], hit = (o: { space?: string; key: string }) => o.space === space && (!key || gone.has(o.key) || o.key === key);
        if (!ops.some((o) => hit(o) || (o.op === "supersede" && o.replaces?.some(hit)))) continue;
        await c.db.all("UPDATE akb_changeset SET ops=?, options=?, evidence='[]', reason='[erased]', stale_why=NULL, idempotency_key=NULL, erased=1, status=CASE WHEN status='pending' THEN 'withdrawn' ELSE status END WHERE id=?",
          [JSON.stringify(ops.map((o) => hit(o) ? { op: o.op, space, key: "[erased]" } : o)), JSON.stringify({ ...JSON.parse(cs.options), author: undefined, salt: undefined }), cs.id]);
      }
      if (key) await c.db.all("DELETE FROM akb_signal WHERE space=? AND key=?", [space, key]); else await c.db.all("DELETE FROM akb_signal WHERE space=?", [space]);
      await this.#event(c, actor, "space.erased", null, { entries: entries.map((e) => e.id), ...(freed.size ? { states: await this.#states(c, [...freed]) } : {}) });
      return entries.length;
    });
    // Push the overwritten pages out of the write-ahead log as well.
    this.#snap = undefined;
    if (this.#driver.scrub && !(await this.#driver.scrub())) throw new AkbError("BUSY", "the text is erased, but another reader still holds an old copy in the -wal file; call forget again once it is done", { erased: n });
    return n;
  }

  // ---------------------------------------------------------------- looking after itself
  async signal(actor: Actor, s: { kind: "gap" | "wrong" | "outdated" | "conflict" | "unclear"; note: string; key?: string; space?: string }): Promise<string> {
    this.assertActor(actor);
    s = tidy(s);
    if (!s.note || s.note.length > 20_000 || (s.key?.length ?? 0) > 200) throw new AkbError("INVALID", "a signal needs a note of up to 20,000 characters");
    return this.#write(async (c) => {
      this.#allowed(actor, c.schema, s.space ?? "main");
      const id = uuidv7(Date.parse(c.now));
      await c.db.all("INSERT INTO akb_signal (id,at,actor_id,kind,space,key,note,audience) VALUES (?,?,?,?,?,?,?,?)", [id, c.now, actor.id, s.kind, s.space ?? "main", s.key ?? null, s.note, actor.audience]);
      return id;
    });
  }
  /** Settle a report the caller may see. */
  async closeSignal(actor: Actor, id: string): Promise<void> {
    this.assertActor(actor);
    await this.#write(async (c) => {
      const [s] = await c.db.all("SELECT space, actor_id, audience FROM akb_signal WHERE id=?", [id]);
      if (!s || !this.#may(actor, c.schema, s.space) || !mayKnow(c.schema, actor, s)) throw new AkbError("NOT_FOUND", `no signal ${id}`);
      await c.db.all("UPDATE akb_signal SET status='closed' WHERE id=?", [id]);
      await this.#event(c, actor, "signal.closed", id, {});
    });
  }
  /** Everything that needs attention, found by rules rather than by a model. The curator's to-do list. */
  async worklist(actor: Actor) {
    const v = await this.#view(), now = this.#now(), spaces = this.#lookIn(actor, v.schema), can = v.schema.readable(actor.audience);
    const soon = addDays(now, ENDING_DAYS), quarter = addDays(now, -UNUSED_DAYS), stale: string[] = [], expiring: { citation: string; ends: string }[] = [], unchecked: string[] = [], unused: string[] = [];
    const db = await this.#read(async (c) => ({
      cited: new Set((await c.db.all("SELECT revision_id FROM akb_cited WHERE at>?", [quarter])).map((r) => r.revision_id as string)),
      signals: await c.db.all(`SELECT * FROM akb_signal WHERE status='open' AND space IN (${marks(spaces.length)}) ORDER BY id`, spaces),
      stale: await c.db.all("SELECT id, reason, stale_why FROM akb_changeset WHERE status='stale' AND author_id=?", [actor.id]),
    }));
    for (const { entry: e, period: { rev, to } } of v.attention(actor, spaces, now)) {
      const kind = v.schema.kind(e.kind), late = v.isStale(kind, rev, now), ends = to < soon && !kind.expiresDays, unseen = !rev.human && rev.audience === "public", old = rev.recorded_at < quarter && !db.cited.has(rev.id);
      if (!(late || ends || unseen || old)) continue;
      const id = cite(e.space, e.key, rev.rev);
      if (late) stale.push(id);
      // Unless something follows it: a scheduled version, its successor, or the standing one under a temporary one.
      if (ends && !v.resolve([e.space], e.key, to)) expiring.push({ citation: id, ends: to });
      if (unseen) unchecked.push(id);
      if (old) unused.push(id);
    }
    const name = (e: Held) => { const p = v.inForce(e, now); return p && spaces.includes(e.space) && can.has(p.rev.audience) ? cite(e.space, e.key, p.rev.rev) : undefined; };
    return {
      // A note may quote what its writer could read, so readers with less access do not get it.
      signals: db.signals.filter((s) => mayKnow(v.schema, actor, s)).map((s) => ({ id: s.id as string, kind: s.kind as string, key: s.key as string | null, note: s.note as string, from: s.actor_id as string })),
      stale_changes: db.stale.map((s) => ({ id: s.id as string, reason: s.reason as string, why: s.stale_why as string | null })),
      /** Pairs that read like one topic with two homes. */
      may_compete: v.competing(now).flatMap(({ a, b, score }) => { const x = name(a), y = name(b); return x && y ? [{ entries: [x, y], score: Math.round(score * 100) / 100 }] : []; }).slice(0, 200),
      overdue_review: stale, ending_within_30_days: expiring, public_but_not_human_checked: unchecked, not_cited_in_90_days: unused,
    };
  }
  /** Recompute every hash. An empty list means history is intact. */
  async verifyIntegrity(): Promise<string[]> { return this.#read((c) => this.#prove(c.db)); }
  /**
   * The same answer for the price of what changed since the last check here that found nothing wrong. The database must be able
   * to say that only this connection has written since. If it cannot, as on Postgres, or if someone else has, everything is checked.
   * Neither sees damage to the file that the database has not read again: a full check in a new process does.
   */
  async verifyChanges(): Promise<string[]> { return this.#read((c) => this.#prove(c.db, this.#proven?.others === this.#driver.others?.() ? this.#proven : undefined)); }
  async #prove(db: Sql, since?: Proof): Promise<string[]> {
    const others = this.#driver.others?.(), [last] = await db.all("SELECT seq, hash FROM akb_event ORDER BY seq DESC LIMIT 1");
    this.#proven = undefined;
    // The change it all rests on has to be there still.
    if (since && since.seq && (await db.all("SELECT hash FROM akb_event WHERE seq=?", [since.seq]))[0]?.hash !== since.hash) since = undefined;
    const bad = await this.#integrity(db, since);
    if (!bad.length && others !== undefined) this.#proven = { seq: last?.seq ?? 0, hash: last?.hash ?? "", others };
    return bad;
  }
  async #integrity(db: Sql, since?: Proof): Promise<string[]> {
    const bad = new Set<string>(), known = new Set<string>(), erased = new Set<string>(), rules = new Set<string>(), verified = new Set<string>(), content = new Map<string, string>();
    const group = (rows: Row[]) => { const m = new Map<string, Row[]>(); for (const r of rows) { const l = m.get(r.entry_id); if (l) l.push(r); else m.set(r.entry_id, [r]); } return m; };
    const events = since ? await db.all("SELECT * FROM akb_event WHERE seq>? ORDER BY seq", [since.seq]) : await db.all("SELECT * FROM akb_event ORDER BY seq"), said = events.map((e) => JSON.parse(e.details));
    // Every change names the entries it touched, so those are all that can differ.
    const near = since && [...new Set(said.flatMap((d) => [...d.entries ?? [], ...Object.keys(d.states ?? {})] as string[]))];
    const rows = async (what: string, by: string) => { if (!near) return db.all(`SELECT ${what}`); const out: Row[] = []; for (const part of chunks(near)) out.push(...await db.all(`SELECT ${what} WHERE ${by} IN (${marks(part.length)})`, part)); return out; };
    const entries = await rows("id, space, key, kind, managed_by FROM akb_entry", "id"), revisions = await rows("id, entry_id, rev, title, audience, tags, pinned, layer, valid_from, valid_to, data, salt, hash, erased_at, changeset_id FROM akb_revision", "entry_id"), made = new Set(events.filter((e) => e.action === "changeset.published").map((e) => e.object_id as string));
    const pubs = group(await rows("entry_id, revision_id, layer, valid_from, valid_to, published_seq, retired_seq FROM akb_publication", "entry_id")), after = group(await rows("* FROM akb_successor", "entry_id")), first = new Map(revisions.filter((r) => r.rev === 1).map((r) => [r.entry_id as string, r.salt as string])), byId = new Map(entries.map((e) => [e.id as string, e]));
    for (const [i, e] of events.entries()) if (e.action === "space.erased") for (const id of said[i].entries ?? []) erased.add(id);
    // An entry nobody touched after change `s` still stands as it did then, and is hashed once.
    const now = new Map<string, { hash: string; from: number }>();
    const standing = (id: string, s: number) => {
      let n = now.get(id);
      if (!n) { let from = 0; for (const r of [...pubs.get(id) ?? [], ...after.get(id) ?? []]) from = Math.max(from, r.published_seq, r.retired_seq ?? 0); now.set(id, n = { hash: stood(id, LATEST), from }); }
      return s >= n.from ? n.hash : stood(id, s);
    };
    const stood = (id: string, s: number) => { const at = (r: Row) => r.published_seq <= s && (r.retired_seq === null || r.retired_seq > s); return stateHash(byId.get(id)!, (after.get(id) ?? []).find(at)?.successor_id ?? null, first.get(id) ?? "", (pubs.get(id) ?? []).filter(at)); };
    const last = new Map<string, string>();
    let prev = since?.hash ?? "", older = false;
    for (const [i, e] of events.entries()) {
      const hash = sha256(prev + canonical({ seq: e.seq, at: e.at, actor: e.actor_id, kind: e.actor_kind, action: e.action, object: e.object_id, details: e.details })), d = said[i];
      if (e.prev_hash !== prev || e.hash !== hash) bad.add(`event ${e.seq}`);
      prev = e.hash;
      for (const h of d.revisions ?? []) known.add(h);
      for (const r of [d.rules, d.replaced]) if (r) rules.add(r);
      for (const v of d.verified ?? []) verified.add(`${e.seq} ${v}`);
      if (e.action === "changeset.submitted") content.set(e.object_id, d.content);
      // Format 1 logged less, so what it wrote is checked by revision only.
      if (e.action === "changeset.published" && !d.states) older = true;
      for (const [id, h] of Object.entries(d.states ?? {}) as [string, string][]) {
        last.set(id, h);
        if (!erased.has(id) && (!byId.has(id) || standing(id, e.seq) !== h)) bad.add(`entry ${id} at change ${e.seq}`);
      }
    }
    for (const r of revisions) {
      const hash = sha256(r.salt + revisionText({ entry: r.entry_id, rev: r.rev, title: r.title, audience: r.audience, tags: r.tags === "[]" ? [] : JSON.parse(r.tags), pinned: r.pinned === 1, layer: r.layer, from: r.valid_from, to: r.valid_to, data: JSON.parse(r.data) }));
      const intact = r.erased_at ? erased.has(r.entry_id) && r.data === "{}" && r.title === "[erased]" : hash === r.hash;
      // What was there at the last check was in the log then.
      if (!intact || !(known.has(r.hash) || (since && !made.has(r.changeset_id)))) bad.add(`revision ${r.id}`);
    }
    for (const e of entries) if (!erased.has(e.id) && (last.has(e.id) ? standing(e.id, LATEST) !== last.get(e.id) : !older)) bad.add(`entry ${e.id}`);
    if (!older) {
      if (rules.size) for (const s of await db.all(`SELECT seq, body FROM akb_schema${since ? " ORDER BY seq DESC LIMIT 1" : ""}`)) if (!rules.has(sha256(s.body))) bad.add(`schema ${s.seq}`);
      for (const v of await db.all("SELECT * FROM akb_verification WHERE seq>?", [since?.seq ?? 0])) if (!verified.has(`${v.seq} ${v.revision_id} ${v.by_kind}`)) bad.add(`verification of ${v.revision_id}`);
      for (const cs of await db.all("SELECT * FROM akb_changeset WHERE status='pending'")) {
        // Filed before the last check, and an approval since then says nothing about its text.
        if (since && !content.has(cs.id)) continue;
        const s = JSON.parse(cs.options).salt;
        if (content.get(cs.id) !== contentHash(s ?? "", { ops: JSON.parse(cs.ops), reason: cs.reason, evidence: JSON.parse(cs.evidence) })) bad.add(`change set ${cs.id}`);
      }
    }
    return [...bad];
  }

  /**
   * Change the schema, its policy or its approval settings. An owner may act alone when `approval.policy` allows it;
   * otherwise this files a proposal that waits for `review`. The rules in force decide, so nobody can switch off
   * the need for approval on their own. Agents may only propose.
   */
  async setSchema(actor: Actor, file: SchemaFile, opts: { reason?: string } = {}): Promise<SubmitResult> {
    this.assertActor(actor);
    const next = new Schema(tidy(file));
    const result = await this.#write(async (c): Promise<SubmitResult> => {
      if (next.digest === c.schema.digest) return { id: "", status: "published" as const, seq: null, reviews_needed: 0, review_by: [], citations: [] };
      const open = (await c.db.all("SELECT * FROM akb_changeset WHERE author_id=? AND status='pending'", [actor.id])).find((r) => { const [o] = JSON.parse(r.ops) as Row[]; return o!.op === "schema" && o!.digest === next.digest; });
      if (open) return { id: open.id, status: "pending" as const, seq: null, reviews_needed: open.reviews_needed, review_by: JSON.parse(open.review_by), citations: [] };
      const { approvers, by } = c.schema.approval.policy, trusted = actor.kind === "system" || (actor.kind === "human" && !!actor.roles?.includes("owner"));
      const reviews = Math.max(approvers, trusted ? 0 : 1);
      return this.#file(c, actor, { ops: [{ op: "schema", base: c.schema.digest, digest: next.digest, schema: next.source }], reason: tidy(opts.reason) ?? `Adopt ${next.source.name} ${next.source.version}`, evidence: [] }, { reviews, by: reviews ? by : [] }, {});
    });
    if (result.status === "published") this.#schema = next;
    return result;
  }
  /** Refused, with a list, if anything in force would stop being valid. */
  async #adopt(c: Ctx, cs: Row, actor: Actor, op: Row): Promise<{ seq: number; citations: string[] }> {
    if (op.base !== c.schema.digest) throw new AkbError("STALE_BASE", "the schema changed after this was proposed; propose it again");
    const next = new Schema(op.schema), bad: string[] = [];
    for (const r of await c.db.all("SELECT DISTINCT e.space, e.key, e.kind, r.rev, r.data, r.audience FROM akb_publication p JOIN akb_revision r ON r.id=p.revision_id JOIN akb_entry e ON e.id=p.entry_id WHERE p.retired_seq IS NULL AND p.valid_to>?", [c.now])) {
      try { next.check(r.kind, JSON.parse(r.data)); next.readable(r.audience); next.spaceType(r.space); }
      catch (e) { bad.push(`${cite(r.space, r.key, r.rev)}: ${(e as Error).message}`); }
    }
    // Old history must stay readable too.
    for (const r of await c.db.all("SELECT DISTINCT kind FROM akb_entry")) if (!next.kinds.has(r.kind)) bad.push(`kind ${r.kind} is still used in history`);
    // What makes two entries the same, what may be embedded and who reads a field may all have changed, so those are checked again.
    if (!bad.length) {
      await identify(c.db, next);
      const view = new View(next), ids = new Set<string>();
      await c.db.all("DELETE FROM akb_reference");
      for (const r of await c.db.all("SELECT r.id, r.entry_id, r.data, r.audience, e.kind FROM akb_revision r JOIN akb_entry e ON e.id=r.entry_id WHERE r.erased_at IS NULL")) { ids.add(r.entry_id); await refer(c.db, view, next.kind(r.kind), r.id, JSON.parse(r.data), r.audience); }
      for (const id of ids) try { await this.#consistent({ ...c, schema: next }, new Set([id]), () => true); } catch (e) { if (!(e instanceof AkbError)) throw e; if (!bad.includes(e.message)) bad.push(e.message); }
    }
    if (bad.length) throw new AkbError("INVALID_SCHEMA", `${bad.length} entries do not fit the new schema`, bad);
    const [r] = await c.db.all("SELECT COALESCE(MAX(seq),0) AS n FROM akb_schema");
    await c.db.all("INSERT INTO akb_schema (seq,digest,body,at) VALUES (?,?,?,?)", [r!.n + 1, next.digest, JSON.stringify(next.source), c.now]);
    const seq = await this.#event(c, actor, "schema.changed", cs.id, { digest: next.digest, name: next.source.name, version: next.source.version, rules: sha256(JSON.stringify(next.source)), replaced: sha256(JSON.stringify(c.schema.source)) });
    await c.db.all("UPDATE akb_changeset SET status='published', published_seq=? WHERE id=?", [seq, cs.id]);
    return { seq, citations: [] };
  }

  // ---------------------------------------------------------------- moving
  /** @internal Everything in force or scheduled, for export and import planning. */
  async _live(actor: Actor, spaces: string[], ended = false) {
    const v = await this.#view(), now = this.#now(), can = v.schema.readable(actor.audience), out = [];
    for (const space of spaces) this.#allowed(actor, v.schema, space);
    for (const space of [...spaces].sort()) for (const key of v.keys(space)) {
      const e = v.find(space, key)!, kind = v.schema.kind(e.kind);
      for (const p of [...e.periods].sort((a, b) => a.layer - b.layer || (a.from < b.from ? -1 : 1))) {
        if ((p.to <= now && !ended) || !can.has(p.rev.audience)) continue;
        let data = v.visible(kind, p.rev.data, p.rev.audience, actor.audience);
        const refs: string[] = [];
        if (p.rev.refs.length) {
          // Point references at the current key, so an export never needs entries that were replaced.
          const map = new Map(refsIn(data).flatMap((k) => { const f = v.resolve(around(space), k, p.from > now ? p.from : now); return f ? [[k, f.entry.key] as const] : []; }));
          data = mapStrings(data, (s) => s.replace(REF, (_, k) => `{{${map.get(k) ?? k}}}`)) as Json;
          refs.push(...map.values());
        }
        out.push({ space, key, kind: e.kind, managed_by: e.managed_by, rev: p.rev.rev, /** The revision a change must name: the newest in force or scheduled, else the newest of all. */ last_rev: Math.max(...e.periods.filter((x) => x.to > now).map((x) => x.rev.rev), 0) || e.last_rev, title: p.rev.title, audience: p.rev.audience, tags: p.rev.tags, pinned: p.rev.pinned, layer: p.layer, valid_from: p.from, valid_to: p.to, current: p.from <= now && now < p.to, data, refs });
      }
    }
    return out;
  }
  /** @internal */
  async _package(name: string) { return this.#read(async (c) => ({ row: (await c.db.all("SELECT * FROM akb_package WHERE name=?", [name]))[0], items: new Map((await c.db.all("SELECT item, hash FROM akb_package_item WHERE package=?", [name])).map((r) => [r.item as string, r.hash as string])) })); }
  /** @internal */
  async _recordPackage(actor: Actor, p: { name: string; version: string; digest: string; changeset: string | null; items: Map<string, string> }) {
    await this.#write(async (c) => {
      await c.db.all("INSERT INTO akb_package (name,version,digest,changeset_id,at) VALUES (?,?,?,?,?) ON CONFLICT (name) DO UPDATE SET version=excluded.version, digest=excluded.digest, changeset_id=excluded.changeset_id, at=excluded.at", [p.name, p.version, p.digest, p.changeset, c.now]);
      await c.db.all("DELETE FROM akb_package_item WHERE package=?", [p.name]);
      for (const [i, h] of p.items) await c.db.all("INSERT INTO akb_package_item (package,item,hash) VALUES (?,?,?)", [p.name, i, h]);
      await this.#event(c, actor, "package.imported", null, { name: p.name, version: p.version, digest: p.digest });
    });
  }
  /** Where this store stands: its last event. Keep it somewhere else, and `compare` can tell later whether a file is the same store, moved on. Null when nothing has happened yet. */
  async checkpoint(): Promise<Checkpoint | null> {
    const [e] = await this.#driver.read((db) => db.all("SELECT seq, hash, at FROM akb_event ORDER BY seq DESC LIMIT 1"));
    return e ? { seq: e.seq as number, hash: e.hash as string, at: e.at as string } : null;
  }
  /**
   * Does this store contain that moment? `held`: yes, with everything before it. `older`: it ends earlier, as a backup does.
   * `forked`: something else happened in that place. An event's hash covers the one before it, so one event speaks for all.
   */
  async compare(mark: Pick<Checkpoint, "seq" | "hash">): Promise<"held" | "older" | "forked"> {
    if (!Number.isSafeInteger(mark?.seq) || mark.seq < 1 || typeof mark.hash !== "string") throw new AkbError("INVALID", "compare needs a checkpoint: { seq, hash }");
    const [e] = await this.#driver.read((db) => db.all("SELECT hash FROM akb_event WHERE seq=?", [mark.seq]));
    return !e ? "older" : e.hash === mark.hash ? "held" : "forked";
  }
  /** Complete copy with history, for backup or for moving between SQLite and Postgres. */
  async dump(): Promise<{ akb_dump: 1; tables: Record<string, Row[]> }> {
    return this.#read(async (c) => { const tables: Record<string, Row[]> = {}; for (const t of TABLE_NAMES) tables[t] = (await c.db.all(`SELECT * FROM ${t} ORDER BY 1, 2`)).map((r) => ({ ...r })); return { akb_dump: 1 as const, tables }; });
  }
  static async restore<K extends KindMap = CoreKinds>(driver: Driver, dump: { tables: Record<string, Row[]> }, opts: OpenOptions = {}): Promise<Akb<K>> {
    if (!dump?.tables || TABLE_NAMES.some((t) => dump.tables[t] && !Array.isArray(dump.tables[t]))) throw new AkbError("INVALID", "not an AKB dump");
    const kb = new Akb<K>(driver, opts);
    // All or nothing: a copy that fails its own checks leaves an empty database behind.
    await driver.write(async (db) => {
      await create(db, driver.dialect);
      for (const t of TABLE_NAMES) for (const r of t === "akb_publication" ? [...dump.tables[t]!].sort((a, b) => Number(a.retired_seq === null) - Number(b.retired_seq === null)) : dump.tables[t] ?? []) {
        // A dump from format 1 has no topics, and kept successors and identities elsewhere.
        const { superseded_by: _, superseded_seq: __, identity: ___, ...row } = t === "akb_entry" ? { ...r, topic: r.topic ?? (r.key.startsWith("erased.") ? "" : topicOf(r.key)) } as Row : r, cols = Object.keys(row);
        if (cols.some((x) => !/^[a-z_]+$/.test(x))) throw new AkbError("INVALID", "not an AKB dump");
        await db.all(`INSERT INTO ${t} (${cols.join(",")}) VALUES (${marks(cols.length)})`, Object.values(row));
      }
      for (const r of dump.tables.akb_entry ?? []) if (r.superseded_by) await db.all("INSERT INTO akb_successor (entry_id,successor_id,published_seq) VALUES (?,?,?)", [r.id, r.superseded_by, r.superseded_seq]);
      kb.#schema = await kb.#loadSchema(db);
      await identify(db, kb.#schema);
      const bad = await kb.#integrity(db);
      if (bad.length) throw new AkbError("BAD_DIGEST", "the copy does not match its own hashes", bad);
    });
    return kb;
  }
}
/** Whether a caller may see a report: its own, or one whose writer could read no more than the caller can. */
const mayKnow = (schema: Schema, actor: Actor, s: Row) => { const can = schema.readable(actor.audience); return s.actor_id === actor.id || (s.audience ? can.has(s.audience) : can.size === schema.audiences().length); };
/** Records which facts a revision embeds, and who can read the fields that do. */
async function refer(db: Sql, view: View, kind: CompiledKind, id: string, data: Json, audience: string) {
  for (const [field, value] of Object.entries(data)) for (const key of refsIn(value))
    await db.all("INSERT INTO akb_reference (revision_id,key,audience) VALUES (?,?,?) ON CONFLICT DO NOTHING", [id, key, view.fieldAudience(kind, field, audience)]);
}
/** Records what makes each revision the same as another, under one schema. */
async function identify(db: Sql, schema: Schema) {
  await db.all("DELETE FROM akb_identity");
  for (const r of await db.all("SELECT r.id, r.data, e.key, e.kind FROM akb_revision r JOIN akb_entry e ON e.id=r.entry_id WHERE r.erased_at IS NULL")) {
    const identity = identityOf(schema.kind(r.kind), r.key, JSON.parse(r.data));
    if (identity !== null) await db.all("INSERT INTO akb_identity (revision_id,identity) VALUES (?,?)", [r.id, identity]);
  }
}
const create = (db: Sql, dialect: "sqlite" | "postgres") => db.script(`${ddl(dialect)}\nINSERT INTO akb_meta (format) VALUES (${FORMAT});`);
