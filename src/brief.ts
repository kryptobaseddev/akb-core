import type { Change, Entry, Reported, Trace } from "./engine.ts";
import { Kernel } from "./kernel.ts";
import { isJson, textsIn, type CompiledKind, type Json, type JsonValue, type Schema } from "./schema.ts";
import { BRIEF, RANK, TOKENS } from "./limits.ts";
import { COMMON, DEFAULT_AUDIENCE, nameOf } from "./names.ts";
import { MIN_TIME, canonical, day, must, start } from "./util.ts";
import { alike, starts, strings } from "./view.ts";
export { day };

/**
 * Knowledge in as few words as a language model needs: plain text, one citation, and a mark only where something is
 * unusual. JSON repeats every field name and says a dozen things that are nearly always the same.
 */

/** About how many tokens a text costs, and how many of its characters fit into `budget`. */
function weigh(s: string, budget = Infinity): { tokens: number; fits: number } {
  let sum = 0, digits = 0, letter = false, fits = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i), digit = c > 47 && c < 58, upper = c > 64 && c < 91, plain = upper || (c > 96 && c < 123);
    if (digit) { if (digits % TOKENS.digits === 0) sum += 1; digits++; }
    else {
      sum += plain || c === 32 || c === 10 ? TOKENS.letter : c < 128 ? TOKENS.sign : c < 0x250 ? TOKENS.accented : c >= 0x400 && c < 0x530 ? TOKENS.cyrillic : TOKENS.other;
      if ((digits && c > 32) || (upper && letter)) sum += TOKENS.broken;
      digits = 0;
    }
    letter = plain;
    if (sum <= budget) fits = i + 1; else break;
  }
  return { tokens: Math.ceil(sum), fits };
}
export const cost = (s: string) => weigh(s).tokens;
/** The field that says it, for kinds that have one. It is shown without a label. */
const SAYS = ["answer", "statement", "value", "definition", "decision", "do", "text", "steps", "body", "summary"];
/** The field that names the question or subject, shown in place of a title. */
const ASKS = ["question", "when", "term", "topic", "goal"];
const words = (s: string) => (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map((w) => w.length > BRIEF.plural ? w.replace(/s$/, "") : w);
/** True when a title says nothing that the text beside it does not. */
const covered = (title: string, by: string) => { const has = new Set(words(by)); return words(title).every((w) => has.has(w)); };
export const clip = (s: string, n: number) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? `${start(t, n - 1).replace(/\s\S*$/, "")}…` : t; };

const plain = (v: JsonValue | undefined): string => typeof v === "string" ? v : Array.isArray(v) ? v.every((x) => typeof x !== "object") ? v.join("; ") : v.map((x) => JSON.stringify(x)).join("; ") : v && typeof v === "object" ? JSON.stringify(v) : String(v);
const main = (data: Json) => SAYS.find((f) => data[f] !== undefined);
/** The words that say what a question is about, in its own order. */
export const tellingOf = (text: string) => [...new Set(text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu))].filter((w) => w.length >= BRIEF.askedLetters && !/\p{N}/u.test(w) && !COMMON.has(w)).slice(0, BRIEF.asked);
/** Whether two words look like forms of one: they differ in their last two letters at most, or in what one of them has more. */
export const related = (a: string, b: string) => { const n = Math.min(a.length, b.length); let same = 0; while (same < n && a[same] === b[same]) same++; return a === b || same >= Math.max(BRIEF.askedLetters + 1, n - 2); };
export const amount = (d: Json) => String(d.display ?? (d.unit ? `${d.value} ${d.unit}` : d.value));

/** What there is to say of a version, in force or not. */
export type Said = Pick<Entry, "citation" | "space" | "key" | "title" | "audience" | "data"> & Partial<Pick<Entry, "citations" | "trust" | "marks" | "redirected_from">>;
/** What sets an entry apart from an ordinary one, in a few words. */
function marks(e: Said): string[] {
  return [
    ...(e.trust === "human" ? ["checked"] : []), ...(e.audience === DEFAULT_AUDIENCE ? [] : [e.audience]), ...((e.data).use === "verbatim" ? ["verbatim"] : []),
    ...(e.marks ?? []), ...(e.redirected_from ? [`replaces ${nameOf(e.space, e.redirected_from)}`] : []),
  ];
}
export const head = (e: Said) => `[${[(e.citations ?? [e.citation]).join(" + "), ...marks(e)].join(", ")}]`;

/** Everything an entry says. `long` shortens one long text; for a numbered list it gets the lines as well. */
export function say(e: Said, kind: CompiledKind, long: (text: string, field: string, lines?: string[]) => string = (t) => t): string {
  const data = e.data, hide = new Set([...kind.triggers, ...Object.keys(kind.relations), "phrasings", "use"]), out: string[] = [];
  const first = main(data), ask = ASKS.find((f) => typeof data[f] === "string" && f !== first);
  if (kind.inline && data.value !== undefined) { out.push(amount(data)); for (const f of ["value", "unit", "display"]) hide.add(f); }
  if (ask) hide.add(ask);
  // The short form of an answer that is shown in full adds nothing.
  if (data.answer !== undefined) hide.add("short_answer");
  const others = Object.entries(data).some(([f, v]) => f !== first && !hide.has(f) && v !== kind.fields[f]?.default);
  if (first && !out.length) {
    hide.add(first);
    const v = data[first], lines = Array.isArray(v) && v.length > 1 ? v.map((s, i) => `${i + 1}. ${plain(s)}`) : undefined, said = lines ? long(lines.join("\n"), first, lines) : long(plain(v), first);
    // Beside other fields it is named too, so that whoever edits the entry knows what goes where.
    out.push(others ? `${first}: ${said}` : said);
  }
  const rest = Object.entries(data).filter(([f, v]) => !hide.has(f) && v !== kind.fields[f]?.default).map(([f, v]) => `${f.replaceAll("_", " ")}: ${long(plain(v), f)}`);
  for (const [f, how] of Object.entries(kind.relations)) if (data[f]) rest.push(`${how === "requires" ? "rests on" : f.replaceAll("_", " ")}: ${textsIn(data[f]).join(", ")}`);
  const about = ask ? long(plain(data[ask]), ask) : e.title, body = [...out, ...rest].join("\n");
  return behind(head(e), tame(`${covered(about, `${e.key} ${body}`) ? "" : `${about.replace(/[.:]$/, "")}${/[?!]$/.test(about) ? "" : ":"} `}${body}`));
}
/**
 * Marks stand right behind the citation, in brackets, and entries write their own text. So text that starts with a bracket gets a colon
 * before it, and a line that reads like the head of an entry gets a backslash. Both cost a token, and only where they are needed. Spaces before a bracket, seen or unseen, hide nothing.
 */
export const tame = (text: string) => text.replace(/^((?:(?![\n\r\u2028\u2029])[\s\p{C}\p{DI}])*)\[(?=[^\]\s]+@\d)/gmu, "$1\\[");
const behind = (name: string, text: string) => `${name}${/^[\s\p{C}\p{DI}]*\[/u.test(text) ? ":" : ""} ${text}`;
/** What warns a reader, where no other marks are shown. */
const warned = (marks: string[] = []) => marks.length ? ` [${marks.join(", ")}]` : "";
/** One line that is enough to decide whether to read it. */
export function gist(e: Entry, kind: CompiledKind): string {
  const d = e.data, marked = `${e.citation}${warned(e.marks)}`;
  return kind.inline && d.value !== undefined ? behind(marked, clip(amount(d), BRIEF.clip.name)) : covered(e.title, e.key) ? marked : behind(marked, clip(e.title, BRIEF.clip.title));
}

/** Where a sentence ends. Not every script puts a space after it. */
const ENDS = /(?<=[.!?؟।۔])\s+|(?<=[。！？])|\n+/;
/** One part of a long text. `under` names all the headings it stands under, and `heads` holds the lines of those that start here. `glue` is what stood between it and the part before, where a cut fell inside a sentence. */
export type Part = { under: string; heads?: string; text: string; glue?: string };
/** Splits a text at its headings and paragraphs, and long paragraphs at sentences, into parts of `size` tokens. What has no sentences is cut at a space, or anywhere. */
export function split(text: string, size: number = BRIEF.piece): Part[] {
  const out: Part[] = [];
  let path: { level: number; title: string }[] = [], heads: string[] = [];
  const under = (list = path) => list.map((h) => h.title).join(" > ");
  // A heading with nothing under it, not even another heading, is text too, or it would be lost without a word.
  const alone = (level: number) => {
    if (heads.length && level <= (path.at(-1)?.level ?? 0)) { out.push({ under: under(path.slice(0, -heads.length)), text: heads.join("\n") }); heads = []; }
    path = path.filter((h) => h.level < level);
  };
  for (const block of text.split(/\n\s*\n|\n(?=#{1,6} )/)) {
    const [, level = "", line = "", under_ = ""] = /^(#{1,6}) ([^\n]*)\n?([\s\S]*)$/.exec(block.trim()) ?? [], title = level !== "" && line.length <= BRIEF.clip.headings ? line : undefined;
    if (level) alone(level.length);
    if (title) { path.push({ level: level.length, title }); heads.push(`${level} ${title}`); }
    const body = (title === undefined ? block : under_).trim();
    if (!body) continue;
    let held = "", glue: string | undefined;
    const done = () => { if (held.trim()) { out.push({ under: under(), ...(heads.length ? { heads: heads.join("\n") } : {}), text: held.trim(), ...(glue === undefined ? {} : { glue }) }); heads = []; } held = ""; glue = undefined; };
    for (let p of cost(body) <= size ? [body] : body.match(/[^\n]+?(?:[.!?؟।۔](?=\s)|[。！？]|\n|$)\s*/g) ?? [body]) {
      if (held && cost(held + p) > size) done();
      for (let { fits } = weigh(p, size); fits < p.trimEnd().length; { fits } = weigh(p, size)) {
        const space = p.lastIndexOf(" ", fits), at = space > fits / 2 ? space : start(p, fits).length || 2;
        held = p.slice(0, at); done();
        glue = at === space ? " " : ""; p = p.slice(at).trimStart();
      }
      held += p;
    }
    done();
  }
  alone(0);
  return out;
}
/** A text cut to a budget in tokens, saying so. */
export const cut = (t: string, budget: number) => cost(t) <= budget ? t : `${start(t, weigh(t, budget).fits)}… (${cost(t)} tokens in all)`;
/** Finds the parts of long texts that answer a question, with the same index that ranks entries. */
export class Passages {
  #kernel = new Kernel(); #held = new Map<string, { space: number; parts: Part[]; first: number }>(); #docs = 0;
  #index(text: string) {
    const had = this.#held.get(text);
    if (had && !this.#kernel.dead) return had;
    if (this.#docs > BRIEF.passages || this.#kernel.dead) { this.#kernel = new Kernel(); this.#held.clear(); this.#docs = 0; }
    const parts = split(text), space = this.#held.size, ids = this.#kernel.add(parts.map((p) => ({ audience: 0, space, kind: 0, head: p.under, body: p.text })));
    const made = { space, parts, first: ids[0] ?? 0 };
    this.#docs += parts.length; this.#held.set(text, made);
    return made;
  }
  /** The best parts for these wordings, in the order of the text, within a budget in tokens. */
  best(text: string, wordings: string[], budget: number): { text: string; whole: boolean } {
    if (cost(text) <= budget) return { text, whole: true };
    const { space, parts, first } = this.#index(text), score = new Map<number, number>();
    wordings.forEach((w, i) => { for (const h of this.#kernel.search(w, { audiences: [0], spaces: [space] }, BRIEF.passageHits)) { const p = must(parts[h.doc - first], "a passage"); score.set(h.doc - first, (score.get(h.doc - first) ?? 0) + h.score * (i ? RANK.also : 1) * (p.under && !p.heads ? BRIEF.passageLater : 1)); } });
    const ranked = [...score].sort((a, b) => b[1] - a[1] || a[0] - b[0]), top = ranked[0]?.[1] ?? 0, take = new Set<number>();
    let left = budget;
    // When no part answers, the start of the text says best what it is.
    for (const [i, s] of ranked.length ? ranked : parts.map((_, i) => [i, 0] as const)) { const p = must(parts[i], "a passage"), c = cost(p.under) + cost(p.text) + BRIEF.passageCost; if (take.size && c > left && !ranked.length) break; if (s < top * BRIEF.passageClose || (take.size && c > left)) continue; take.add(i); left -= c; }
    let under = "", last = -1;
    const out = [...take].sort((a, b) => a - b).map((i) => { const p = parts[i]!, title = p.under && p.under !== under ? `${p.under}: ` : "", next = i === last + 1, gap = next ? "" : "… ", between = last < 0 ? "" : next ? p.glue ?? "\n" : "\n"; under = p.under; last = i; return `${between}${gap}${title}${p.text}`; });
    return { text: `${out.join("")}${last < parts.length - 1 ? " …" : ""}`, whole: false };
  }
}

/** What differs between two versions, as briefly as it can be said. */
export function delta(before: Json, after: Json, kind: CompiledKind): string {
  const moved = kind.inline && before.value !== undefined && after.value !== undefined && amount(before) !== amount(after);
  const out = moved ? [`${amount(before)} → ${amount(after)}`] : [];
  for (const f of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[f] === undefined ? "" : plain(before[f]), b = after[f] === undefined ? "" : plain(after[f]);
    if (a === b || alike(a, b) || f === "phrasings" || kind.triggers.includes(f) || (moved && ["value", "unit", "display"].includes(f))) continue;
    const name = f.replaceAll("_", " ");
    if (!b) { out.push(`${name} removed`); continue; }
    if (a.length + b.length < BRIEF.clip.text) { out.push(a ? `${name}: ${a} → ${b}` : `${name}: ${b}`); continue; }
    // Of a long text, only the sentences that are new or gone.
    const said = (t: string) => t.split(ENDS).map((s) => s.trim()).filter(Boolean), old = new Set(said(a)), now = new Set(said(b));
    out.push(`${name}:${[...old].filter((s) => !now.has(s)).map((s) => `\n- ${s}`).join("")}${[...now].filter((s) => !old.has(s)).map((s) => `\n+ ${s}`).join("")}`);
  }
  return tame(out.join("; "));
}
/** A report as briefly as a mark. Only a gap, which has no name either, says more. */
export const reported = (r: Reported): string => r.key === null ? `gap ${r.what}: ${clip(r.note, BRIEF.clip.text)}` : `${r.name} ${r.what === "settled" ? "no longer " : ""}reported ${r.kind}`;
/** Whether it still says the same, and only a mark on it or a citation in it is new. */
export const marked = (c: Change) => c.what === "changed" && !!c.before && !!c.after && c.before.citation === c.after.citation && canonical(c.before.data) === canonical(c.after.data);
export function changed(c: Change, schema: Schema): string {
  const e = must(c.after ?? c.before, "an entry"), on = c.from ? day(c.from) : "", kind = schema.kind(e.kind), body = (x: Entry) => clip(kind.inline ? amount(x.data) : `${x.title}: ${strings((x.data)[main(x.data) ?? ""]).join(" ")}`, BRIEF.clip.text);
  // When it starts is in the line already.
  const name = `${e.citation}${warned(e.marks?.filter((m) => !c.from || m !== starts(c.from)))}`;
  if (c.what === "new") return `+ ${behind(name, body(e))}`;
  if (c.what === "ended") return `- ${e.citation} no longer applies (was ${body(e)})`;
  if (!c.after) return `- ${e.citation} no longer applies from ${on} (${body(e)})`;
  if (c.what === "scheduled" && c.before?.citation === e.citation) return `${name} stays after ${on}: ${body(e)}`;
  const diff = c.before ? cut(delta(c.before.data, c.after.data, kind), BRIEF.find) : body(e);
  const what = diff || (c.before!.title !== e.title ? `title: ${e.title}` : "details changed");
  return c.what === "scheduled" ? `${name}${c.from === MIN_TIME ? "" : ` from ${on}`}: ${what}` : `~ ${behind(name, what)}`;
}
/** What is new about an entry that still says the same: its marks as they are now, or else what it cites. */
export function news(before: Entry, after: Entry): string {
  const was = marks(before), is = marks(after), gone = was.filter((m) => !is.includes(m)), more = is.filter((m) => !was.includes(m));
  if (!gone.length && !more.length) return `Now rests on ${after.citations.slice(1).join(" + ")}`;
  return more.length || after.marks ? `Now [${[...more.filter((m) => !after.marks?.includes(m)), ...after.marks ?? []].join(", ")}]` : `No longer [${gone.join(", ")}]`;
}
/** Where it comes from, in one or two lines. */
export function origin(t: Trace): string {
  const by = t.author ? ` by ${t.author}` : "", last = t.confirmed.at(-1);
  return [t.sources?.length ? `from ${t.sources.map((s) => `${s.type}:${clip(s.ref, BRIEF.clip.value)}${s.quote ? ` "${clip(s.quote, BRIEF.clip.headings)}"` : ""}`).join(", ")}` : t.sources ? "no source given" : "", `written ${day(t.at)}${by}${t.approved_by.length ? `, approved by ${t.approved_by.join(", ")}` : ""}`,
    ...t.reports.map((r) => `reported ${r.kind} ${day(r.at)}${r.by && ` by ${r.by}`}, not verified${r.note && `: "${clip(r.note, BRIEF.clip.change)}"`}`),
    last ? `confirmed ${t.confirmed.length > 1 ? `${t.confirmed.length} times, last ` : ""}${day(last.at)}${last.by ? ` by ${last.by}` : ""}` : ""].filter(Boolean).join("; ");
}
/** A kind as one line: its fields, with * on those it needs. */
export function shape(k: CompiledKind, types = false): string {
  const type = (d: Json): string => d.enum ? [d.enum].flat().join("|") : d["x-akb-trigger"] ? "[{files,commands,errors,labels}]" : d.type === "array" ? `[${type(isJson(d.items) ? d.items : {})}]` : Array.isArray(d.type) ? d.type.join("|") : String(d.type ?? "any");
  return `${k.name}: ${Object.entries(k.fields).filter(([f]) => f !== "phrasings").map(([f, d]) => `${f}${k.required.includes(f) ? "*" : ""}${types ? ` ${type(d)}` : ""}`).join(", ")}${types && k.description ? `. ${k.description}` : ""}`;
}
