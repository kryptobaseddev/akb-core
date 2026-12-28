// Every number that is a choice, once, with the reason for it. Change it here and it changes everywhere.
// What a schema may tune (review days, approvers, expiry) is in schema/core.yaml. How words are matched is in kernel/src/index.rs.

/** The largest number both databases keep in an INTEGER, and so later than any change: "as the knowledge base stands now". */
export const LATEST = 2 ** 31 - 1;
export const DAY_MS = 24 * 60 * 60 * 1000;
/** How much of a stored time is its day: "2026-01-31". */
export const DAY_LETTERS = 10;
/** How long a version stays in memory after it ended. Longer than any read takes, so one that began before the end still finds it. */
export const RECENT_MS = 60 * 1000;

/** The longest a caller may send, in characters, or in items where the name is a plural. */
export const MOST = {
  /** A shipped reference fits in one read and one kernel batch. */
  sections: 2_000, referenceBytes: 16_000_000,
  /** A local Git object read should finish even on a slow disk. */
  gitTimeout: 10_000,
  key: 200, name: 100, title: 500, slug: 100, time: 40, tags: 100, distinctFrom: 100, distinctName: 400,
  /** One entry's data, and one whole change set. */
  data: 1_000_000, changeSet: 64_000_000,
  reason: 10_000, note: 20_000, unit: 40, evidence: 10_000, evidenceRef: 4_000, quote: 20_000,
  question: 10_000, wordings: 8, wording: 1_000,
  /** What a caller says it is doing. */
  files: 1_000, path: 1_000, commands: 100, command: 100_000, errors: 100, labels: 100, label: 300,
  /** What a trigger field holds: triggers, patterns in one part of a trigger, and characters in a pattern. */
  triggers: 20, patterns: 50, pattern: 300,
  relations: 100, approvers: 20, days: 36_500, cases: 10_000,
  /** The pairs that read alike a worklist names, the entries a refusal names for one that competes with them, and the length of a search result's snippet. */
  pairs: 200, rivals: 5, snippet: 240,
  /** The problems one refusal names. */
  problems: 20,
  /** The body of a request to the review screen, in characters and in bytes, and what a reviewer may write and an id, in characters. */
  review: 50_000, reviewBytes: 100_000, comment: 5_000, id: 100,
} as const;

/** How many results come back when the caller does not say, and the most it may ask for. */
export type Page = { normal: number; most: number };
export const PAGE = {
  list: { normal: 200, most: 1_000_000 }, search: { normal: 8, most: 1_000_000 }, changes: { normal: 50, most: 1_000_000 }, published: { normal: 20, most: 200 },
} as const satisfies Record<string, Page>;
/** How many of the longest pages of published changes the review screen reads back through, for a version that was undone or a schema that was replaced. */
export const LOOK_BACK = 5;
/** How often `learn` starts from what the entry says by then, when someone else changes it at the same time. */
export const LEARN_TRIES = 3;
/** Which part of a long answer a caller may ask for. */
export const PARTS: Page = { normal: 1, most: 1_000_000 };
/** A number of results a caller may ask for, whatever it sent. */
export const count = (n: number | undefined, { normal, most }: Page) => Math.min(Math.max(Math.trunc(n ?? normal) || normal, 1), most);

/** The public pages: how many come back, the longest question, how many other wordings, and how long a cache may keep an answer, in seconds. */
export const OPEN = { search: 20, browse: { normal: 50, most: 200 }, question: 500, wordings: 4, maxAge: 60, etag: 32 } as const;
/** What the tools let a model ask for at once. Less than the library allows, since every result costs it context. */
export const TOOL = { search: 50, list: 500, changes: 50, keys: 200, context: 20_000 } as const;

/** Work done in parts, so no statement, message or index update grows with the store. */
export const PART = { /** Keep only one page of event or revision bodies during a proof. */ proof: 64, ids: 256, docs: 2_000, text: 4_000_000, changes: 100, vectors: 64, moments: 64, sorted: 1_000 } as const;

/** Letters of a hash that stand for a text in a key. Short, because an agent pays for every character of a citation. Another number gives known topics new keys. */
export const HASH_LETTERS = 10;
/** The digits a hash is written in. */
export const HEX = 16;
/** Missing columns that a refusal to open a store names. */
export const LACKS_NAMED = 5;

/** What the worklist calls soon, and long ago, in days. Its field names say these numbers too. */
export const ENDING_DAYS = 30, UNUSED_DAYS = 90;

/** How a search weighs what it finds. Measured with `npm run bench:recall`: run it after any change here. */
export const RANK = {
  /** How much the words of a situation count beside those of the question, and what a fitting trigger is worth beside the best answer. */
  around: 0.5, fits: 0.5,
  /** The most a situation's words may add to an entry, as a part of the best answer. With `fits` this stays below 1, so what someone is doing never beats an exact answer to what they asked. */
  mostAround: 0.35,
  /** How much another wording of the question counts beside the question itself, and how deep each is searched so that weak agreement still adds up. */
  also: 0.4, deep: 200,
  /** How much a match with a replaced entry counts for its successor. Less than one, so what is said now wins a tie. */
  heir: 0.8,
  /** Results by words and by meaning are merged by place: 1 / (this + place). Large, so agreement beats a first place in one of them. */
  places: 61,
  /** Vectors less alike than this are not a match. */
  nearest: 0.25,
  /** A search weighs this many times the limit, plus some, since a nearer space may hide what matched. It asks the index for `slack` times as many, since dates are checked afterwards. Each further look asks for `wider` times more. */
  spare: 4, extra: 20, slack: 2, wider: 8,
} as const;
/** How alike two entries must read to count as one topic with two homes, and how alike two facts must be when their value is the same. */
export const ALIKE = 0.75, SAME_VALUE = 0.5;
/** Likeness is shown to people in this many parts of one. */
export const LIKENESS_PARTS = 100;
/** The index is built again once it holds this many places and only one in `share` is still used. */
export const WORN = { places: 20_000, share: 4 } as const;

/** What a situation adds to a search, in characters: of one command, whose first words say what it does, and in all. */
export const SITUATION = { command: 300, all: 4_000 } as const;
/** How much a fitting label tells beside a fitting file, command or error, since labels are broad. */
export const LABEL_TELLS = 0.25;
/** How many results a test question looks at, and how high the expected entry must come when the question does not say. */
export const EVAL = { shown: 12, top: 5, mostTop: 100 } as const;
/** How long to wait for an embedding service, in milliseconds. */
export const EMBED_PATIENCE = 10_000;

/**
 * What a text costs a model, in tokens for each character. Measured against two public tokenizers with some thirty kinds of text, and set
 * by the dearer one: a text that costs less than thought does no harm. English prose comes to four characters a token.
 */
export const TOKENS = {
  /** A plain letter or a space, and a sign such as a comma or a bracket. */
  letter: 0.23, sign: 0.6,
  /** Digits that share a token, and what is added where capitals and digits break a text up, as in codes, hashes and tables. */
  digits: 3, broken: 0.6,
  /** An accented Latin letter, a Cyrillic one, and all others, such as Chinese, Korean, Arabic, Thai and emoji. */
  accented: 1.3, cyrillic: 0.5, other: 1.1,
} as const;
/** How text for an agent is kept short. Sizes are in tokens, clips in characters. */
export const BRIEF = {
  /** What one answer may cost when the caller does not say. */
  ask: 800, edit: 300, read: 1_500, context: 2_000,
  /** Matches `ask` looks at, how many it gives in full, and how close to the best one those must be. */
  matches: 8, full: 3, close: 0.5, contextMatches: 12,
  /** Omitted citations per page, so the list stays small even for a broad query. */
  omissions: 32,
  /** How much of one long text an answer quotes: from a match, from what it rests on, and when `read` looks for something. */
  passage: 160, basis: 40, find: 300,
  /** How a long text is cut into passages, in tokens, and how many of them one index holds before it starts again. */
  piece: 120, passages: 20_000, passageHits: 50, passageClose: 0.5, passageCost: 4,
  /** What a passage counts for beside the one its section starts with. The headings match both, but the start says what they announce. */
  passageLater: 0.8,
  /** Lines of a listing, versions in a history, and names in a sentence before the rest is only counted. */
  lines: 60, past: 6, names: 8, some: 3, todo: 10, prefixCount: 1_000, stillSays: 30,
  /** The words of one text that are looked up, one by one, to say which no entry has, and the shortest of them. */
  asked: 20, askedLetters: 3,
  /** Words longer than this lose a last "s" when a title is compared with the text beside it. */
  plural: 3,
  /** How much of a page may go to the headings of the other pages. */
  hint: 0.2,
  /** The end of an id that is enough to find it by. */
  idTail: 8,
  clip: { name: 60, title: 70, value: 80, reason: 100, headings: 120, text: 160, comment: 200, change: 300 },
} as const;

/** How the drivers share one database. Times are in milliseconds. */
export const DRIVER = {
  /** Writes that may share a commit, and how long one commit may gather them. */
  together: 64, gather: 20,
  /** Compiled statements kept for reuse. */
  statements: 500,
  /** How long to wait for a lock another process holds, and how the pauses between tries grow. */
  patience: 15_000, pause: 5, longestPause: 60,
  /** Tries at emptying the side file after an erasure, and the pause between them. */
  scrubs: 20, scrubPause: 50,
  /** Any number will do, as long as every akb-core uses the same one: writers on Postgres take turns on it. */
  lock: 4_150_322,
} as const;

/** The review screen on one's own machine: the bytes of the secret in its address, and what it answers in HTTP. */
export const SCREEN = { secret: 24, opened: 303, unknown: 401, forbidden: 403, tooLarge: 413 } as const;
