// The same tables on both databases. Times are UTC text, JSON is text, flags are 0/1.
// Each column is declared once, below. The SQL, the check at startup and the type of every row a query returns all follow from it.
import type { Evidence, InternalOptions, StoredOp } from "./engine.ts";
import { CALLERS, DECISIONS, LAYERS, REPORTS, STATUSES } from "./names.ts";
import { keysOf } from "./util.ts";
import type { SqlValue } from "./driver.ts";
import type { Json, JsonValue, SchemaFile } from "./schema.ts";

/** JSON kept as text. `parsed` in sql.ts gives it back with the type it was stored as. */
export type JsonText<T> = string & { readonly json?: T };
type Column<T> = { sql: string; /** Never set: it carries the type of the value. */ holds?: T };
const column = <T>(sql: string): Column<T> => ({ sql });
const text = column<string>("TEXT NOT NULL"), id = column<string>("TEXT PRIMARY KEY"), int = column<number>("INTEGER NOT NULL"), time = column<string>("TIME NOT NULL");
const maybe = { text: column<string | null>("TEXT"), int: column<number | null>("INTEGER"), time: column<string | null>("TIME") };
const flag = column<0 | 1>("INTEGER NOT NULL"), json = <T>() => column<JsonText<T>>("TEXT NOT NULL");
const of = (table: string, plain = " NOT NULL") => column<string>(`TEXT${plain} REFERENCES ${table}(id)`);
const oneOf = <const V extends string | number>(name: string, values: readonly V[], start?: V) =>
  column<V>(`${typeof values[0] === "number" ? "INTEGER" : "TEXT"} NOT NULL${start === undefined ? "" : ` DEFAULT '${start}'`} CHECK (${name} IN (${values.map((v) => typeof v === "number" ? v : `'${v}'`).join(",")}))`);

const TABLES = {
  akb_meta: { format: column<number>("INTEGER PRIMARY KEY") },
  akb_schema: { seq: column<number>("INTEGER PRIMARY KEY"), digest: text, body: json<SchemaFile>(), at: time },
  akb_entry: { id, space: text, key: text, kind: text, topic: text, created_at: time, managed_by: maybe.text },
  akb_successor: { entry_id: of("akb_entry"), successor_id: of("akb_entry"), published_seq: int, retired_seq: maybe.int },
  akb_changeset: {
    id, status: oneOf("status", STATUSES), ops: json<StoredOp[]>(), reason: text, evidence: json<Evidence[]>(),
    author_id: text, author_kind: column<typeof CALLERS[number]>("TEXT NOT NULL"), run: maybe.text, idempotency_key: maybe.text,
    reviews_needed: int, review_by: json<string[]>(), options: json<InternalOptions>(),
    created_at: time, published_seq: maybe.int, undone_seq: maybe.int, /** Why it went stale, or why it was undone. */ stale_why: maybe.text, erased: column<0 | 1>("INTEGER NOT NULL DEFAULT 0"),
  },
  akb_revision: {
    id, entry_id: of("akb_entry"), rev: int, title: text, audience: text, tags: json<string[]>(), pinned: flag, layer: oneOf("layer", LAYERS),
    valid_from: time, valid_to: time, data: json<Json>(), schema_digest: text, changeset_id: of("akb_changeset"),
    author_id: text, trust: oneOf("trust", ["human", "machine"]), recorded_at: time, salt: text, hash: text, erased_at: maybe.time,
  },
  akb_identity: { revision_id: of("akb_revision", " PRIMARY KEY"), identity: text },
  akb_publication: { id, entry_id: of("akb_entry"), revision_id: of("akb_revision"), layer: column<typeof LAYERS[number]>("INTEGER NOT NULL"), valid_from: time, valid_to: time, published_seq: int, retired_seq: maybe.int },
  akb_reference: { revision_id: of("akb_revision"), key: text, audience: text },
  akb_review: { changeset_id: of("akb_changeset"), reviewer_id: text, decision: oneOf("decision", DECISIONS), comment: text, at: time },
  akb_verification: { seq: int, revision_id: of("akb_revision"), by_id: text, by_kind: text, at: time },
  akb_event: { seq: column<number>("INTEGER PRIMARY KEY"), at: time, actor_id: text, actor_kind: text, action: text, object_id: maybe.text, details: json<EventDetails>(), prev_hash: text, hash: text },
  akb_use: { id, at: time, actor_id: text, reference: text, business_at: time, head: int, revisions: json<string[]>(), ok: flag },
  akb_cited: { revision_id: id, at: time },
  akb_signal: { id, at: time, actor_id: text, kind: oneOf("kind", REPORTS), space: text, key: maybe.text, note: text, audience: maybe.text, status: oneOf("status", ["open", "closed"], "open") },
  akb_vector: { revision_id: of("akb_revision"), audience: text, model: text, /** Written by `pack`. */ vector: text },
  akb_package: { name: id, version: text, digest: text, changeset_id: maybe.text, at: time },
  akb_package_item: { package: text, item: text, hash: text },
} satisfies Record<string, Record<string, Column<SqlValue>>>;
/** What the log says about an event. Which parts are there depends on its action. */
export type EventDetails = { entries?: string[]; states?: Record<string, string>; revisions?: string[]; verified?: string[]; rules?: string; replaced?: string; digest?: string; content?: string; reviews_needed?: number; review_by?: string[];
  /** Hashes of whole records, made in recheck.ts: the change set, report or package this is about, a review, and why a change set went stale or was undone. */
  row?: string; review?: string; why?: string;
  /** How many periods the change put in force and took out again, if any. */ empty?: number;
  /** The kind of space of each of `entries`, in that order, or one for all when they are alike. Of a proposal or a report: each kind it is about. */ spaces?: string[];
  /** What an erasure left: hashes of entries, change sets and packages by name, and of the reports that are gone. */
  left?: Record<string, string>; sets?: Record<string, string>; packages?: Record<string, string>; gone?: string[];
  /** How many reports there are now. */ reports?: number; /** Only in the first event: the hash of the schema the store began with. */ began?: string; [more: string]: JsonValue | undefined };

export type TableName = keyof typeof TABLES;
/** The type of a row of each table, by column. */
export type Tables = { [T in TableName]: { -readonly [C in keyof typeof TABLES[T]]: typeof TABLES[T][C] extends Column<infer V> ? V : never } };

/** What a table must hold beyond its columns. */
const RULES: Partial<Record<TableName, string[]>> = {
  akb_entry: ["UNIQUE (space, key)"], akb_successor: ["PRIMARY KEY (entry_id, published_seq)"], akb_changeset: ["UNIQUE (author_id, idempotency_key)"],
  akb_revision: ["UNIQUE (entry_id, rev)", "CHECK (valid_from < valid_to)"], akb_publication: ["CHECK (valid_from < valid_to)"], akb_reference: ["PRIMARY KEY (revision_id, key, audience)"],
  akb_review: ["PRIMARY KEY (changeset_id, reviewer_id)"], akb_verification: ["PRIMARY KEY (seq, revision_id)"], akb_vector: ["PRIMARY KEY (revision_id, audience)"], akb_package_item: ["PRIMARY KEY (package, item)"],
};
const INDEXES: [name: string, table: TableName, columns: string][] = [
  ["akb_successor_to", "akb_successor", "successor_id"], ["akb_entry_topic", "akb_entry", "space, topic"], ["akb_changeset_status", "akb_changeset", "status"], ["akb_changeset_published", "akb_changeset", "published_seq"],
  ["akb_identity_same", "akb_identity", "identity"], ["akb_publication_entry", "akb_publication", "entry_id, retired_seq"], ["akb_publication_revision", "akb_publication", "revision_id"], ["akb_reference_key", "akb_reference", "key"],
];
/** Raised when the tables change. A store with another number is refused, not guessed at. */
export const FORMAT = 2;
export const NAMES = keysOf(TABLES);
/** The columns each table must have. */
export const COLUMNS = new Map(NAMES.map((t) => [t, Object.keys(TABLES[t])]));
/** The columns of a table with the SQL that makes them. */
export const declared = (table: TableName): [name: string, sql: string][] => Object.entries<Column<SqlValue>>(TABLES[table]).map(([name, c]) => [name, c.sql]);
// Copied in this order by dump/restore. Identities follow from the schema, so they are worked out again.
export const TABLE_NAMES = NAMES.filter((t) => t !== "akb_meta" && t !== "akb_identity");

const KEPT = (columns: string) => columns.split(" ").map((c) => `NEW.${c}<>OLD.${c}`).join(" OR ");
const FROZEN: TableName[] = ["akb_event", "akb_review", "akb_verification", "akb_use", "akb_schema"], NEVER_DELETED: TableName[] = ["akb_revision", "akb_publication", "akb_changeset", "akb_entry", "akb_successor"];
const OVERLAP = "SELECT 1 FROM akb_publication p WHERE p.entry_id=NEW.entry_id AND p.layer=NEW.layer AND p.retired_seq IS NULL AND p.valid_from<NEW.valid_to AND NEW.valid_from<p.valid_to";
/** The only updates each table allows: the condition is what is refused. */
const LIMITED: [table: TableName, refused: string][] = [
  ["akb_revision", `OLD.erased_at IS NOT NULL OR NEW.erased_at IS NULL OR NEW.data<>'{}' OR ${KEPT("id entry_id rev hash audience author_id changeset_id trust recorded_at valid_from valid_to")}`],
  ["akb_publication", `OLD.retired_seq IS NOT NULL OR NEW.retired_seq IS NULL OR ${KEPT("id entry_id revision_id layer valid_from valid_to published_seq")}`],
  ["akb_changeset", `${KEPT("id author_id")} OR NEW.reviews_needed<OLD.reviews_needed OR ((${KEPT("ops evidence reason")}) AND NEW.erased=0)`],
  ["akb_successor", `OLD.retired_seq IS NOT NULL OR NEW.retired_seq IS NULL OR ${KEPT("entry_id successor_id published_seq")}`],
];
type Guard = { table: TableName; on: "INSERT" | "UPDATE" | "DELETE"; refuse: string; say: string };

export function ddl(dialect: "sqlite" | "postgres"): string {
  const TIME = dialect === "sqlite" ? "TEXT" : `TEXT COLLATE "C"`, strict = dialect === "sqlite" ? " STRICT" : "";
  const tables = NAMES.map((t) => `CREATE TABLE ${t} (${[...declared(t).map(([name, sql]) => `${name} ${sql.replace(/^TIME\b/, TIME)}`), ...RULES[t] ?? []].join(", ")})${strict};`);
  const indexes = INDEXES.map(([name, table, columns]) => `CREATE INDEX ${name} ON ${table} (${columns});`);
  const guards: Guard[] = [
    ...FROZEN.flatMap((table) => (["UPDATE", "DELETE"] as const).map((on) => ({ table, on, refuse: "1=1", say: `${table} is append-only` }))),
    ...NEVER_DELETED.map((table) => ({ table, on: "DELETE" as const, refuse: "1=1", say: `${table} rows are never deleted` })),
    ...LIMITED.map(([table, refuse]) => ({ table, on: "UPDATE" as const, refuse, say: `${table} history cannot be rewritten` })),
    { table: "akb_publication", on: "INSERT", refuse: `EXISTS (${OVERLAP})`, say: "two versions of one entry cannot be in force at once" },
  ];
  const rules = dialect === "sqlite" ? guards.map((g, i) => `CREATE TRIGGER akb_guard_${i} BEFORE ${g.on} ON ${g.table} WHEN ${g.refuse} BEGIN SELECT RAISE(ABORT, '${g.say}'); END;`) : [
    "CREATE FUNCTION akb_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '%', TG_ARGV[0]; END $$;",
    `CREATE FUNCTION akb_overlap() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS (${OVERLAP}) THEN RAISE EXCEPTION '%', TG_ARGV[0]; END IF; RETURN NEW; END $$;`,
    ...guards.map((g, i) => `CREATE TRIGGER akb_guard_${i} BEFORE ${g.on} ON ${g.table} FOR EACH ROW ${g.on === "INSERT" ? "EXECUTE FUNCTION akb_overlap" : `WHEN (${g.refuse}) EXECUTE FUNCTION akb_refuse`}('${g.say}');`),
    ...[...FROZEN, "akb_revision", "akb_publication", "akb_changeset"].map((t) => `CREATE TRIGGER akb_notrunc BEFORE TRUNCATE ON ${t} FOR EACH STATEMENT EXECUTE FUNCTION akb_refuse('${t} cannot be truncated');`),
  ];
  return [...tables, ...indexes, ...rules].join("\n");
}
