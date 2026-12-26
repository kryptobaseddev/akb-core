import { z } from "zod";
import { LABEL_TELLS, MOST, SITUATION } from "./limits.ts";
import { isJson, textsIn, type JsonValue } from "./schema.ts";

/** What someone is doing right now, for finding entries that say when they apply. */
export type Situation = {
  /** The task in a few words. */
  task?: string;
  /** Paths inside the project, as in "src/engine.ts". */
  files?: string[];
  /** Command lines run or about to be run. */
  commands?: string[];
  /** Error codes or names, exactly as they appear. */
  errors?: string[];
  /** Any other marks the host uses, such as "ci", "stage:release" or "role:reviewer". */
  labels?: string[];
};
const few = (n: number, each: number) => z.array(z.string().max(each)).max(n).optional();
/** A situation as a host or a file gives it. */
export const SituationShape = z.strictObject({ task: z.string().max(MOST.question).optional(), files: few(MOST.files, MOST.path), commands: few(MOST.commands, MOST.command), errors: few(MOST.errors, MOST.label), labels: few(MOST.labels, MOST.label) });
/** One way an entry can apply. Every part named must match; within a part, any one value is enough. */
export type Trigger = { files?: string[]; commands?: string[]; errors?: string[]; labels?: string[] };
const PARTS = ["files", "commands", "errors", "labels"] as const;
type Part = (typeof PARTS)[number];
/** The triggers a field holds. An old version may hold something else, from before its schema marked the field. */
export const triggersIn = (v: JsonValue | undefined): Trigger[] => Array.isArray(v) ? v.filter(isJson).map((t): Trigger => Object.fromEntries(PARTS.filter((p) => t[p] !== undefined).map((p) => [p, textsIn(t[p])]))) : [];

const patterns = (description: string, more: object = {}) => ({ type: "array", minItems: 1, maxItems: MOST.patterns, description, items: { type: "string", minLength: 1, maxLength: MOST.pattern, ...more } });
/** The shape of a field marked `x-akb-trigger`. */
export const TRIGGER_FIELD = {
  type: "array", maxItems: MOST.triggers,
  description: "When this applies. Any one of these is enough; inside one, every part given must match",
  items: { type: "object", minProperties: 1, additionalProperties: false, properties: {
    files: patterns("Paths inside the project. * stays within a folder, ** crosses folders, and a name without a slash matches anywhere", { pattern: "^(?=.*[\\p{L}\\p{N}])[^{}]*$" }),
    commands: patterns("Words that appear together in a command, such as 'gh pr merge'", { pattern: "\\S" }),
    errors: patterns("Exact error codes"),
    labels: patterns("Exact labels. Weak on their own"),
  } },
};

/** Matches with * (any run) by stepping back to the last star only, so no pattern can make it slow. */
function wild<T>(p: ArrayLike<T>, s: ArrayLike<T>, star: T, same: (p: T, s: T) => boolean): boolean {
  let i = 0, j = 0, at = -1, from = 0;
  while (j < s.length) {
    if (i < p.length && p[i] === star) { at = i++; from = j; }
    else if (i < p.length && same(p[i]!, s[j]!)) { i++; j++; }
    else if (at >= 0) { i = at + 1; j = ++from; }
    else return false;
  }
  while (i < p.length && p[i] === star) i++;
  return i === p.length;
}
const plainPath = (p: string) => p.replaceAll("\\", "/").replace(/^(\.?\/)+/, "");
const inFolder = (p: string, s: string) => p === s || (/[*?]/.test(p) && wild(p, s, "*", (a, b) => a === "?" || a === b));
/** Does a path fit a pattern? Like .gitignore: a pattern without a slash matches a name in any folder, and one ending in a slash all below it. */
export function fits(pattern: string, path: string): boolean {
  const own = pattern.replaceAll("\\", "/"), parts = plainPath(own).split("/");
  if (parts.length > 1 && parts.at(-1) === "") parts[parts.length - 1] = "**";
  if (!own.includes("/")) parts.unshift("**");
  return wild(parts, plainPath(path).split("/"), "**", inFolder);
}
const inWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}_-]/u.test(c);
const tight = (s: string) => s.trim().replace(/\s+/g, " ");
/** The folder a pattern can only match inside, or the whole path when it has no wildcard. */
function rootOf(pattern: string): string {
  const own = pattern.replaceAll("\\", "/");
  if (!own.includes("/")) return "";
  const parts = plainPath(own).split("/"), stop = parts.findIndex((p) => !p || /[*?]/.test(p));
  return (stop < 0 ? parts : parts.slice(0, stop)).join("/");
}
const upward = (path: string) => { const parts = plainPath(path).split("/"); return ["", ...parts.map((_, i) => parts.slice(0, i + 1).join("/"))]; };
const WORD = /[\p{L}\p{N}_-]+/gu;
/** Is this in the command as whole words? "npm publish" is not in "pnpm publish". */
export function within(pattern: string, command: string): boolean {
  for (let i = command.indexOf(pattern); i >= 0; i = command.indexOf(pattern, i + 1))
    if (!(inWord(pattern[0]) && inWord(command[i - 1])) && !(inWord(pattern.at(-1)) && inWord(command[i + pattern.length]))) return true;
  return false;
}

/** A trigger that fires for one entry says more than one that fires for fifty. */
const telling = (n: number) => 1 / (1 + Math.log(n) / 2);
/** Everything a situation says, as one line to search with. Long commands are cut, since their first words say what they do. */
export const wordsOf = (s: Situation): string => [s.task ?? "", ...(s.errors ?? []), ...(s.labels ?? []), ...(s.commands ?? []).map((c) => c.slice(0, SITUATION.command)), ...(s.files ?? [])].join(" ").slice(0, SITUATION.all).trim();

/** Patterns by something their match must contain, so that most are never tried. */
class Shelf {
  #at = new Map<string, Set<string>>(); #mark: (pattern: string) => string;
  constructor(mark: (pattern: string) => string) { this.#mark = mark; }
  add(p: string) { const m = this.#mark(p), s = this.#at.get(m); if (s) s.add(p); else this.#at.set(m, new Set([p])); }
  remove(p: string) { const m = this.#mark(p), s = this.#at.get(m); if (s?.delete(p) && !s.size) this.#at.delete(m); }
  under(marks: Iterable<string>): string[] { return [...new Set(marks)].flatMap((m) => [...this.#at.get(m) ?? []]); }
}
const none = () => new Map<string, Set<string>>();
/** Which versions ask to be shown when. */
export class Triggers {
  #of = new Map<string, Trigger[]>();
  #by: Record<Part, Map<string, Set<string>>> = { files: none(), commands: none(), errors: none(), labels: none() };
  #shelves: { [P in Part]?: Shelf } = { files: new Shelf(rootOf), commands: new Shelf((p) => p.match(WORD)?.[0] ?? "") };

  add(rev: string, list: Trigger[]) {
    const own = list.map((t) => t.commands ? { ...t, commands: t.commands.map(tight) } : t);
    this.#of.set(rev, own);
    for (const t of own) for (const part of PARTS) for (const p of t[part] ?? []) {
      const at = this.#by[part].get(p);
      if (at) at.add(rev); else { this.#by[part].set(p, new Set([rev])); this.#shelves[part]?.add(p); }
    }
  }
  remove(rev: string) {
    for (const t of this.#of.get(rev) ?? []) for (const part of PARTS) for (const p of t[part] ?? []) {
      const at = this.#by[part].get(p);
      if (at?.delete(rev) && !at.size) { this.#by[part].delete(p); this.#shelves[part]?.remove(p); }
    }
    this.#of.delete(rev);
  }
  /** Versions whose trigger fits, how much that says (about 0 to 3), and what fitted. `may` leaves out what the caller may not see, before anything is counted. */
  match(s: Situation, may: (rev: string) => boolean): Map<string, { weight: number; matched: string[] }> {
    const hit = { files: new Set<string>(), commands: new Set<string>(), errors: new Set<string>(), labels: new Set<string>() }, revs = new Set<string>();
    if (!this.#of.size) return new Map<string, { weight: number; matched: string[] }>();
    const commands = (s.commands ?? []).map(tight);
    const look = (part: Part, found: Iterable<string>) => { for (const p of found) { const at = this.#by[part].get(p); if (at && !hit[part].has(p)) { hit[part].add(p); for (const r of at) revs.add(r); } } };
    for (const f of s.files ?? []) look("files", this.#shelves.files!.under(upward(f)).filter((p) => fits(p, f)));
    for (const c of commands) look("commands", this.#shelves.commands!.under(["", ...c.match(WORD) ?? []]).filter((p) => within(p, c)));
    look("errors", s.errors ?? []); look("labels", s.labels ?? []);
    const fired = new Map<string, Map<Part, string[]>>(), shown = { files: 0, commands: 0, errors: 0, labels: 0 };
    for (const r of revs) {
      if (!may(r)) continue;
      const why = new Map<Part, string[]>();
      for (const t of this.#of.get(r)!) {
        const parts = PARTS.filter((p) => t[p]);
        if (parts.every((p) => t[p]!.some((x) => hit[p].has(x)))) for (const p of parts) why.set(p, [...why.get(p) ?? [], ...t[p]!.filter((x) => hit[p].has(x))]);
      }
      if (why.size) { fired.set(r, why); for (const p of why.keys()) shown[p]++; }
    }
    return new Map([...fired].map(([r, why]) => [r, {
      weight: [...why.keys()].reduce((sum, p) => sum + telling(shown[p]) * (p === "labels" ? LABEL_TELLS : 1), 0),
      matched: [...why].flatMap(([p, list]) => [...new Set(list)].map((x) => `${p.replace(/s$/, "")} ${x}`)),
    }]));
  }
}
