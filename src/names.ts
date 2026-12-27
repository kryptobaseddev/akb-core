// The words and shapes every part of the library shares: names of entries, citations, and the fixed lists. Each is written once, here.

/** The space everyone shares, and the one looked in last. */
export const MAIN = "main";
/** What stands where erased text was, and what the name of an erased entry starts with. */
export const ERASED = "[erased]", ERASED_KEY = "erased.";
/** What an idempotency_key becomes when what was sent under it is erased. Sent again, that is still known, and not stored anew. */
export const erasedKey = (hash: string) => `${ERASED_KEY}${hash}`;
/** Not an item of a package, whose names all hold a `/`: the salt of what the log says about its record. */
export const SALT_ITEM = "#salt";
/** What a reader finds where a fact was embedded that is gone or not for them. It does not say which fact, or which of the two. */
export const UNAVAILABLE = "[unavailable]";
/** What a fact is called whose value the reader is shown, but not its name. */
export const UNNAMED = "a fact kept elsewhere";
/** The same in a text that may be edited: the version it was read in, and which embedded fact there, counted by place. In an edit of that entry it stands for the fact again. */
export const unseen = (citation: string, n: number) => `[unavailable ${citation} #${n}]`;
export const UNSEEN = /\[unavailable ([^\s\]]+@\d+) #([1-9]\d*)\]/g;
/** Whatever reads like one of these. Nobody writes it: it would say that something is hidden where nothing is. */
export const MARKLIKE = /\[unavailable(?: \d+| [^\s\]]+ #\d+)?\]/g;
/** Said to whoever does not see everything when a name is erased, whether something else holds it or not. */
export const HELD_UNSEEN = "Entries you may not see can hold it too.";
/** Who may read an entry that does not say. */
export const DEFAULT_AUDIENCE = "internal";
export const PUBLIC = "public";

const KEY_SHAPE = "[a-z0-9]+(?:[._-][a-z0-9]+)*", SPACE_SHAPE = "[a-z]+(?::[A-Za-z0-9._-]+)?";
export const SPACE = new RegExp(`^${SPACE_SHAPE}$`);
export const KEY_PATTERN = `^${KEY_SHAPE}$`;
export const KEY = new RegExp(KEY_PATTERN);
export const SHA256_HEX = /^[a-f0-9]{64}$/;
export const GIT_COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export const STORE_FILE = /\.(?:db|sqlite3?)(?:-.*)?$/i;
export const REFERENCE_FILE = /\.(?:md|txt)$/i;
/** A fact embedded in text: {{returns.window}}. */
export const REF = new RegExp(`\\{\\{\\s*(${KEY_SHAPE})\\s*\\}\\}`, "g");

/** The type of a space: `user` of `user:42`. */
export const typeOf = (space: string) => { const at = space.indexOf(":"); return at < 0 ? space : space.slice(0, at); };
/** Finds a key in text, alone or in a citation, and not as part of a longer one. */
export const holding = (key: string) => new RegExp(`(?<![a-z0-9]|[a-z0-9][._-])${key.replace(/[^A-Za-z0-9_-]/g, "\\$&")}(?![a-z0-9]|[._-][a-z0-9])`);

/** `key`, `key@3`, `main/key`, `user:42/key@3`. */
export type Named = { /** The shared space when none is given. */ space: string; key: string; rev: number | undefined; /** Whether the text itself says which space: `main/key` does, `key` does not. */ given: boolean };
const NAMED = new RegExp(`^(?:(${SPACE_SHAPE})/)?([^/@]+?)(?:@(\\d+))?$`, "s");
/** Takes a citation or a plain name apart. Undefined when it is neither. The key itself may still be malformed: test it with `KEY`. */
export function named(text: string): Named | undefined {
  const m = NAMED.exec(text);
  return m ? { space: m[1] ?? MAIN, key: m[2]!, rev: m[3] === undefined ? undefined : Number(m[3]), given: m[1] !== undefined } : undefined;
}
/** A key with its space, unless that is the shared one: `returns.window`, `user:42/reply.style`. */
export const nameOf = (space: string, key: string) => space === MAIN ? key : `${space}/${key}`;
export const cite = (space: string, key: string, rev: number) => `${nameOf(space, key)}@${rev}`;
/** A name as someone may write it, with or without its space and revision. The space is left out when neither the name nor `space` says one. A citation always does: `x@1` is the shared one, as `cite` writes it. */
export function placed(text: string, space?: string): { key: string; space: string | undefined } {
  const n = named(text);
  return { key: n?.key ?? text, space: space ?? (n && (n.given || n.rev !== undefined) ? n.space : undefined) };
}
/** What stands for many names taken apart: `returns.*`, `user:42/*`, `*`. */
export function group(text: string): { prefix: string; space: string | undefined } | undefined {
  const m = /^(?:([^/]+)\/)?(?:(.+)\.)?\*$/s.exec(text);
  return m ? { prefix: m[2] ?? "", space: m[1] } : undefined;
}
/** One name or many, as `changes` and lists take either. An empty key is everything. */
export function inside(text: string): { key: string; space: string | undefined } {
  const many = group(text);
  return many ? { key: many.prefix, space: many.space } : placed(text);
}
/** The key a citation or name is about, whatever surrounds it. */
export const keyOf = (text: string) => named(text)?.key ?? text;
/** Where an embedded fact is looked for: the entry's own space, then the shared one. */
export const around = (space: string) => space === MAIN ? [MAIN] : [space, MAIN];

/** English words that say how something is asked and not what about. That no entry has one of these tells nobody anything. */
export const COMMON: ReadonlySet<string> = new Set(`a about above accept accepted across actual actually after again ago all allow allowed almost already also although always am amount an and another answer any anybody anyone anything apply applies are around as ask asked asking at available away back be because been before being below best better between both bring but by call called can cannot case change changed changes check come condition conditions correct cost could current currently date day days decide detail details did differ difference different do does doing don done down duration during each earlier either else end enough entry even ever every everyone everything exact exactly example explain fact far few find first follow following for from full general get give given go going good got had handle handled happen happens has have having he help her here him his hour hours how however i if important in include including info information instead into is isn it its itself just keep kind know known last late later latest least length less let like limit limits list little long longer look made main make making many matter maximum may maybe me mean means might minimum minute minutes month months more most much must my name near need needed needs never new next no none normal normally not nothing now number of off often ok old on once one only or other others our out over own page part people per period person please point policies policy possible previous procedure process proper put question quick quickly quite rather really reason recent regarding right rule rules said same say says second see set several she should show since so some somebody someone something soon standard start state still stop such sure take taken takes tell term terms than thank thanks that the their them then there these they thing things this those though through time times to today together told too try two type types under until up upon us use used using usual usually valid value very via want wants was way ways we week weeks well were what when where whether which while who whole whom whose why will with within without won word work works would write wrong year years yes yet you your`.split(" "));

/** Written in every bundle and schema file, so a later format can be told apart. */
export const BUNDLE_FORMAT = "1.0";
export const EVIDENCE = ["document", "human", "system", "conversation", "web", "entry"] as const;
export type EvidenceType = typeof EVIDENCE[number];
export const REPORTS = ["gap", "wrong", "outdated", "conflict", "unclear"] as const;
export type ReportKind = typeof REPORTS[number];
export type Status = typeof STATUSES[number];
export const STATUSES = ["pending", "published", "rejected", "stale", "withdrawn"] as const;
export const DECISIONS = ["approve", "reject"] as const;
export type Decision = typeof DECISIONS[number];
export const CALLERS = ["human", "agent", "system"] as const;
export type Caller = typeof CALLERS[number];
/** What an import does with an entry that changed both here and in the package. */
export const CONFLICTS = ["stop", "ours", "theirs"] as const;
/** Four short tools by default. Full gives thirteen JSON tools and compact gives one tool with help on demand. */
export const TOOL_SETS = ["lean", "full", "compact"] as const;
export type ToolSet = typeof TOOL_SETS[number];
/** A standing version, and a temporary one that wins while it lasts. */
export const STANDING = 0, OVERRIDE = 1, LAYERS = [STANDING, OVERRIDE] as const;
export type Layer = typeof LAYERS[number];
