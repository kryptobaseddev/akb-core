// The same tables on both databases. Times are UTC text, JSON is text, flags are 0/1.
const TABLES = `
CREATE TABLE akb_meta (format INTEGER PRIMARY KEY);
CREATE TABLE akb_schema (seq INTEGER PRIMARY KEY, digest TEXT NOT NULL, body TEXT NOT NULL, at TIME NOT NULL);
CREATE TABLE akb_entry (
  id TEXT PRIMARY KEY, space TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, topic TEXT NOT NULL,
  created_at TIME NOT NULL, managed_by TEXT,
  UNIQUE (space, key));
CREATE TABLE akb_successor (entry_id TEXT NOT NULL REFERENCES akb_entry(id), successor_id TEXT NOT NULL REFERENCES akb_entry(id),
  published_seq INTEGER NOT NULL, retired_seq INTEGER, PRIMARY KEY (entry_id, published_seq));
CREATE INDEX akb_successor_to ON akb_successor (successor_id);
CREATE INDEX akb_entry_topic ON akb_entry (space, topic);
CREATE TABLE akb_changeset (
  id TEXT PRIMARY KEY, status TEXT NOT NULL CHECK (status IN ('pending','published','rejected','stale','withdrawn')),
  ops TEXT NOT NULL, reason TEXT NOT NULL, evidence TEXT NOT NULL,
  author_id TEXT NOT NULL, author_kind TEXT NOT NULL, run TEXT, idempotency_key TEXT,
  reviews_needed INTEGER NOT NULL, review_by TEXT NOT NULL, options TEXT NOT NULL,
  created_at TIME NOT NULL, published_seq INTEGER, undone_seq INTEGER, stale_why TEXT, erased INTEGER NOT NULL DEFAULT 0,
  UNIQUE (author_id, idempotency_key));
CREATE INDEX akb_changeset_status ON akb_changeset (status);
CREATE INDEX akb_changeset_published ON akb_changeset (published_seq);
CREATE TABLE akb_revision (
  id TEXT PRIMARY KEY, entry_id TEXT NOT NULL REFERENCES akb_entry(id), rev INTEGER NOT NULL,
  title TEXT NOT NULL, audience TEXT NOT NULL, tags TEXT NOT NULL, pinned INTEGER NOT NULL, layer INTEGER NOT NULL CHECK (layer IN (0,1)),
  valid_from TIME NOT NULL, valid_to TIME NOT NULL, data TEXT NOT NULL,
  schema_digest TEXT NOT NULL, changeset_id TEXT NOT NULL REFERENCES akb_changeset(id),
  author_id TEXT NOT NULL, trust TEXT NOT NULL CHECK (trust IN ('human','machine')),
  recorded_at TIME NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, erased_at TIME,
  UNIQUE (entry_id, rev), CHECK (valid_from < valid_to));
CREATE TABLE akb_identity (revision_id TEXT PRIMARY KEY REFERENCES akb_revision(id), identity TEXT NOT NULL);
CREATE INDEX akb_identity_same ON akb_identity (identity);
CREATE TABLE akb_publication (
  id TEXT PRIMARY KEY, entry_id TEXT NOT NULL REFERENCES akb_entry(id), revision_id TEXT NOT NULL REFERENCES akb_revision(id),
  layer INTEGER NOT NULL, valid_from TIME NOT NULL, valid_to TIME NOT NULL,
  published_seq INTEGER NOT NULL, retired_seq INTEGER, CHECK (valid_from < valid_to));
CREATE INDEX akb_publication_entry ON akb_publication (entry_id, retired_seq);
CREATE INDEX akb_publication_revision ON akb_publication (revision_id);
CREATE TABLE akb_reference (revision_id TEXT NOT NULL REFERENCES akb_revision(id), key TEXT NOT NULL, audience TEXT NOT NULL,
  PRIMARY KEY (revision_id, key, audience));
CREATE INDEX akb_reference_key ON akb_reference (key);
CREATE TABLE akb_review (changeset_id TEXT NOT NULL REFERENCES akb_changeset(id), reviewer_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve','reject')), comment TEXT NOT NULL, at TIME NOT NULL,
  PRIMARY KEY (changeset_id, reviewer_id));
CREATE TABLE akb_verification (seq INTEGER NOT NULL, revision_id TEXT NOT NULL REFERENCES akb_revision(id),
  by_id TEXT NOT NULL, by_kind TEXT NOT NULL, at TIME NOT NULL, PRIMARY KEY (seq, revision_id));
CREATE TABLE akb_event (seq INTEGER PRIMARY KEY, at TIME NOT NULL, actor_id TEXT NOT NULL, actor_kind TEXT NOT NULL,
  action TEXT NOT NULL, object_id TEXT, details TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL);
CREATE TABLE akb_use (id TEXT PRIMARY KEY, at TIME NOT NULL, actor_id TEXT NOT NULL, reference TEXT NOT NULL, business_at TIME NOT NULL,
  head INTEGER NOT NULL, revisions TEXT NOT NULL, ok INTEGER NOT NULL);
CREATE TABLE akb_cited (revision_id TEXT PRIMARY KEY, at TIME NOT NULL);
CREATE TABLE akb_signal (id TEXT PRIMARY KEY, at TIME NOT NULL, actor_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('gap','wrong','outdated','conflict','unclear')),
  space TEXT NOT NULL, key TEXT, note TEXT NOT NULL, audience TEXT, status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')));
CREATE TABLE akb_vector (revision_id TEXT NOT NULL REFERENCES akb_revision(id), audience TEXT NOT NULL, model TEXT NOT NULL, vector TEXT NOT NULL, PRIMARY KEY (revision_id, audience));
CREATE TABLE akb_package (name TEXT PRIMARY KEY, version TEXT NOT NULL, digest TEXT NOT NULL, changeset_id TEXT, at TIME NOT NULL);
CREATE TABLE akb_package_item (package TEXT NOT NULL, item TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (package, item));
`;
/** Raised when the tables change. A store with another number is refused, not guessed at. */
export const FORMAT = 2;
// Copied in this order by dump/restore. Identities follow from the schema, so they are worked out again.
export const TABLE_NAMES = [...TABLES.matchAll(/CREATE TABLE (\w+)/g)].map((m) => m[1]!).filter((t) => t !== "akb_meta" && t !== "akb_identity");

/** The columns each table must have. */
export const COLUMNS = new Map([...TABLES.matchAll(/CREATE TABLE (\w+) \(([\s\S]*?)\);/g)].map((m) => [m[1]!, [...m[2]!.matchAll(/(?:^|,)\s*([a-z_]+) (?:TEXT|INTEGER|TIME)\b/g)].map((c) => c[1]!)]));

const FROZEN = ["akb_event", "akb_review", "akb_verification", "akb_use", "akb_schema"];
const RETIRE_ONLY = "OLD.retired_seq IS NOT NULL OR NEW.retired_seq IS NULL OR NEW.id<>OLD.id OR NEW.entry_id<>OLD.entry_id OR NEW.revision_id<>OLD.revision_id OR NEW.layer<>OLD.layer OR NEW.valid_from<>OLD.valid_from OR NEW.valid_to<>OLD.valid_to OR NEW.published_seq<>OLD.published_seq";
const ERASE_ONLY = "OLD.erased_at IS NOT NULL OR NEW.erased_at IS NULL OR NEW.data<>'{}' OR NEW.id<>OLD.id OR NEW.entry_id<>OLD.entry_id OR NEW.rev<>OLD.rev OR NEW.hash<>OLD.hash OR NEW.audience<>OLD.audience OR NEW.author_id<>OLD.author_id OR NEW.changeset_id<>OLD.changeset_id OR NEW.trust<>OLD.trust OR NEW.recorded_at<>OLD.recorded_at OR NEW.valid_from<>OLD.valid_from OR NEW.valid_to<>OLD.valid_to";
const OPS_FROZEN = "NEW.id<>OLD.id OR NEW.author_id<>OLD.author_id OR NEW.reviews_needed<OLD.reviews_needed OR ((NEW.ops<>OLD.ops OR NEW.evidence<>OLD.evidence OR NEW.reason<>OLD.reason) AND NEW.erased=0)";
const OVERLAP = "SELECT 1 FROM akb_publication p WHERE p.entry_id=NEW.entry_id AND p.layer=NEW.layer AND p.retired_seq IS NULL AND p.valid_from<NEW.valid_to AND NEW.valid_from<p.valid_to";
const LIMITED: [string, string, string][] = [
  ["akb_revision", "UPDATE", ERASE_ONLY], ["akb_publication", "UPDATE", RETIRE_ONLY], ["akb_changeset", "UPDATE", OPS_FROZEN],
  ["akb_successor", "UPDATE", "OLD.retired_seq IS NOT NULL OR NEW.retired_seq IS NULL OR NEW.entry_id<>OLD.entry_id OR NEW.successor_id<>OLD.successor_id OR NEW.published_seq<>OLD.published_seq"],
];

export function ddl(dialect: "sqlite" | "postgres"): string {
  const guards: [string, string, string, string][] = [
    ...FROZEN.flatMap((t) => ["UPDATE", "DELETE"].map((op) => [t, op, "1=1", `${t} is append-only`] as [string, string, string, string])),
    ...["akb_revision", "akb_publication", "akb_changeset", "akb_entry", "akb_successor"].map((t) => [t, "DELETE", "1=1", `${t} rows are never deleted`] as [string, string, string, string]),
    ...LIMITED.map(([t, op, c]) => [t, op, c, `${t} history cannot be rewritten`] as [string, string, string, string]),
    ["akb_publication", "INSERT", `EXISTS (${OVERLAP})`, "two versions of one entry cannot be in force at once"],
  ];
  if (dialect === "sqlite") {
    return TABLES.replace(/\bTIME\b/g, "TEXT").replace(/(CREATE TABLE[\s\S]*?\));/g, "$1 STRICT;")
      + guards.map(([t, op, c, m], i) => `CREATE TRIGGER akb_guard_${i} BEFORE ${op} ON ${t} WHEN ${c} BEGIN SELECT RAISE(ABORT, '${m}'); END;`).join("\n");
  }
  return TABLES.replace(/\bTIME\b/g, `TEXT COLLATE "C"`)
    + `CREATE FUNCTION akb_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '%', TG_ARGV[0]; END $$;
CREATE FUNCTION akb_overlap() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS (${OVERLAP}) THEN RAISE EXCEPTION '%', TG_ARGV[0]; END IF; RETURN NEW; END $$;
`
    + guards.map(([t, op, c, m], i) => op === "INSERT"
      ? `CREATE TRIGGER akb_guard_${i} BEFORE INSERT ON ${t} FOR EACH ROW EXECUTE FUNCTION akb_overlap('${m}');`
      : `CREATE TRIGGER akb_guard_${i} BEFORE ${op} ON ${t} FOR EACH ROW WHEN (${c}) EXECUTE FUNCTION akb_refuse('${m}');`).join("\n")
    + FROZEN.concat("akb_revision", "akb_publication", "akb_changeset").map((t) => `\nCREATE TRIGGER akb_notrunc BEFORE TRUNCATE ON ${t} FOR EACH STATEMENT EXECUTE FUNCTION akb_refuse('${t} cannot be truncated');`).join("");
}
