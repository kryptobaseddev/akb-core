import { amount, changed, clip, cost, cut, day, delta, gist, head, marked, news, origin, reported, say, shape, split, tame } from "./brief.ts";
import type { Actor, Akb, ContentOp, Entry, Evidence, Loose, ReadOptions, Sending, Sent, Submission, SubmitResult } from "./engine.ts";
import { versionIn } from "./kernel.ts";
import { JsonObject, checked, isJson, textsIn, type CompiledKind, type Json, type JsonValue } from "./schema.ts";
import type { Situation, Trigger } from "./triggers.ts";
import { AkbError, allOf, canonical, dated, keysOf, must, readJson, sha256, spaceOf, tidy, toTime, uuidv7 } from "./util.ts";
import { BRIEF, HASH_LETTERS, HEX, LEARN_TRIES, MOST, PAGE, PARTS, UNUSED_DAYS, count } from "./limits.ts";
import { DEFAULT_AUDIENCE, EVIDENCE, KEY, MAIN, REF, UNSEEN, around, cite, group, inside, keyOf, named, nameOf, typeOf, type EvidenceType } from "./names.ts";
import { View, alike, mapStrings, refsIn, strings, type Ahead } from "./view.ts";

export type Learned = SubmitResult & {
  key: string;
  /** What the entry said before, so an agent sees what it replaced. Null when the entry is new. */
  previous: { citation: string; title: string; data: Json } | null;
  /** True when the entry already said this. It was confirmed instead of rewritten. */
  unchanged: boolean;
  /** When what was learned applies, and whether what stood before comes back after that. */
  from: string | null; until: string | null; temporary: boolean;
  /** Who can read it, or could once it is approved. */
  audience: string;
  /** The versions that gave way to it, for all or part of their time. Look here for work of others that was overwritten. */
  replaced: string[];
  /** Said when text gave way that this session did not show: that it did, and what a version said that `previous` does not hold. It may have been read some other way, so it is not called unread. */
  note?: string;
};
export type Learn = {
  key: string;
  /** The value of a fact. For other kinds, use `data`. */
  value?: string | number | boolean; unit?: string;
  kind?: string; data?: Loose; title?: string;
  /** Other ways people ask for this. Added to the ones the entry already has. */
  phrasings?: string[];
  /** Where this comes from: a document reference, or full evidence. */
  source?: string | Evidence | Evidence[];
  reason?: string; space?: string; audience?: string; tags?: string[]; pinned?: boolean;
  valid?: { from?: string; to?: string }; distinct_from?: string[]; run?: string;
};

/** One change, as an agent puts it. The key says what is meant: `returns.window` states something new, `returns.window@3` builds on revision 3. */
export type Write = {
  /** Left out, `data` is kept in the caller's own memory. */
  key?: string;
  kind?: string; title?: string; value?: string | number | boolean; unit?: string; data?: Json;
  audience?: string; tags?: string[]; space?: string; pinned?: boolean;
  /** Items to add to lists it has, such as `{ exceptions: ["…"] }`. Several callers can add at once without a conflict. */
  add?: Record<string, JsonValue[]>;
  /** Other ways someone would ask for this. Added to those it has. */
  asked_as?: string[];
  /** When it applies. */
  from?: string; to?: string;
  /** Entries this takes over from, as key@rev. */
  replaces?: string[];
  /** Keys that read alike and are about something else. */
  distinct_from?: string[];
  /** Go back to what an earlier revision said. */
  restore?: number;
  /** It no longer applies and nothing replaces it. */
  end?: boolean;
  /** The old text was wrong all along, not just out of date. */
  correct?: boolean;
  /** Edit the temporary version, not the standing one. */
  temporary?: boolean;
};
/** A change set worked out here, whose kinds are known only as the schema has them. */
type Sub = Omit<Submission, "ops"> & { ops: ContentOp[]; /** Its key holds letters that stand for signs a key cannot spell. */ spelled?: boolean; /** What the caller sent, for telling a repeat from another change under the same idempotency_key. */ sent?: string };
type Named = Write & { key: string; space: string; rev: number | undefined };
/** As much of a version as an edit is compared with, whether it is in force or past. */
type Version = Pick<Entry, "citation" | "rev" | "kind" | "title" | "audience" | "tags" | "pinned" | "data" | "override" | "flagged">;
type Planned = { op: ContentOp; /** The version it edits, and whether that was over. */ was?: Version; over?: boolean; /** The versions an end takes away, in words. */ ends?: string[]; /** Did the caller know all of what it builds on? */ read: boolean; /** When it applies, if it takes the place of others then. */ spans?: Span[]; /** Without dates it gives way to one that has them. */ yields?: boolean };
/** A version that an edit could bring back, and the time it was for. */
type Over = { v: Version; from: string | null; to: string | null };
/** Why a change is refused: what the version it should build on says, and the reason with that and without. */
type Why = { says: string; full: (way: string) => string; brief: string };
type Span = [from: string, to: string | undefined];
/** Why one change cannot be made as it is, and how it may be sent after that, for finding what else stands in its way. */
type Clash = { key: string; why: string; then?: Named };
type Note = { what: Json & Memory; space: string; tags: string[] | undefined; /** All that was said on it. */ sent: JsonValue[] };
/** What an entry has beside its data. */
const ABOUT = ["title", "audience", "tags", "pinned"] as const;
/** Said of a change where the caller has only a mark. */
const UNTOLD = "a part you cannot see";
/** Said of a part after the last, instead of the last one again. */
const NO_MORE = "nothing more.";
export type Asked = { text: string; citations: string[]; head: number };

/** A knowledge base as one caller sees it. The caller is fixed by the host; nothing here can change it. */
export class AkbAgent<K extends object> {
  readonly kb: Akb<K>; readonly actor: Actor;
  /** The revision of each entry this caller was last shown, so a change without one builds on what it read. Kept while this object lives. */
  #seen = new Map<string, number>();
  /** Entries this caller knows have ended, so that writing to one brings it back on purpose. */
  #ended = new Set<string>();
  /** Versions this caller was shown whole, or was told that its change would replace. Only those may be replaced. */
  #shown = new Set<string>();
  constructor(kb: Akb<K>, actor: Actor) { this.kb = kb; this.actor = actor; }
  #saw(e: { space: string; key: string; rev: number }) { const id = nameOf(e.space, e.key); this.#seen.set(id, e.rev); this.#ended.delete(id); this.#shown.add(cite(e.space, e.key, e.rev)); }
  /** Where a fact embedded in this space is looked for, as far as the caller has access. */
  #near(space: string) { return around(space).filter((s) => this.kb._may(this.actor, s)); }
  /** An entry of whatever kind it turns out to be. */
  #get(key: string, opts?: ReadOptions) { return this.kb._get(this.actor, key, opts); }

  get<N extends keyof K & string>(key: string, opts?: ReadOptions & { kind?: N }): Promise<Entry<K[N]> | null> { return this.kb.get(this.actor, key, opts); }
  search(query: string, opts?: Parameters<Akb<K>["search"]>[2]) { return this.kb.search(this.actor, query, opts); }
  list(opts?: Parameters<Akb<K>["list"]>[1]) { return this.kb.list(this.actor, opts); }
  history(key: string, opts?: { space?: string; known?: number | string }) { return this.kb.history(this.actor, key, opts); }
  submit(sub: Submission<K>) { return this.kb.submit(this.actor, sub); }
  /** Files change sets worked out here, all or none. The engine checks each against its kind. */
  async #send(subs: Sub[], /** Only to find problems, but for these keys, which have theirs already. */ trial?: string[]): Promise<SubmitResult[]> {
    try { return await this.kb._submitAll(this.actor, subs.map(({ spelled: _, ...sub }) => sub), {}, trial); }
    catch (e) {
      // "C" and "C++" read alike because only their signs differ. The topics as written say they are two things.
      const rivals = e instanceof AkbError ? (e.all ?? [e]).filter((x) => x.code === "COMPETING").map(alikeIn) : [], marked = new RegExp(`-[a-p]{${HASH_LETTERS}}$`);
      const fits = (s: Sub, like: ReturnType<typeof alikeIn>) => like.length > 0 && like.every((h) => s.ops.some((o) => nameIn(o) === h.wrote) && (s.spelled || (s.spelled === false && keyOf(h.existing).replace(marked, "") === keyOf(h.wrote))));
      const sub = subs.find((s) => rivals.some((like) => fits(s, like))), like = sub && rivals.find((l) => fits(sub, l));
      if (!sub || !like) throw e;
      const others = like.map((h) => keyOf(h.existing));
      return this.#send(subs.map((s) => s === sub ? { ...s, spelled: undefined, ops: s.ops.map((o) => o.op === "create" || o.op === "update" ? { ...o, distinct_from: others } : o) } : s), trial);
    }
  }
  check(citations: string[], reference: string, at?: string) { return this.kb.check(this.actor, { citations, reference, at }); }
  signal(s: Parameters<Akb<K>["signal"]>[1]) { return this.kb.signal(this.actor, s); }
  worklist() { return this.kb.worklist(this.actor); }
  /** Prompt-ready knowledge for a question, for what the caller is doing, or both. */
  context(query?: string, opts?: { also?: string[]; budget?: number; maxBytes?: number; omissionOffset?: number; spaceFirst?: boolean; at?: string; spaces?: string[]; situation?: Situation }) { return this.kb.context(this.actor, { ...opts, query }); }

  /** Visible matches and editable field names for the exact revisions in the answer. */
  async editContext(question: string) {
    const { text, citations } = await this.ask(question, { budget: BRIEF.edit });
    const fields = [];
    for (const citation of citations) {
      const n = named(citation);
      if (!n) continue;
      const e = await this.#get(n.key, { spaces: [n.space] });
      if (e?.citation !== citation) continue;
      fields.push(e.kind === "fact" ? { key: citation, value: e.data.value, unit: e.data.unit }
        : { key: citation, kind: e.kind, dataFields: Object.keys(e.data), appendFields: Object.keys(e.data).filter(k => Array.isArray(e.data[k])) });
    }
    return fields.length ? text + "\nCurrent fields: " + JSON.stringify(fields) : text;
  }

  // ---------------------------------------------------------------- in few words
  /**
   * The answer to a question as short text: the few entries that match closely, only the parts of long ones that matter, and the
   * others by name. Must-know entries come first. Every part starts with the citation to use.
   */
  async ask(query = "", opts: { also?: string[]; situation?: Situation; at?: string; spaces?: string[]; kind?: string; budget?: number; /** 2 and up name the weaker matches. */ part?: number } = {}): Promise<Asked> {
    const { budget = BRIEF.ask, part: asked, ...how } = opts, part = count(asked, PARTS), { list, head, more: weaker, missing } = await this.kb._found(this.actor, { ...how, query, limit: BRIEF.matches, part });
    const wordings = [query, ...opts.also ?? [], opts.situation?.task ?? ""].filter(Boolean), out: string[] = [], more: string[] = [], citations = new Set<string>();
    let left = budget, full = 0;
    for (const { entry: e, ahead, why, score } of list) {
      const kind = this.kb.schema.kind(e.kind), named = () => gist(e, kind);
      let whole = !opts.at;
      if (why === "match" && (part > 1 || full >= BRIEF.full || score < BRIEF.close)) { more.push(named()); continue; }
      const said = say(e, kind, (t, field, lines) => {
        // A list is only of use in order, so it is given from its start.
        if (lines) { const most = Math.max(left, BRIEF.passage); if (cost(t) <= most) return t; let n = 1; whole = false; while (cost(lines.slice(0, n + 1).join("\n")) <= most) n++; return `${cut(lines.slice(0, n).join("\n"), most)}\n(${field} 1 to ${n} of ${lines.length}; read ${nameOf(e.space, e.key)} for the rest)`; }
        const p = this.kb._passages.best(t, wordings, why === "basis" ? BRIEF.basis : BRIEF.passage); whole &&= p.whole; return p.whole ? t : `${p.text} (${cost(t)} tokens in all)`;
      }), soon = this.#coming(e, ahead, whole), text = [said, ...soon.lines].join("\n");
      if (cost(text) > left && full) { more.push(named()); continue; }
      // Only what was shown whole, as it stands today, counts as read.
      if (whole) { this.#saw(e); for (const c of soon.whole) this.#shown.add(c); }
      if (why === "match") full++;
      left -= cost(text); out.push(text); for (const c of e.citations) citations.add(c);
    }
    if (list.length && missing.length) out.push(`Nothing in force mentions: ${missing.slice(0, BRIEF.some).join(", ")}. If nothing here answers you, report it: akb_more report, problem gap.`);
    if (more.length) {
      // Eight matches can hide that there are thirty of a kind, so say where the rest are.
      const near = new Map<string, number>();
      for (const { entry: e } of list) { const p = e.key.split(".")[0]!; if (e.space === MAIN && p !== e.key) near.set(p, (near.get(p) ?? 0) + 1); }
      const [p, n] = [...near].sort((a, b) => b[1] - a[1])[0] ?? ["", 0], all = n > BRIEF.some ? (await this.kb.list(this.actor, { prefix: p, limit: BRIEF.prefixCount })).length : 0;
      out.push(`Also: ${more.join("; ")}${weaker && !missing.length ? `; part ${part + 1} has more` : ""}${all > n ? `. Read ${p}.* to list all ${all}${all === BRIEF.prefixCount ? "+" : ""}` : ""}`);
    }
    if (!list.length) out.push(part > 1 ? "Nothing more." : query || opts.situation ? "Nothing found." : "No must-know entries. Ask a question, or read * for a map.");
    out.push(`#${head}`);
    return { text: out.join("\n"), citations: [...citations], head };
  }
  /** What will be found instead of `e` on later days, a line each, and the versions told in full there: only what differs is said, so that takes a caller who has all of `e`. Costs nothing where nothing is to come. */
  #coming(e: Entry | null, ahead: Ahead[], known = true): { lines: string[]; whole: string[] } {
    const lines: string[] = [], whole: string[] = [];
    let gap = !e;
    for (const [i, { from, entry: x }] of ahead.entries()) {
      const back = x?.citation === e?.citation, next = ahead[i + 1]?.from;
      // That the version of today comes back after another is said by when that one ends.
      if (x && (!back || gap)) {
        if (lines.length === BRIEF.some) { lines.push(`More changes from ${day(from)}; read ${nameOf(x.space, x.key)} at a later date.`); break; }
        const kind = this.kb.schema.kind(x.kind), says = back ? "as now" : e?.kind === x.kind ? flat(this.#between(e, x, kind, UNTOLD)) : textOf(x, kind), short = cost(says) <= BRIEF.passage, full = short && (known || e?.kind !== x.kind) && !says.includes(UNTOLD);
        lines.push(`From ${day(from)}${next ? ` until ${day(next)}` : ""}${full && !back ? ` ${x.citation}` : ""}: ${short ? says : `${clip(says, BRIEF.clip.text)} (read ${nameOf(x.space, x.key)} at ${dated(from)})`}`);
        if (full && !back) whole.push(x.citation);
      }
      gap = !x;
    }
    return { lines, whole };
  }
  /**
   * Read entries by name. `key` gives all it says; `key@3` only whether 3 still stands, or what changed since; `returns.*` lists
   * what is under a name and `*` maps everything.
   */
  async read(names: string[], opts: { find?: string; part?: number; why?: boolean; at?: string; known?: number | string; spaces?: string[]; reference?: string; budget?: number } = {}): Promise<string> {
    const { find, part: asked, why, reference, budget = BRIEF.read, ...when } = opts, part = count(asked, PARTS), out: string[] = [], same: string[] = [], used: string[] = [], beside = new Set(names.map((x) => { const n = named(x); return n?.rev === undefined ? x : cite(n.space, n.key, n.rev); }));
    for (const name of new Set(names)) {
      const many = group(name);
      if (many) { out.push(await this.#under(name, many.prefix, { ...when, ...(many.space ? { spaces: [many.space] } : {}) }, part)); continue; }
      const n = named(name);
      if (!n || !KEY.test(n.key) || !this.kb.schema.hasSpace(n.space)) { out.push(`"${clip(name, BRIEF.clip.name)}" is not a key. Ask for it in words. Sources are only named here, not stored.`); continue; }
      // A citation means the entry it was printed for, wherever this caller looks first. A name alone is looked for in all their spaces.
      const { key, rev } = n, space = n.given || (rev !== undefined && this.kb._may(this.actor, MAIN)) ? n.space : undefined, where = { ...when, ...(space ? { spaces: [space] } : {}) }, today = !when.at && when.known === undefined, { entry: read, ahead } = await this.kb._look(this.actor, key, { ...where, ahead: today });
      if (rev !== undefined) used.push(name);
      if (!read) {
        const { lines, whole } = this.#coming(null, ahead), first = ahead.find((a) => a.entry)?.entry;
        if (first && whole.includes(first.citation)) this.#saw(first);
        for (const c of whole) this.#shown.add(c);
        if (rev !== undefined && today && !first) this.#ended.add(nameOf(space ?? n.space, key));
        const ended = first ? undefined : await this.kb._endedAt(this.actor, key, where);
        out.push(first ? `${name}: nothing applies today.\n${lines.join("\n")}` : rev !== undefined ? `${name} no longer applies${ended ? ` since ${day(ended)}` : ""} and nothing replaced it.` : ended ? `${name} ended on ${day(ended)}, and nothing has applied under that name since.` : `${name}: nothing by that name.`); continue;
      }
      // A name with a number stands only if it still reads as it did. What it shows of others may have changed while it did not.
      const cited = rev === read.rev && key === read.key && n.space === read.space, { entry: e, moved } = cited && when.known === undefined ? await this.kb._moved(this.actor, read, beside, when.at) : { entry: read, moved: [] };
      const kind = this.kb.schema.kind(e.kind), embeds = e.citations.length > 1 || !!e.unresolved;
      let whole = when.known === undefined;
      if (cited && !why && !find && !moved.length && !(embeds && when.known !== undefined)) {
        const soon = this.#coming(e, ahead);
        if (e.marks || soon.lines.length) out.push([`${name} still stands${e.marks ? `, but: ${e.marks.join(", ")}` : "."}`, ...soon.lines].join("\n")); else same.push(name);
        for (const c of soon.whole) this.#shown.add(c);
        continue;
      }
      let pieces = 1;
      const long = (t: string, field: string, lines?: string[]) => {
        if (find) { const p = this.kb._passages.best(t, [find], Math.min(budget, BRIEF.find)); whole &&= p.whole; return p.whole ? t : `${p.text} (${cost(t)} tokens in all)`; }
        if (cost(t) <= budget) return t;
        whole = false;
        // Whole parts, in order, with the headings of the rest so the reader can choose.
        const parts = lines ? lines.flatMap((l) => split(l, budget)) : split(t), beside = parts.some((p) => p.heads) ? budget * BRIEF.hint : 0;
        const pages: string[] = [""], tops: string[][] = [[]];
        for (const p of parts) { const s = `${p.heads ? `${p.heads}\n` : ""}${p.text}`; if (pages.at(-1) && cost(`${pages.at(-1)}${s}`) > budget - beside) { pages.push(""); tops.push([]); } if (p.heads) tops.at(-1)?.push(p.heads.replace(/^#+ /gm, "")); pages[pages.length - 1] += `${pages.at(-1) ? p.glue ?? (lines ? "\n" : "\n\n") : ""}${s}`; }
        pieces = Math.max(pieces, pages.length);
        const n = Math.min(part, pages.length), all = tops.map((x, i) => i + 1 === n || !x.length ? "" : `${i + 1}: ${clip(x.join(", "), BRIEF.clip.headings)}`);
        // What comes next first, then what came before, for as long as there is room.
        const rest: string[] = []; let room = beside;
        for (const h of [...all.slice(n), ...all.slice(0, n)]) if (h) { room -= cost(h) + 1; if (room < 0) { if (rest.length) rest.push("…"); break; } rest.push(h); }
        return `${pages[n - 1]}\n(${field}, part ${n} of ${pages.length}; use part or find for the rest${rest.length ? `. ${rest.join("; ")}` : ""})`;
      };
      const was = rev !== undefined && !cited ? (await this.kb.history(this.actor, key, { space: space ?? e.space })).find((r) => r.rev === rev) : undefined;
      const now = was && was.kind === e.kind && !e.redirected_from ? await this.#get(key, { ...where, raw: true }) : undefined, diff = was && now ? delta(was.data, now.data, kind) : "";
      // The difference alone would not say what the facts in it have become.
      const less = !!diff && cost(diff) < cost(say(e, kind)) && !why && !embeds;
      const text = less ? `${head(e)} changed since ${name}: ${cut(diff, budget)}` : `${say(e, kind, long)}${was && diff ? `\nchanged since ${name}: ${cut(diff, BRIEF.find)}` : ""}`, past = why ? await this.#past(e, kind, part, when) : undefined;
      // The first part held all of it. A difference that was cut has no parts, and neither has what was found.
      if (part > 1 && pieces === 1 && !find && !past?.goes && !(less && cost(diff) > budget)) { out.push(`${name}: ${NO_MORE}`); continue; }
      out.push(text);
      const soon = this.#coming(e, ahead, less ? cost(diff) <= budget : whole);
      out.push(...soon.lines);
      // What changed since a version the caller was shown is all it had yet to see, if it is given in full.
      if (less ? cost(diff) <= budget && this.#seen.get(nameOf(e.space, e.key)) === rev && today : whole && !when.at) { this.#saw(e); for (const c of soon.whole) this.#shown.add(c); }
      // What another day shows is read as well, and so is that nothing holds now or later.
      else if (whole && !less) { this.#shown.add(e.citation); if (!(await this.kb._versions(this.actor, e.space, e.key)).live.length) this.#ended.add(nameOf(e.space, key)); }
      if (moved.length) out.push(tame(`changed in it: ${cut(moved.map((m) => `${m.cited ?? m.name} ${m.was ?? "nothing"} → ${m.now ?? "nothing"}`).join("; "), BRIEF.find)}`));
      if (past) out.push(...past.lines);
    }
    if (same.length) out.unshift(`Still current: ${same.length === names.length && same.length > BRIEF.some ? `all ${same.length}` : same.join(", ")}.`);
    if (reference && used.length) await this.kb.check(this.actor, { citations: used, reference, at: opts.at });
    return out.join("\n");
  }
  /** Where an entry comes from and what it said before, and whether its history goes as far as this part. */
  async #past(e: Entry, kind: CompiledKind, part: number, when: ReadOptions): Promise<{ lines: string[]; goes: boolean }> {
    const t = await this.kb.trace(this.actor, e.key, { at: when.at, known: when.known, spaces: [e.space] }), past = await this.kb.history(this.actor, e.key, { space: e.space, known: when.known }), out: string[] = [];
    if (t) { out.push(origin(t)); if (t.used_by.length) out.push(`used by: ${t.used_by.join(", ")}`); }
    const { from, to, rest, over } = paged(past.length, BRIEF.past, part);
    if (!over) for (const [i, r] of past.entries()) { if (i < from || i >= to) continue; const older = past[i + 1]; if (r.rev !== e.rev || older) out.push(`@${r.rev} ${day(r.at)}${r.author ? ` ${r.author}` : ""}${r.live && r.rev !== e.rev && !when.at ? " (scheduled or temporary)" : ""}: ${older ? clip(delta(older.data, r.data, kind) || "details", BRIEF.clip.change) : "first version"}${r.reason ? ` (${clip(r.reason, BRIEF.clip.reason)})` : ""}`); }
    if (rest) out.push(`and ${rest} earlier; part ${from / BRIEF.past + 2} goes on`);
    return { lines: out, goes: !over };
  }
  /** What is under a name: the entries when they fit, otherwise the names one level down with how many each holds. */
  async #under(name: string, prefix: string, when: ReadOptions, part: number): Promise<string> {
    const rows = await this.kb.list(this.actor, { ...when, ...(prefix ? { prefix } : {}), limit: Infinity }), most = BRIEF.lines;
    if (!rows.length) return name === "*" ? "Empty." : `Nothing under ${name}`;
    if (rows.length <= most && name !== "*") {
      if (part > 1) return `${name}: ${NO_MORE}`;
      const lines = await Promise.all(rows.map(async (r) => { const e = (await this.#get(r.key, { ...when, spaces: [r.space] }))!; return gist(e, this.kb.schema.kind(e.kind)); }));
      return `${name} (${rows.length}):\n${lines.join("\n")}`;
    }
    const groups = new Map<string, { n: number; only: string }>(), depth = prefix ? prefix.split(".").length + 1 : 1;
    for (const r of rows) { const k = nameOf(r.space, r.key.split(".").slice(0, depth).join(".")); groups.set(k, { n: (groups.get(k)?.n ?? 0) + 1, only: nameOf(r.space, r.key) }); }
    const list = [...groups].sort((a, b) => b[1].n - a[1].n), { from, to, rest, over } = paged(list.length, most, part);
    if (over) return `${name}: ${NO_MORE}`;
    return `${rows.length} entries: ${list.slice(from, to).map(([k, { n, only }]) => n > 1 ? `${k}.* ${n}` : only).join(", ")}${rest ? `, and ${rest} more names; part ${from / most + 2} goes on` : ""}`;
  }
  /** What is different since a change number (the # that `ask` ends with) or a time. */
  async changes(since: number | string, opts: { prefix?: string; spaces?: string[]; limit?: number } = {}): Promise<string> {
    // Names are taken as `read` takes them: returns.*, returns.window@3, user:42/reply.style, or * for everything.
    const about = opts.prefix ?? "", { key, space } = inside(about);
    if (key && !KEY.test(key)) throw new AkbError("INVALID", `"${clip(about, BRIEF.clip.name)}" is not a key`);
    const n = typeof since === "string" ? /^#?(\d+)$/.exec(since.trim()) : null, r = await this.kb.changes(this.actor, { since: n ? Number(n[1]) : since, ...opts, prefix: key, ...(space ? { spaces: [space] } : {}) });
    // What only follows from another line is spelled out where its text differs, for as long as there is room. A new mark on it says nothing new.
    const lines: string[] = [], same = new Map<string, string[]>(), follow: string[] = [], unsaid: string[] = [], told = r.changes.length + r.reports.length;
    let room: number = BRIEF.read;
    for (const c of r.changes) {
      const { before, after } = c, id = must(after ?? before, "an entry").citation;
      if (before && after && marked(c)) { if (c.because) follow.push(id); else { const what = news(before, after); same.set(what, [...same.get(what) ?? [], id]); } continue; }
      const line = changed(c, this.kb.schema);
      if (c.because && (room -= cost(line)) < 0) unsaid.push(id); else lines.push(line);
    }
    return [...lines, ...[...same].map(([what, l]) => `${what}: ${l.join(", ")}`), follow.length ? `Also changed: ${follow.join(", ")}` : "", unsaid.length ? `New text too, so read them: ${unsaid.join(", ")}` : "", ...r.reports.map(reported), !told ? "No entry changes or reports to show." : r.more ? `and ${r.total - told} more; limit ${r.total} shows all, or narrow it with a key` : "", `#${r.head}`].filter(Boolean).join("\n");
  }
  /** What needs attention, the caller's own waiting and overtaken changes included. */
  async todo(most: number = BRIEF.todo): Promise<string> {
    const limit = count(most, { normal: BRIEF.todo, most: PAGE.list.most }), w = await this.kb.worklist(this.actor), mine = (await this.kb.pending(this.actor)).filter((p) => p.author === this.actor.id), few = (l: string[], all: number) => `${l.slice(0, limit).join("; ")}${all > limit ? `; and ${all - limit} more` : ""}`;
    const list: [string, string[], number?, boolean?][] = [
      ["reported", w.signals.map((s) => `${s.key ? nameOf(s.space, s.key) : "gap"} ${s.kind}: ${clip(s.note, BRIEF.clip.text)} (${s.from}, id ${s.id.slice(-BRIEF.idTail)})`)], ["basis changed", w.basis_changed.map((b) => `${b.entry} rests on ${b.changed.join(", ")}`)],
      ["your changes that were rejected", w.rejected_changes.map((s) => `${clip(s.reason, BRIEF.clip.value)}: ${clip(s.comment, BRIEF.clip.comment) || "no reason given"} (${s.by})`)], ["your changes that were overtaken", w.stale_changes.map((s) => `${clip(s.reason, BRIEF.clip.value)}: ${clip(s.why ?? "", BRIEF.clip.text)}`)], ["your changes waiting for review", mine.map((p) => `${p.ops.map((o) => "key" in o ? nameIn(o) : "schema").join(", ")} (id ${p.id.slice(-BRIEF.idTail)})`)],
      ["read alike", w.may_compete.map((c) => c.entries.join(" and ")), w.may_compete_total, w.may_compete_at_least], ["overdue for review", w.overdue_review], ["ending soon", w.ending_within_30_days.map((x) => `${x.citation} on ${day(x.ends)}`)], ["public but unchecked", w.public_but_not_human_checked], [`not cited in ${UNUSED_DAYS} days`, w.not_cited_in_90_days]];
    const longest = Math.max(...list.map(([, l]) => l.length));
    return list.filter(([, l]) => l.length).map(([what, l, all = l.length, atLeast]) => `${what} (${atLeast ? "at least " : ""}${all}): ${few(l, all)}`).concat(longest > limit ? [`limit ${longest} shows all.`] : []).join("\n") || "Nothing needs attention.";
  }
  /** Which kinds there are, or the fields of one. */
  kinds(name?: string): string {
    const all = [...this.kb.schema.kinds.values()];
    return name ? shape(this.kb.schema.kind(name), true) : `* = required\n${all.map((k) => shape(k)).join("\n")}`;
  }

  /**
   * Say what is true, several things at once if they belong together: all are published or none. Nothing is overwritten unseen.
   * To change an entry, name the revision you read. If someone changed other parts of it since, both changes are kept; if they
   * changed the same part, or you did not know it said something else, the refusal shows both so you can decide.
   */
  async write(changes: Write | Write[], opts: { source?: string | Evidence | (string | Evidence)[]; why?: string; run?: string; idempotency_key?: string } = {}): Promise<{ text: string; result: SubmitResult | null }> {
    const wrong: AkbError[] = [], safe = <T>(work: () => T, instead: T) => { try { return work(); } catch (e) { if (!(e instanceof AkbError)) throw e; wrong.push(e); return instead; } };
    // Whatever is wrong with a source, the rest is judged as if it were one.
    const given = [changes].flat(), evidence = [opts.source ?? []].flat().map((s) => safe(() => sourceOf(s), { type: "document", ref: String(s) })), notes = safe(() => this.#notes(given), []), key = opts.idempotency_key, sends: Sending[] = [];
    if (key && !wrong.length) {
      const shared = given.filter((c) => c.key), how = { why: opts.why, evidence, notes: notes.length };
      // Each note has a hash of its own, so that erasing it leaves nothing to guess it by.
      if (shared.length) sends.push({ key, sent: canonical({ ...how, changes: shared }) });
      for (const [i, n] of notes.entries()) sends.push({ key: sends.length ? `note-${sha256(`${i} ${key}`)}` : key, sent: canonical({ ...how, note: n.sent }) });
    }
    const before = await this.#again(sends, given);
    if (before) return before;
    try { return await this.#record(given, notes, sends, evidence, opts, wrong); }
    // The same call may have arrived twice at once, and the other one was first.
    catch (e) { const other = await this.#again(sends, given); if (other) return other; throw e; }
  }
  /** The private notes of a call. A later one on a topic takes the place of an earlier one. */
  #notes(given: Write[]): Note[] {
    const out = new Map<string, Note>();
    for (const [i, { key, asked_as, data, space, tags }] of given.entries()) if (!key) {
      const what = { ...data, ...(asked_as ? { phrasings: asked_as } : {}) };
      if (!isMemory(what)) throw new AkbError("INVALID", NOTE_NEEDS);
      const { space: home } = this.#home(what, space), id = "topic" in what ? `${home} ${slugOf(String(what.topic))}` : String(i), sent = { data: what, home, tags };
      out.set(id, { what, space: home, tags, sent: [...out.get(id)?.sent ?? [], sent] });
    }
    return [...out.values()];
  }
  /** What a call that was sent before did, in the words it got then, and what has changed since. Null if it is new. */
  async #again(sends: Sending[], given: Write[]): Promise<{ text: string; result: SubmitResult | null } | null> {
    const all = sends.length ? await this.kb._sent(this.actor, sends) : null;
    if (!all) return null;
    const shared = given.some((c) => c.key), main = shared ? must(all[0], "the first sending") : null, said: string[] = [];
    const over = ({ result, undone, erased }: Sent) => `Sent before and ${erased ? "erased since" : undone ? "undone since" : `${result.status} then`}`;
    if (main) {
      const { result, ops } = main, seq = result.seq;
      if (main.erased || !ops.length) said.push(`${over(main)}. Nothing was done now.`);
      else if (result.status === "pending") said.push(waiting(result, ops));
      else if (seq === null || main.undone) said.push(`${over(main)}: ${namesOf(ops)}. Nothing was done now.`);
      else {
        const cited = [...result.citations], done: string[] = [], ended: string[] = [], past: string[] = [], since = new Set<string>();
        for (const op of ops) {
          const space = op.space ?? MAIN, had = await this.kb._versions(this.actor, space, op.key, { after: seq - 1, at: seq }), { live } = await this.kb._versions(this.actor, space, op.key);
          const citation = op.op === "retire" ? undefined : must(cited.shift(), "a citation");
          if (op.op === "retire" || !citation) ended.push(...this.#ends(had.live, op.op === "retire" && op.from ? toTime(op.from) : had.now), ...(op.op === "retire" && op.from ? [`from ${day(op.from)}`] : []));
          else {
            const was = op.op === "update" ? meantBy(had.live, op.base, op.override === true, had.now, op.valid) : undefined;
            const then = await this.kb._versions(this.actor, space, op.key, { after: seq, at: seq });
            const gone = pastOnly(op, citation, then.live), said = gone ? (await this.kb.history(this.actor, op.key, { space })).find((r) => "base" in op && r.rev === op.base) : was;
            (gone ? past : done).push(this.#worded(op, citation, said, op.op === "update" && !had.live.length && then.live.length > 0 && !ops.some((o) => (o.op === "create" || o.op === "supersede") && nameIn(o) === nameIn(op)), then));
          }
          // What it said then may not hold any more.
          if (citation ? !past.some((p) => p.startsWith(citation)) && !live.some((e) => e.citation === citation) : op.op === "retire" && !op.from && live.length) {
            const e = await this.#get(op.key, { spaces: [space] });
            since.add(e ? `${e.citation}${this.kb.schema.kind(e.kind).inline ? ` = ${clip(amount(e.data), BRIEF.clip.value)}` : ""}` : `nothing in force under ${nameOf(space, op.key)}`);
          }
        }
        said.push(told(done, ended, past));
        if (since.size) said.push(`Changed since: ${[...since].join(", ")}.`);
      }
    }
    for (const n of shared ? all.slice(1) : all) if (n) {
      if (!n.ops.length) { said.push(`${over(n)}. Nothing was done now.`); continue; }
      const space = n.ops[0]?.space ?? MAIN;
      said.push(n.erased || n.undone || !["published", "pending"].includes(n.result.status) ? `${over(n)}: your note in ${space}.` : noted(n.result, space));
    }
    return { text: said.join("\n"), result: main?.result ?? null };
  }
  async #record(given: Write[], notes: Note[], sends: Sending[], evidence: Evidence[], opts: { why?: string; run?: string }, wrong: AkbError[]): Promise<{ text: string; result: SubmitResult | null }> {
    const planned: Planned[] = [], said: string[] = [], clash: Clash[] = [], soon = new Map<string, string>(), without: string[] = [];
    const list = together(given.flatMap((c) => { const n = c.key ? named(c.key) : undefined; return c.key ? [{ ...c, key: n?.key ?? c.key, space: spaceOf(n, c.space), rev: n?.rev }] : []; }));
    // What the facts in this call will say, for text in it that quotes them.
    for (const { key, space, value, unit } of list) if (value !== undefined) {
      if (soon.has(nameOf(space, key))) continue;
      const held = (await this.#get(key, { spaces: [space], raw: true }))?.data, d: Json = { value, ...(unit ? { unit } : {}) };
      amountIn(d, held);
      soon.set(nameOf(space, key), amount({ unit: held?.unit, ...d }));
    }
    const plan = async (c: Named, as: AkbAgent<K>, told: Clash[], words: string[]) => { try { planned.push(...await as.#plan(c, planned, told, words, soon)); } catch (e) { if (!(e instanceof AkbError)) throw e; wrong.push(e); without.push(c.key); } };
    for (const c of list) await plan(c, this, clash, said);
    // What the caller may send next is looked at too, so that this refusal can be the last. A copy does it: what is not told must not count as shown.
    const next = this.kb.as(this.actor); next.#seen = new Map(this.#seen); next.#shown = new Set(this.#shown); next.#ended = new Set(this.#ended);
    for (const { key, then } of clash) if (then) await plan(then, next, [], []); else without.push(key);
    // To confirm what the same call edits says nothing more.
    for (const p of planned.filter(({ op }) => op.op === "verify")) if (planned.some((o) => o !== p && o.yields && o.op.op === "update" && o.was?.citation === p.was?.citation)) planned.splice(planned.indexOf(p), 1);
    clash.push(...overlaps(planned));
    const refused = clash.length ? [new AkbError("CONFLICT", [...new Set(clash.map((x) => x.why))].join("\n")), ...wrong] : wrong;
    const ops = planned.map((p) => p.op);
    const private_: Sub[] = [];
    for (const { what, space, tags } of notes) try { private_.push((await this.#noting(what, { space, tags, reason: opts.why })).sub); } catch (e) { if (!(e instanceof AkbError)) throw e; refused.push(e); }
    // Notes are change sets of their own: no reviewer of shared knowledge may read them, and erasing one must not touch the rest. They are still filed together or not at all.
    const main: Sub[] = ops.length ? [{ ops, reason: opts.why ?? `Updated ${ops.map(nameIn).join(", ")}`, evidence, ...(opts.run ? { run: opts.run } : {}) }] : [];
    if (refused.length) throw allOf([...refused, ...await this.#problems([...main, ...private_], without)]);
    const subs = [...main, ...private_].map((sub, i) => sends[i] ? { ...sub, idempotency_key: sends[i].key, sent: sends[i].sent } : sub), results = subs.length ? await this.#send(subs).catch((e: unknown) => this.#explain(e)) : [];
    if (results[0]?.repeated) return must(await this.#again(sends, given), "what it did then");
    const result = main.length ? must(results.shift(), "a result") : null;
    if (result) {
      if (result.status === "pending") {
        const keys = new Set(ops.map(nameIn));
        // A newer proposal for the same entries takes the place of the caller's own older one.
        for (const p of await this.kb.pending(this.actor)) if (p.author === this.actor.id && p.id !== result.id && p.ops.every((o) => o.key && keys.has(nameOf(o.space ?? MAIN, o.key)))) { await this.kb.withdraw(this.actor, p.id); said.push("Your earlier waiting change to this was withdrawn."); }
        said.unshift(waiting(result, ops));
      } else {
        const cited = [...result.citations], done: string[] = [], ended: string[] = [], past: string[] = [], after: string[] = [];
        for (const p of planned) if (p.op.op === "retire") {
          // Whoever ended it knows, so the next write states it anew.
          if (!p.op.from) { const id = nameIn(p.op); this.#ended.add(id); this.#seen.delete(id); }
          ended.push(...p.ends ?? [], ...(p.op.from ? [`from ${day(p.op.from)}`] : []));
        } else await this.#outcome(p, p.op, must(cited.shift(), "a citation"), ops, done, past, after);
        said.unshift(told(done, ended, past));
        said.push(...after);
      }
      for (const { op } of planned) if (op.op !== "retire" && op.op !== "verify") said.push(...await this.#twice(op.op === "update" ? op.set.data : op.data, op.space ?? MAIN));
    }
    for (const [i, { space }] of notes.entries()) said.push(noted(must(results[i], "a result"), space));
    return { text: said.join("\n"), result };
  }
  /** Text that says the unit of a fact again right behind it. */
  async #twice(data: Json | undefined, space: string): Promise<string[]> {
    const out: string[] = [];
    for (const k of refsIn(data)) {
      const fact = (await this.#get(k, { spaces: this.#near(space) }))?.data ?? {}, unit = String(fact.unit ?? "").toLowerCase(), says = amount(fact);
      if (unit && says.toLowerCase().endsWith(unit) && strings(data).some((s) => s.toLowerCase().split(REF).some((next, i, all) => i > 0 && all[i - 1] === k && next.trimStart().startsWith(unit) && !/^[\p{L}\p{N}]/u.test(next.trimStart().slice(unit.length))))) out.push(`{{${k}}} already brings its unit, so this reads "${says} ${fact.unit}".`);
    }
    return out;
  }
  /** What became of one change, and what else it touches. */
  async #outcome(p: Planned, op: Exclude<ContentOp, { op: "retire" }>, citation: string, ops: ContentOp[], done: string[], past: string[], after: string[]) {
    const { was } = p, stands = await this.kb._versions(this.actor, op.space ?? MAIN, op.key), { now, live } = stands, v = live.find((e) => e.citation === citation), current = live.find((e) => covers(e, now))?.citation === citation;
    if (v && p.read) this.#knows(v, current, live, now);
    if (op.op === "update" && was && v) await this.#after(op, was, current ? "Now shown" : v.valid.from && v.valid.from > now ? `From ${day(v.valid.from)} shown` : "", live, ops, after);
    const gone = pastOnly(op, citation, live);
    if (gone) this.#ended.add(nameIn(op));
    (gone ? past : done).push(this.#worded(op, citation, was, p.over, stands));
  }
  /** Remembers a version the caller has all the text of. One still to come is what an edit builds on only where nothing holds before it. */
  #knows(v: Entry, current: boolean, live: Entry[], now: string) { if (current || !live.some((e) => covers(e, now))) this.#saw(v); else this.#shown.add(v.citation); }
  /** One change in a few words: what it says, from when, for how long, and what it said before. */
  #worded(op: Exclude<ContentOp, { op: "retire" }>, citation: string, was: Version | undefined, over: boolean | undefined, { now, live }: { now: string; live: Entry[] }): string {
    const made = live.filter((e) => e.citation === citation), v = made[0], first = live.find((e) => covers(e, now));
    const inline = (kind: string) => this.kb.schema.kind(kind).inline, valid = op.op === "verify" ? undefined : op.valid, from = valid?.from ?? (v?.valid.from && v.valid.from > now ? v.valid.from : undefined);
    const time = when(from, v ? made.at(-1)?.valid.to : valid?.to, v?.override ?? (op.op !== "verify" && op.override));
    if (op.op === "verify") return `${citation}${time} (confirmed)`;
    const past = pastOnly(op, citation, live), says = v ?? (past && op.op === "update" && was ? { kind: was.kind, data: { ...was.data, ...op.set.data } } : undefined), done = !past && valid?.to && toTime(valid.to) <= now ? ", which is over" : "";
    // A lasting version waits under a temporary one until that ends.
    const under = first && first.citation !== citation && v && covers(v, now) ? ` once ${first.citation} ends${first.valid.to ? ` on ${day(first.valid.to)}` : ""}` : "";
    return `${citation}${says && inline(says.kind) ? ` = ${clip(amount(says.data), BRIEF.clip.value)}` : ""}${time}${done}${under}${op.op === "supersede" ? ` replacing ${op.replaces.map((r) => cite(r.space ?? MAIN, r.key, r.base)).join(" and ")}` : ""}${over && !past ? " (had ended)" : was ? ` (was ${inline(was.kind) ? clip(amount(was.data), BRIEF.clip.value) : `@${was.rev}`})` : ""}`;
  }
  /** The versions an end takes away, the newest first. */
  #ends(live: Entry[], begin: string): string[] {
    const gone = live.filter((e) => !e.valid.to || begin < e.valid.to);
    return [...new Set(gone.sort((a, b) => b.rev - a.rev).map((e) => `${e.citation}${this.kb.schema.kind(e.kind).inline ? ` (${clip(amount(e.data), BRIEF.clip.value)})` : ""}`))];
  }
  /** Turns one change into operations, or adds to `clash` why it cannot be done unseen. */
  async #plan(c: Named, before: Planned[], clash: Clash[], said: string[], soon: Map<string, string>): Promise<Planned[]> {
    const { key, space } = c, id = nameOf(space, key), rev = c.rev ?? this.#seen.get(id), no = (why: string, then?: Partial<Named>) => { clash.push({ key, why, ...(then ? { then: { ...c, ...then } } : {}) }); return []; };
    const data: Json = { ...c.data, ...(c.value !== undefined ? { value: c.value } : {}), ...(c.unit !== undefined ? { unit: c.unit } : {}) }, valid = c.from || c.to ? { from: c.from, to: c.to } : undefined;
    if (c.end && (c.to || c.restore !== undefined || c.add || c.asked_as || ABOUT.some((f) => c[f] !== undefined) || Object.keys(data).length)) throw new AkbError("INVALID", `${id}: end takes only from, the day it ends; send any other change on its own`);
    const held = await this.#get(key, { spaces: [space], raw: true }), past = held?.redirected_from ? [] : await this.kb.history(this.actor, key, { space });
    if (held?.redirected_from) { const says = textOf(held, this.kb.schema.kind(held.kind)), read = await this.#unread([{ e: held, says }]); return no(`${id} was replaced by ${read ? `${nameOf(held.space, held.key)}. ${read}, then change that instead.` : `${held.citation}. Change that instead: ${says}`}`, read ? undefined : { key: held.key, space: held.space, rev: held.rev }); }
    const apart = namesIn(c.distinct_from), shared = { space, key, ...(apart?.length ? { distinct_from: apart } : {}) }, lists = Object.keys(c.add ?? {}), same = (a?: JsonValue, b?: JsonValue) => canonical(a ?? null) === canonical(b ?? null);
    const grown = (f: string, had: JsonValue = []) => { if (!Array.isArray(had)) throw new AkbError("INVALID", `${id}: ${f} is not a list; set it with data`); return [...had, ...(c.add?.[f] ?? []).filter((x) => !had.some((y) => same(x, y)))]; };
    const asked = (had?: JsonValue) => [...new Set([...textsIn(had), ...c.asked_as ?? []])];
    if (!held && !past.length) {
      const first = before.map((p) => p.op).find((o) => (o.op === "create" || o.op === "supersede") && o.key === key && (o.space ?? MAIN) === space), spans: Span[] = [[opens((await this.kb._versions(this.actor, space, key)).now, valid?.from), valid?.to ? toTime(valid.to) : undefined]], yields = !valid;
      if (c.rev !== undefined) throw new AkbError("NOT_FOUND", `no entry ${id}; leave out @${c.rev} to create it`);
      if (c.end || c.restore !== undefined) throw new AkbError("NOT_FOUND", `no entry ${id}`);
      // What the entry says at another time, in the call that makes it.
      if (first && (first.op === "create" || first.op === "supersede")) {
        if (c.replaces?.length || (c.kind && c.kind !== first.kind)) throw new AkbError("INVALID", `${id}: give kind and replaces once, with the change that has no dates`);
        amountIn(data, first.data);
        if (c.asked_as) data.phrasings = asked(data.phrasings ?? first.data.phrasings);
        for (const f of lists) data[f] = grown(f, data[f] ?? first.data[f]);
        const about = { title: c.title, audience: c.audience, tags: c.tags, pinned: c.pinned };
        return [{ op: { op: "update", ...shared, ...(valid ? { valid } : {}), ...(c.temporary ? { override: true } : {}), base: 1, set: { ...Object.fromEntries(Object.entries(about).filter(([, v]) => v !== undefined)), data } }, read: true, spans, yields }];
      }
      amountIn(data);
      if (c.asked_as) data.phrasings = asked(data.phrasings);
      for (const f of lists) data[f] = grown(f, data[f]);
      const made = { ...shared, ...(valid ? { valid } : {}), ...(c.temporary ? { override: true } : {}), kind: c.kind ?? this.#kindFor(data, space), title: c.title ?? titleOf(key), audience: c.audience, tags: c.tags, pinned: c.pinned, data };
      if (!c.replaces?.length) return [{ op: { op: "create", ...made }, read: true, spans, yields }];
      const given = new Map<string, { space: string; key: string; rev: number }>(), cited = new Set<string>(), every: string[] = [], lost: Entry[] = [], rest: Entry[] = [], replaces: { space: string; key: string; base: number }[] = [];
      for (const r of c.replaces) { const n = named(r); if (n?.rev === undefined) throw new AkbError("INVALID", `replaces: "${r}" needs the revision you read, as in old.key@3`); const at = { space: n.given ? n.space : space, key: n.key }, id = nameIn(at); given.set(id, { ...at, rev: Math.max(n.rev, given.get(id)?.rev ?? 0) }); cited.add(cite(at.space, n.key, n.rev)); }
      // What they say at another time goes as well. Whoever knows all of it builds on the newest.
      for (const { space, key: old, rev: base } of given.values()) {
        const { live } = await this.kb._versions(this.actor, space, old);
        const others = live.filter((e) => !cited.has(e.citation)); rest.push(...others); lost.push(...others.filter((e) => !this.#shown.has(e.citation)));
        every.push(...live.length ? live.map((e) => e.citation) : [cite(space, old, base)]); replaces.push({ space, key: old, base: live.length ? Math.max(...live.map((e) => e.rev)) : base });
      }
      if (lost.length) {
        const { lines, read } = await this.#versions(rest);
        return no(read ? `This would replace versions you have not named. ${read}, then send it again with what you find added to replaces.` : `${lines}\nThis would replace that too. If it should, send it again with replaces: ${JSON.stringify([...new Set(every)])}.`, { replaces: every });
      }
      return [{ op: { op: "supersede", ...made, replaces }, read: true, spans, yields }];
    }
    // The version this is about: the one the caller names, or the one in force on the day it starts. Dates speak of the lasting one, unless it says temporary.
    const { now: today, live } = await this.kb._versions(this.actor, space, key), start = startOf(today, valid), seen = rev === undefined ? undefined : past.find((r) => r.rev === rev), mine = live.filter((e) => e.rev === rev);
    const layer = c.temporary ?? (!valid && (seen ?? held)?.override === true), later = (e: Entry) => (e.valid.from ?? "") > start;
    const own = live.filter((e) => e.override === layer), meant = meantBy(live, rev, layer, today, valid);
    const ended = meant ? [] : await this.#over(space, key, past, { override: layer, correct: c.correct === true }), chosen = (list: Over[]) => must(list.find(({ v }) => v.rev === c.rev) ?? list[0], "a version").v, kind = this.kb.schema.kind((meant ?? chosen(ended)).kind);
    if (kind.inline) amountIn(data, (meant ?? chosen(ended)).data);
    const over = c.restore === undefined ? apartIn(ended, c, data, lists) : ended.slice(0, 1), now: Version = meant ?? chosen(over);
    // Marks name the version they were read in, so the engine says which fields are the same. Those are carried over to the version of now.
    const kept = seen && seen.rev !== now.rev && marksIn(seen.data, now.data).length ? await this.kb._same(this.actor, space, key, seen.rev, now.rev) : [], old = seen && { ...seen, data: { ...seen.data, ...Object.fromEntries(kept.map((f) => [f, now.data[f]])) } };
    for (const f of kept) if (f in data) { const are = marksIn(now.data[f]); marksIn(seen?.data[f]).forEach((m, i) => { data[f] = mapStrings(data[f], (s) => s.replaceAll(m, are[i] ?? m)) ?? null; }); }
    const marks = marksIn(now.data).length ? await this.kb._marks(this.actor, space, key, now.rev) : new Map<string, string>();
    const named_ = new Set([...c.replaces ?? [], cite(space, key, c.rev ?? 0)]), days = [...timesOf(live), ...past.filter((r) => r.rev === now.rev).map((r) => r.at)], last = this.#said(now);
    if (c.kind && c.kind !== now.kind) {
      const { lines, read } = live.length ? await this.#versions(live.filter((e) => !named_.has(e.citation))) : named_.has(now.citation) ? { lines: "", read: "" } : { lines: `${now.citation} has ended. It said: ${last}`, read: await this.#unread([{ e: { ...now, space, key }, says: last }], days) };
      throw new AkbError("EXISTS", `${id} is a ${now.kind}; to make it a ${c.kind}, ${read ? `${read.replace("R", "r")}, then create a new key with every revision in replaces` : `create a new key with replaces: ${JSON.stringify(live.length ? [...new Set(live.map((e) => e.citation))] : [now.citation])}${lines ? `\n${lines}` : ""}`}`);
    }
    if (c.replaces?.some((r) => named(r)?.key !== key)) throw new AkbError("EXISTS", `${id} already exists; a replacement needs a key of its own`);
    const short = (e: Entry) => `${e.citation}${when(later(e) ? e.valid.from : null, e.valid.to, e.override)} already says: ${textOf(e, kind)}`;
    if (c.to && toTime(c.to) <= (c.from ? toTime(c.from) : today)) throw new AkbError("INVALID_TIME", `${id}: the period ends before it starts`);
    if (!meant && c.end) return no(`${id} has already ended.`);
    // Naming a version, here or in `replaces`, is to have read it.
    const unseen = (list: Entry[]) => [...new Map(list.filter((e) => !named_.has(e.citation) && e.rev !== rev && !this.#shown.has(e.citation)).map((e) => [e.citation, e])).values()];
    const newest = Math.max(...live.map((e) => e.rev)), wider = (to: string, than: string) => !this.kb.schema.canRead(to, than), readers = c.audience ?? now.audience;
    // Readers see the value of an embedded fact and write it back as words, which would cut the tie. Where they left it alone, it stays.
    const want: Json = { ...data }, cut = await this.#tie(id, want, now.data, space, c.distinct_from, soon, marks);
    /** Refuses with everything the caller has to know, so that the next call can be the last: `lost` is what it would replace unseen. */
    const refuse = async (lost: Entry[], why?: Why, to = now.citation) => {
      // What it names to write to is told as well, unless the caller knows it.
      if (!why && meant && lost.length && to === meant.citation && rev !== meant.rev && !named_.has(to) && !lost.some((e) => e.citation === to)) lost = [meant, ...lost];
      const more = lost.filter((e) => e.citation !== to), way = `${to}${more.length ? ` with replaces: ${JSON.stringify(more.map((e) => e.citation))}` : ""}`, lines = lost.map(short).join("\n");
      const then = { rev: named(to)?.rev, replaces: [...c.replaces ?? [], ...more.map((e) => e.citation)], ...(cut.length ? { distinct_from: [...c.distinct_from ?? [], ...cut.map((x) => x.name)] } : {}) };
      const read = why || lost.length ? await this.#unread([...(why ? [{ e: { ...now, space, key }, says: why.says }] : []), ...lost.map((e) => ({ e, says: textOf(e, kind) }))], days) : "";
      if (read) return no([why?.brief ?? `${id}: this would replace versions you have not named.`, ...cut.map((x) => x.why), `${read}, then ${why ? `write to the revision ${lost.length ? "the first gives, with the others in replaces" : "it gives"}` : "send this again with what you find in replaces"}.`].join("\n"), then);
      if (why || lost.length || named_.has(to)) this.#shown.add(to);
      return no([...(why ? [why.full(way)] : []), ...cut.map((x) => x.why), ...(!lost.length ? [] : why ? [`It would also replace this:\n${lines}`] : [`${lines}\nThis would replace that too. If it should, write to ${way}.`])].join("\n"), then);
    };
    // What only one of two texts says must not come back by chance. To name the newest is to choose it, and to name the other takes knowing both.
    const rest = over.filter(({ v }) => v !== now), which = rest.length && (c.rev !== now.rev || (now !== over[0]?.v && rest.some(({ v }) => !named_.has(v.citation) && !this.#shown.has(v.citation)))) ? await this.#which({ space, key }, over) : "";
    if (which) { this.#ended.add(id); this.#seen.delete(id); return no(which, { rev: now.rev, replaces: [...c.replaces ?? [], ...over.map(({ v }) => v.citation)] }); }
    // Someone ended it, which is an edit like any other. Whoever knows that may bring it back. To name its newest revision is to know, unless it was read here before it ended.
    if (!meant && (rev !== undefined && !old || !(this.#ended.has(id) && (c.rev === now.rev || this.#shown.has(now.citation))) && !c.replaces?.includes(now.citation) && (rev === undefined ? wider(readers, now.audience) && !this.#shown.has(now.citation) : c.rev !== now.rev || this.#shown.has(now.citation)))) {
      const told = await refuse([], { says: last, brief: `${id} has ended. To bring it back:`, full: () => last ? `${now.citation} has ended. It said: ${last}\nTo bring it back, write to ${now.citation}.` : `${now.citation} was taken back, and nothing of what it said is left. To use the name again, write all of it to ${now.citation}.` });
      // Where the text was only pointed to, the same call is refused again until it is read.
      this.#ended.add(id); if (this.#shown.has(now.citation)) this.#seen.delete(id);
      return told;
    }
    if (c.end) {
      const it = mine[0]?.rev ?? now.rev, its = live.filter((e) => e.rev === it), from = c.from ?? (its.some((e) => covers(e, today)) ? undefined : its[0]?.valid.from ?? undefined), begin = from ? toTime(from) : today;
      const rest = live.filter((e) => e.rev !== it && (!e.valid.to || begin < e.valid.to)), lost = unseen(rest);
      if (!mine.length) return refuse(lost, this.#overtaken(id, rev, now, old, kind, short(must(meant, "the version in force"))));
      if (lost.length) return refuse(lost, undefined, cite(space, key, it));
      return [{ op: { op: "retire", space, key, base: rest.length ? newest : it, ...(from ? { from } : {}) }, ends: this.#ends(live, begin), read: true, spans: [[from ? opens(today, from) : "", undefined]] }];
    }
    let about = { title: c.title, audience: c.audience, tags: c.tags, pinned: c.pinned };
    if (c.restore !== undefined) {
      const back = past.find((r) => r.rev === c.restore);
      if (!back) throw new AkbError("NOT_FOUND", `${id} has no revision ${c.restore} you may read`);
      if (marksIn(back.data).length) throw new AkbError("BROKEN_REFERENCE", `${id}@${c.restore} embeds something that is gone or not for you; write the text anew`);
      if (c.audience === undefined && wider(readers, back.audience)) return no(`${back.citation} was for ${back.audience} readers and ${id} is for ${now.audience} now. Send audience to say who may read it.`, { audience: now.audience });
      for (const f of Object.keys(now.data)) if (!(f in back.data)) want[f] ??= null;
      for (const [f, v] of Object.entries(back.data)) want[f] ??= v;
      about = { ...about, title: about.title ?? back.title };
    }
    if (c.asked_as?.length) { const had = want.phrasings ?? now.data.phrasings, all = asked(had); if (all.length > textsIn(had).length) want.phrasings = all; }
    for (const f of lists) want[f] = grown(f, want[f] ?? now.data[f]);
    // Tags given on an old version are added to and taken from those it has now, so nobody's are lost.
    const behind = old && !mine.length && old.rev !== now.rev ? old : undefined;
    if (behind && about.tags) { const said = about.tags; about = { ...about, tags: same([...new Set(said)].sort(), behind.tags) ? undefined : [...new Set([...now.tags.filter((t) => !behind.tags.includes(t) || said.includes(t)), ...said.filter((t) => !behind.tags.includes(t))])] }; }
    // The value of a fact is the value, its unit and how it is written: one statement, so they are compared as one.
    const part = (f: string) => kind.inline && ["value", "unit", "display"].includes(f) ? "value" : f, added = (f: string) => (f === "phrasings" || lists.includes(f)) && !(f in data);
    const set = { ...about, tags: about.tags && [...new Set(about.tags)].sort() }, mineToo = ABOUT.filter((f) => set[f] !== undefined && !same(set[f], now[f]));
    const differs = [...new Set([...Object.keys(want).filter((f) => !same(want[f], now.data[f])).map(part), ...mineToo])], yours = [delta(now.data, { ...now.data, ...want }, kind), ...mineToo.map((f) => `${f}: ${now[f]} → ${set[f]}`)].filter(Boolean).join("; ");
    // Changing what it says without having read it is how one agent undoes the work of another.
    const others = valid ? besides(own, now.rev, start, c.to) : [];
    // One that says all the same loses nothing.
    const whole = (e: Pick<Version, "title" | "audience" | "tags" | "pinned" | "data">) => canonical([e.title, e.audience, e.tags, e.pinned, e.data]);
    const says = whole({ title: set.title ?? now.title, audience: readers, tags: set.tags ?? now.tags, pinned: set.pinned ?? now.pinned, data: Object.fromEntries(Object.entries({ ...now.data, ...want }).filter(([, v]) => v !== null)) });
    const lost = meant ? unseen([...(mine.length && !differs.every(added) ? [meant] : []), ...others.filter((e) => whole(e) !== says)]) : [];
    const behindIt = rev === undefined && meant && held?.rev === meant.rev ? await this.#behind(held) : "";
    if (meant && (rev === undefined ? !differs.every(added) : !old)) {
      const none = rev === undefined ? "" : `${id} has no revision ${rev}. `;
      return refuse(lost, { says: textOf(meant, kind), brief: none.trim() || `${id} says something else${behindIt}.`, full: (way) => `${none}${short(meant)}${behindIt}\nYou say: ${clip(yours, BRIEF.clip.change)}\nIf yours is right, write it to ${way}. If you cannot tell, report a conflict.` });
    }
    const theirs = behind && new Set<string>([...Object.keys({ ...behind.data, ...now.data }).filter((f) => !same(behind.data[f], now.data[f])).map(part), ...ABOUT.filter((f) => !same(behind[f], now[f]))]);
    /** Tells what someone changed meanwhile and that stays. True when the caller then knows all of it. */
    const keeping = () => {
      if (!behind || !theirs?.size) return !!behind;
      const what = this.#between(behind, now, kind, UNTOLD);
      said.push(`Kept a change made since you read ${id}@${rev}: ${clip(what, BRIEF.clip.comment)}`);
      return flat(what).length <= BRIEF.clip.comment && !what.includes(UNTOLD);
    };
    let known = rev === now.rev || this.#shown.has(now.citation);
    if (!differs.length && !valid && meant) {
      // What no reader is shown, such as a tag, does not change what is confirmed.
      const holds = behind?.override === now.override && !!theirs && [...theirs].every((f) => f === "tags" || f === "phrasings");
      if (holds) known = keeping() || known;
      // To confirm a version is to have read it, or to say what it says.
      if (!holds && !mine.length && !Object.keys(want).length && ABOUT.every((f) => set[f] === undefined)) return refuse([], this.#overtaken(id, rev, now, old, kind, short(meant)));
      return [{ op: { op: "verify", space, key, base: now.rev }, was: now, read: known }];
    }
    if (behind && theirs) {
      // Text written for the readers of one version never goes to more people because someone changed who they are.
      if (differs.some((f) => theirs.has(f) && f !== "tags" && !added(f)) || behind.override !== now.override || wider(readers, now.audience) || wider(readers, behind.audience)) return refuse(lost, this.#overtaken(id, rev, now, behind, kind, "", yours));
      known = keeping() || known;
    }
    if (cut.length || lost.length) return refuse(lost);
    // The newest revision stands for all of them, as it does for the engine.
    const base = meant && valid && (others.length || (c.from && toTime(c.from) < today)) ? newest : now.rev;
    if (kind.inline && now.data.display !== undefined && !("display" in want) && ["value", "unit"].some((f) => f in want && !same(want[f], now.data[f]))) want.display = null;
    // Without dates it changes the version it names, a scheduled one where that stands.
    const times = !valid && meant && meant.rev === rev && !covers(meant, today) ? mine.map((e) => ({ from: e.valid.from ?? undefined, to: e.valid.to ?? undefined })) : [valid];
    return times.map((t) => ({ op: { op: "update", ...shared, ...(t ? { valid: t } : {}), ...(layer ? { override: true } : {}), base, ...(c.correct ? { correct: true } : {}), set: { ...Object.fromEntries(Object.entries(about).filter(([, v]) => v !== undefined)), data: want } }, was: now, over: !meant, read: known, spans: t ? [[opens(today, t.from), t.to ? toTime(t.to) : undefined]] : meant ? own.filter((e) => e.rev === now.rev).map((e): Span => [opens(today, e.valid.from), e.valid.to ?? undefined]) : [["", undefined]], yields: !t }));
  }
  /** Puts the ties to embedded facts back where the text gives their value in words, and tells which ones it would lose. */
  async #tie(id: string, data: Json, held: Json, space: string, apart: string[] = [], soon = new Map<string, string>(), marks = new Map<string, string>()): Promise<{ name: string; why: string }[]> {
    const lost: { name: string; why: string }[] = [], meant = new Set([...apart, ...apart.map(keyOf)]);
    for (const [f, v] of Object.entries(data)) if (v !== null && (refsIn(held[f]).length || marksIn(held[f]).length)) {
      const said = data[f] = await this.#tied(v, held[f], space, soon, marks), kept = refsIn(said), left = marksIn(said);
      for (const k of refsIn(held[f])) if (!kept.includes(k) && !meant.has(k)) { const e = await this.#get(k, { spaces: this.#near(space) }); lost.push({ name: k, why: `${id}: ${f} has {{${k}}}${e ? `, now ${clip(amount(e.data), BRIEF.clip.value)}` : ""}, and yours has not. Write {{${k}}} where its value goes, or give distinct_from: ["${k}"] if it should go.` }); }
      // A fact they may not know by name is not named here either.
      for (const m of new Set(marksIn(held[f]))) if (!left.includes(m) && !meant.has(m)) lost.push({ name: m, why: `${id}: ${f} has ${m}, a fact you cannot see, and yours has not. Write ${m} where its value goes, or give distinct_from: ["${m}"] if it should go.` });
    }
    return lost;
  }
  async #tied(text: JsonValue | undefined, was: JsonValue | undefined, space: string, soon: Map<string, string>, marks: Map<string, string>): Promise<JsonValue> {
    let out = JSON.stringify(text ?? null);
    const open: [as: string, ...says: (string | undefined)[]][] = [];
    const tie = (as: string, all: (string | undefined)[]) => { for (const says of all) { const at = says === undefined ? [] : out.split(JSON.stringify(says).slice(1, -1)); if (at.length === 2 && says!.length > 1 && !/[\p{L}\p{N}]$/u.test(at[0]!) && !/^[\p{L}\p{N}]/u.test(at[1]!)) { out = at.join(as); break; } } };
    for (const k of refsIn(was)) if (!refsIn(readJson(out)).includes(k)) { const near = this.#near(space), e = await this.#get(k, { spaces: near }); open.push([`{{${k}}}`, near.map((s) => soon.get(nameOf(s, k))).find((s) => s !== undefined), e ? amount(e.data) : undefined]); }
    // A fact the caller may not know by name has a mark instead, and the same goes for that.
    for (const [mark, says] of marks) if (strings(was).some((s) => s.includes(mark)) && !out.includes(mark)) open.push([mark, says]);
    // Where two say the same, the words do not tell which is meant.
    for (const [as, ...says] of open) tie(as, says.filter((x) => x !== undefined && !open.some(([other, ...theirs]) => other !== as && theirs.includes(x))));
    return readJson(out);
  }
  /** What someone changed between two versions, who may read it included. */
  #between(old: Version, now: Version, kind: CompiledKind, hidden = "this part changed in a way you cannot see; read it again") {
    // What changed where they have only a mark is not told, but that it did is.
    const unseen = Object.keys({ ...old.data, ...now.data }).some((f) => canonical(old.data[f] ?? null) !== canonical(now.data[f] ?? null) && alike(old.data[f], now.data[f]));
    return [delta(old.data, now.data, kind), ...ABOUT.filter((f) => canonical(old[f]) !== canonical(now[f])).map((f) => `${f}: ${old[f]} → ${now[f]}`), unseen ? hidden : ""].filter(Boolean).join("; ") || "details changed";
  }
  #overtaken(id: string, rev: number | undefined, now: Version, old: Version | undefined, kind: CompiledKind, is: string, mine = ""): Why {
    if (!old) { const none = rev === undefined ? "Name the revision you read." : `${id} has no revision ${rev}.`; return { says: is, brief: none, full: (way) => `${none} ${is}\nIf that is the one, write to ${way}.` }; }
    const says = flat(this.#between(old, now, kind)), brief = `${id} changed after you read @${rev}.`;
    return { says, brief, full: (way) => `${brief} It is now ${now.citation}: ${says}${mine ? `\nYours would make it: ${clip(mine, BRIEF.clip.change)}` : ""}\nDecide which holds, then write to ${way}.` };
  }
  /**
   * May a refusal give the numbers of these versions? To name a revision is to have read it, so a number goes only with all that the version says.
   * Gives nothing when it may, and otherwise where to read them, for a message without numbers.
   */
  async #unread(list: { e: Pick<Entry, "space" | "key" | "citation">; says: string }[], times: string[] = []): Promise<string> {
    const where: string[] = [];
    if (list.reduce((n, { says }) => n + says.length, 0) > BRIEF.clip.change) for (const { e } of list) for (const at of [undefined, ...times]) if ((await this.#get(e.key, { spaces: [e.space], at }))?.citation === e.citation) {
      where.push(`${nameOf(e.space, e.key)}${at ? ` at ${dated(at)}` : ""}`); break;
    }
    // One that no day shows, as another hides it for all its time, is told in full.
    if (where.length && where.length === list.length) return `Read ${[...new Set(where)].join(" and ")}`;
    for (const { e } of list) this.#shown.add(e.citation);
    return "";
  }
  /** Versions in force or scheduled, a line each, or where to read them. */
  async #versions(list: Entry[]): Promise<{ lines: string; read: string }> {
    const all = list.map((e) => ({ e, says: textOf(e, this.kb.schema.kind(e.kind)) }));
    return { lines: all.map(({ e, says }) => `${e.citation}${when(e.valid.from, e.valid.to, e.override)} says: ${says}`).join("\n"), read: await this.#unread(all, timesOf(list)) };
  }
  /** All that a version of the past said. */
  #said(v: Version) { const kind = this.kb.schema.kind(v.kind); return kind.inline && v.data.value !== undefined ? amount(v.data) : flat(delta({}, v.data, kind)); }
  /** What an edit of an entry with nothing in force or to come could bring back, the newest text first. Where all of it was taken back, that is a version without text. */
  async #over(space: string, key: string, past: Version[], how?: { override: boolean; correct: boolean }): Promise<Over[]> {
    const list = (await this.kb._ended(this.actor, space, key, how)).flatMap(({ rev, from, to }) => { const v = past.find((r) => r.rev === rev); return v ? [{ v, from, to }] : []; });
    return list.length ? list : past.slice(0, 1).map((v) => ({ v: { ...v, data: {} }, from: null, to: null }));
  }
  /** Asks which text is to come back. */
  async #which(at: { space: string; key: string }, over: Over[]): Promise<string> {
    const about = ABOUT.filter((f) => new Set(over.map(({ v }) => canonical(v[f]))).size > 1);
    const all = over.map(({ v, from, to }) => ({ e: { ...at, citation: v.citation }, line: `${v.citation}${when(from, to, v.override)}`, says: [this.#said(v), ...about.map((f) => `${f}: ${v[f]}`)].join("; ") }));
    const read = await this.#unread(all, over.flatMap(({ from, to }) => [from, to && new Date(Date.parse(to) - 1).toISOString()]).filter((t) => t !== null)), [first, ...others] = all.map(({ e }) => e.citation);
    return `${nameOf(at.space, at.key)} has ended, and either of two texts could come back.\n${read ? `${read}, then write to the revision of the one you mean, with the other in replaces.` : `${all.map(({ line, says }) => `${line} said: ${says}`).join("\n")}\nWrite to ${first}, or to ${others.join()} with replaces: ${JSON.stringify([first])}.`}`;
  }
  async #behind(e: Entry) { const t = await this.kb.trace(this.actor, e.key, { spaces: [e.space] }).catch(() => null); return t ? ` (${e.trust === "human" ? "checked by a person; " : ""}${origin(t)})` : ""; }
  /** The one kind these fields fit. */
  #kindFor(data: Json, space: string): string {
    const type = typeOf(space), given = Object.keys(data), fit = [...this.kb.schema.kinds.values()].filter((k) => k.spaces.includes(type) && k.required.every((f) => f in data) && given.every((f) => k.fields[f]));
    // The fewest fields left over is the closest fit, and a bare value is a fact.
    const best = fit.find((k) => k.name === "fact" && data.value !== undefined) ?? (fit.length === 1 ? fit[0] : undefined);
    if (!best) throw new AkbError("INVALID", `${fit.length ? `these fields fit ${fit.map((k) => k.name).join(" and ")}; say which kind` : `no kind has ${given.length ? `the fields ${given.join(", ")}` : "nothing in it; give value or data"}`}\n${(fit.length ? fit : [...this.kb.schema.kinds.values()].filter((k) => k.spaces.includes(type))).map((k) => shape(k)).join("\n")}`);
    return best.name;
  }
  /** What else this change touches: what shows it, what rests on it, what still quotes the old value, and reports it settles. */
  async #after(o: Extract<ContentOp, { op: "update" }>, was: Version, shown: string, live: Entry[], ops: ContentOp[], said: string[]) {
    const { key, space = MAIN } = o, kind = this.kb.schema.kind(was.kind), now = await this.#get(key, { spaces: [space] });
    const t = await this.kb.trace(this.actor, key, { spaces: [space] }), shows = shown ? t?.shown_in ?? [] : [], touched = ops.map(nameIn), rest = (t?.used_by ?? []).filter((u) => { const n = named(u); return !n || !touched.includes(nameIn(n)); });
    if (shows.length) said.push(`${shown} in ${shows.slice(0, BRIEF.names).join(", ")}${shows.length > BRIEF.names ? ` and ${shows.length - BRIEF.names} more` : ""}.`);
    // As it will stand once this change applies, as stored, which is how `was` was read.
    const then = rest.length ? await this.#get(key, { spaces: [space], raw: true, ...(o.valid?.from ? { at: o.valid.from } : {}) }) : null, view = new View(this.kb.schema);
    if (rest.length && (!then || view.says(was.kind, was) !== view.says(then.kind, then))) said.push(`These rest on ${nameOf(space, key)}; see if they still hold: ${rest.join(", ")}`);
    if (now && kind.inline && amount(was.data) !== amount(now.data) && amount(was.data).length > BRIEF.some) {
      // Text that repeats the old value in words does not follow the fact. Find it while someone knows why it changed.
      const old = amount(was.data).toLowerCase(), hits = await this.search(`${key.replace(/[._-]+/g, " ")} ${was.title}`, { spaces: this.#near(space), limit: BRIEF.stillSays }), quotes: string[] = [];
      for (const h of hits) if (h.key !== key) { const e = await this.kb.get(this.actor, h.key, { spaces: [h.space], raw: true }); if (e && new RegExp(`(?<![\\p{L}\\p{N}])${old.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "u").test(JSON.stringify(e.data).toLowerCase())) quotes.push(e.citation); }
      if (quotes.length) said.push(`These still say "${amount(was.data)}": ${quotes.slice(0, BRIEF.names).join(", ")}${quotes.length > BRIEF.names ? ` and ${quotes.length - BRIEF.names} more` : ""}. Fix them, or embed {{${key}}}.`);
    }
    // Settled once no version in force or scheduled carries the mark any more. One that is only hidden for a while still does.
    if (was.flagged && !live.some((e) => e.flagged)) {
      const settled = new Set<string>(), left = new Set<string>();
      // What a person reported stays open until a person settles it.
      for (const s of (await this.worklist()).signals) if (s.key === key && s.space === space) await this.kb.closeSignal(this.actor, s.id).then(() => settled.add(s.kind), (e: unknown) => { if (!(e instanceof AkbError && e.code === "DENIED")) throw e; left.add(s.kind); });
      if (settled.size) said.push(`Report closed: ${[...settled].join(", ")}.`);
      if (left.size) said.push(`Left open for a person to settle: ${[...left].join(", ")}.`);
    }
  }
  /** Adds what the agent needs to act on a refusal without another call. */
  async #explain(e: unknown): Promise<never> { throw e instanceof AkbError ? allOf(await this.#explained(e.all ?? [e])) : e; }
  /** What else would refuse these, had they been sent. */
  async #problems(subs: Sub[], without: string[]): Promise<AkbError[]> { return subs.length ? this.#explained(await this.kb._problems(this.#send(subs, without))) : []; }
  async #explained(list: AkbError[]): Promise<AkbError[]> {
    const out: AkbError[] = [];
    for (const e of list) {
      if (e.code !== "COMPETING") { out.push(e); continue; }
      const all = alikeIn(e), lines: string[] = [], found = new Map<string, { e: Entry; says: string }>();
      for (const x of all) { const n = named(x.existing), had = n && await this.#get(n.key, { spaces: [n.space] }); if (had) found.set(x.existing, { e: had, says: textOf(had, this.kb.schema.kind(had.kind)) }); }
      const read = await this.#unread([...found.values()]);
      for (const x of all) { const had = found.get(x.existing), n = named(x.existing); lines.push(`${x.wrote} reads like ${had ? read ? `${nameOf(had.e.space, had.e.key)}: ${clip(had.says, BRIEF.clip.comment)}` : `[${had.e.citation}] ${had.says}` : n ? nameOf(n.space, n.key) : x.existing}`); }
      out.push(new AkbError("COMPETING", `${lines.join("\n")}\nSame topic: ${read ? `${read.replace("R", "r")}, then write` : "write"} to that key instead. Different: repeat with distinct_from.`, e.detail));
    }
    return out;
  }

  /**
   * State what is true. Creates the entry, updates it if it says something else, or confirms it if it already says this.
   * This replaces what the entry says now, read or not: `replaced` tells what that was. To be stopped when someone else changed it, use `write`.
   * Policy, evidence and lookalike checks apply as they do to any change.
   */
  async learn(l: Learn): Promise<Learned> {
    const base = ({ ops: [op] }: Sub) => op && "base" in op ? op.base : undefined;
    let next = await this.#learning(l), result: SubmitResult | undefined;
    for (let left = LEARN_TRIES; !result;) {
      if (next.wrong.length) throw allOf([...next.wrong, ...await this.kb._problems(this.#send([next.sub], []))]);
      try { result = must((await this.#send([next.sub]))[0], "a result"); }
      catch (e) {
        if (!(e instanceof AkbError) || e.code !== "STALE_BASE" || !--left) throw e;
        // Someone changed it since it was read here, so this is worked out anew from what it says now. Where it was not, the refusal has another reason.
        const was = base(next.sub); next = await this.#learning(l);
        if (base(next.sub) === was) throw e;
      }
    }
    const { sub, held, wrong: _, ...said } = next;
    return { ...result, ...said, ...await this.#applied(must(sub.ops[0], "a change"), result, held) };
  }
  /** From when until when one change applies, to whom, and what gave way to it. */
  async #applied(op: ContentOp, { seq, citations }: SubmitResult, held?: Version): Promise<Pick<Learned, "from" | "until" | "temporary" | "audience" | "replaced" | "note">> {
    const audience = (op.op === "create" ? op.audience : op.op === "update" ? op.set.audience : undefined) ?? held?.audience ?? DEFAULT_AUDIENCE;
    const valid = op.op === "create" || op.op === "update" ? op.valid : undefined, override = op.op === "update" && op.override === true, iso = (t?: string) => t ? toTime(t) : null;
    if (seq === null) return { from: iso(valid?.from), until: iso(valid?.to), temporary: override, audience, replaced: [] };
    const stood = (after: number) => this.kb._versions(this.actor, op.space ?? MAIN, op.key, { after, at: seq }), [{ live: had }, { live: has, now }] = await Promise.all([stood(seq - 1), stood(seq)]), made = has.filter((e) => citations.includes(e.citation));
    // The caller has all of it: what it sent, and in `previous` what was there before.
    const sent: Json = op.op === "create" ? op.data : op.op === "update" ? op.set.data ?? {} : {}, title = op.op === "create" ? op.title : op.op === "update" ? op.set.title : undefined, equal = (a?: JsonValue, b?: JsonValue) => canonical(a ?? null) === canonical(b ?? null);
    for (const e of made) if (op.op === "create" || (held && [title, held.title].includes(e.title) && Object.entries(e.data).every(([f, v]) => equal(v, sent[f]) || equal(v, held.data[f])))) this.#knows(e, covers(e, now), has, now);
    const gone = had.filter((e) => !has.some((x) => x.citation === e.citation && x.valid.from === e.valid.from && x.valid.to === e.valid.to)), unread = (e: Version) => !this.#shown.has(e.citation), set = op.op === "update" ? op.set : undefined;
    // Wordings are only added to.
    const over = !!set && !!held && unread(held) && (Object.entries(sent).some(([f, v]) => f !== "phrasings" && held.data[f] !== undefined && !equal(v, held.data[f])) || ABOUT.some((f) => set[f] !== undefined && !equal(set[f], held[f])));
    const more = set ? gone.filter((e) => e.citation !== held?.citation && unread(e) && !made.some((m) => equal(m.data, e.data))).map((e) => { const says = this.#said(e), at = when(e.valid.from, e.valid.to, e.override); return says.length > BRIEF.clip.change ? `${nameOf(e.space, e.key)}${at}, which read shows with known: ${seq - 1}${e.valid.from ? ` and at: ${day(e.valid.from)}` : ""}` : `${e.citation}${at}, which said: ${says}`; }) : [];
    const note = over || more.length ? { note: `replaced other text: ${[...(over ? ["see previous"] : []), ...more].join("; ")}` } : {};
    return { from: made[0] ? made[0].valid.from : iso(valid?.from), until: made[0] ? (made.at(-1) ?? made[0]).valid.to : iso(valid?.to), temporary: made[0]?.override ?? override, audience: made[0]?.audience ?? audience, replaced: [...new Set(gone.map((e) => e.citation))], ...note };
  }
  /** What `learn` will send, and what it can say already. */
  async #learning(l: Learn): Promise<{ sub: Sub; held?: Version; /** Why it cannot be done unseen. */ wrong: AkbError[] } & Pick<Learned, "key" | "previous" | "unchanged">> {
    const wrong: AkbError[] = [], space = l.space ?? MAIN, evidence = proofOf(l.source);
    // The number a change with dates builds on is taken from here, before any text is read. Text can then be newer than that number, which the guard refuses, but never older.
    let stands = l.valid && await this.kb._versions(this.actor, space, l.key);
    const at = l.valid?.from && stands ? startOf(stands.now, l.valid) : undefined;
    const data: Json = { ...checked(JsonObject, tidy(l.data ?? {}), "data"), ...(l.value !== undefined ? { value: l.value } : {}), ...(l.unit !== undefined ? { unit: l.unit } : {}) };
    const sub = (op: ContentOp, why: string): Sub => ({ ops: [{ ...op, space }], reason: l.reason ?? why, evidence, ...(l.run ? { run: l.run } : {}) });
    const was = await this.#get(l.key, { spaces: [space], raw: true, ...(at ? { at } : {}) });
    if (stands && was && was.key !== l.key) return this.#learning({ ...l, key: was.key });
    // Ended or scheduled entries still own their key, so they are updated rather than created again.
    const past = await this.kb.history(this.actor, was?.key ?? l.key, { space });
    if (!was && past.length) stands ||= await this.kb._versions(this.actor, space, l.key);
    // What is added goes to the version that the engine edits. With dates that is the standing one, also under a temporary one. Without, it is the one in force, or else the first to come.
    const meant: Version | undefined = stands ? meantBy(stands.live, undefined, false, stands.now, l.valid) : was ?? undefined;
    const over = meant || past.some((r) => r.live) ? [] : apartIn(await this.#over(space, was?.key ?? l.key, past), l, data, l.phrasings?.length ? ["phrasings"] : []), newest = past.find((r) => r.live) ?? over[0]?.v;
    const ways = (held?: Json) => { if (l.phrasings?.length) data.phrasings = [...new Set([...textsIn(held?.phrasings), ...l.phrasings])]; };
    if (!was && !past.length) {
      ways();
      const kind = l.kind ?? "fact";
      return { sub: sub({ op: "create", key: l.key, kind, title: l.title ?? titleOf(l.key), audience: l.audience, tags: l.tags, pinned: l.pinned, valid: l.valid, distinct_from: l.distinct_from, data }, `Learned ${nameOf(space, l.key)}`), wrong, key: l.key, previous: null, unchanged: false };
    }
    const held = meant ?? must(newest, "a version"), key = was?.key ?? l.key;
    if (l.kind && l.kind !== held.kind) throw new AkbError("EXISTS", `${nameOf(space, key)} is already a ${held.kind}; supersede it to change what kind of entry it is`, { existing: held.citation });
    ways(held.data);
    if (over.length > 1) wrong.push(new AkbError("CONFLICT", await this.#which({ space, key }, over)));
    if (l.audience !== undefined) {
      // What it leaves as it was would be shown to more people than its author wrote it for.
      const stays = Object.keys(held.data).some((f) => !(f in data)) || (l.title === undefined && wordsOf(held.title) !== wordsOf(key));
      if (stays && !this.#shown.has(held.citation) && !this.kb.schema.canRead(l.audience, held.audience)) {
        const { live } = stands || await this.kb._versions(this.actor, space, key), says = flat(delta({}, held.data, this.kb.schema.kind(held.kind)));
        const read = await this.#unread([{ e: { ...held, space, key }, says }], [...timesOf(live), ...past.filter((r) => r.rev === held.rev).map((r) => r.at)]);
        wrong.push(new AkbError("CONFLICT", `${read ? `${nameOf(space, key)} is for ${held.audience} readers. ${read}.` : `${held.citation} is for ${held.audience} readers and says: ${says}`}\nIf ${l.audience} readers may see what you leave of that, write it to ${read ? "the revision it gives" : held.citation} with audience.`));
      }
    }
    const cut = await this.#tie(nameOf(space, key), data, held.data, space, l.distinct_from, undefined, marksIn(held.data).length ? await this.kb._marks(this.actor, space, key, held.rev) : undefined);
    if (cut.length) wrong.push(new AkbError("CONFLICT", cut.map((x) => x.why).join("\n")));
    const differs = (f: string, v?: JsonValue) => canonical(held.data[f]) !== canonical(v);
    const same = was && !l.valid && !Object.entries(data).some(([f, v]) => differs(f, v)) && (l.title ?? was.title) === was.title && (l.audience ?? was.audience) === was.audience
      && (!l.tags || canonical([...new Set(l.tags)].sort()) === canonical(was.tags)) && (l.pinned ?? was.pinned) === was.pinned;
    // Without dates, this edits the version in force, a temporary one included. With dates, it states the standing rule from then on.
    // That may replace scheduled versions, so it names the newest, unless the dates are within the time of one version.
    const replaced = ({ now, live }: { now: string; live: Entry[] }, { from, to }: { from?: string; to?: string }) => {
      const start = startOf(now, { from }), own = live.filter((e) => !e.override), alone = own.some((e) => e.rev === held.rev && covers(e, start)) && (!from || toTime(from) >= now) && !besides(own, held.rev, start, to).length;
      return alone ? held.rev : Math.max(...live.map((e) => e.rev));
    };
    const base = stands?.live.length && l.valid ? replaced(stands, l.valid) : held.rev;
    if (same) return { sub: sub({ op: "verify", key, base }, `Confirmed ${nameOf(space, key)}`), held, wrong, key, previous: { citation: held.citation, title: held.title, data: held.data }, unchanged: true };
    // `display` is the old value in words, so it goes when the value does.
    if (held.data.display !== undefined && !("display" in data) && ["value", "unit"].some((f) => f in data && differs(f, data[f]))) data.display = null;
    const set = { ...(l.title !== undefined ? { title: l.title } : {}), ...(l.audience !== undefined ? { audience: l.audience } : {}), ...(l.tags ? { tags: l.tags } : {}), ...(l.pinned !== undefined ? { pinned: l.pinned } : {}), data };
    return { sub: sub({ op: "update", key, base, valid: l.valid, override: l.valid ? undefined : was?.override, distinct_from: namesIn(l.distinct_from), set }, `Updated ${nameOf(space, key)}`), held, wrong, key, previous: { citation: held.citation, title: held.title, data: held.data }, unchanged: false };
  }

  /**
   * Keep something in this caller's own space. Plain text and episodes expire; lessons and preferences stay.
   * A preference replaces the earlier one on the same topic.
   */
  async remember(what: string | Memory, opts: { space?: string; reason?: string; tags?: string[] } = {}): Promise<SubmitResult & { key: string; space: string }> { const { sub, ...said } = await this.#noting(what, opts); return { ...(await this.#send([sub]))[0]!, ...said }; }
  /** The kind a memory is, and the private space it goes to. */
  #home(data: Memory, given?: string): { kind: string; space: string } {
    const kind = "topic" in data ? "preference" : "do" in data ? "lesson" : "summary" in data ? "episode" : "observation";
    const allowed = this.kb.schema.kind(kind).spaces, space = given ?? this.#own().find((s) => allowed.includes(typeOf(s)));
    if (!space) throw new AkbError("INVALID", `this caller has no private space for a ${kind}; give it one of type ${allowed.join(" or ")}, such as ${allowed[0]}:42`, { spaces: this.actor.spaces ?? [MAIN] });
    return { kind, space };
  }
  async #noting(what: string | Memory, opts: { space?: string; reason?: string; tags?: string[] }): Promise<{ sub: Sub; key: string; space: string }> {
    const data = typeof what === "string" ? { text: what } : what, { kind, space } = this.#home(data, opts.space);
    const reason = opts.reason ?? "Noted during work";
    if ("topic" in data) {
      const key = `preference.${slugOf(data.topic)}`;
      const { sub, held: _, wrong, ...said } = await this.#learning({ key, kind, title: data.topic, data, space, reason, tags: opts.tags });
      if (wrong.length) throw allOf(wrong);
      return { sub: { ...sub, spelled: key !== `preference.${wordsOf(data.topic)}` }, ...said, space };
    }
    const key = `${kind}.${lettersOf(uuidv7(Date.now()))}`, title_ = [...("do" in data ? data.when : "summary" in data ? data.summary : data.text).replace(/\s+/g, " ").trim()].slice(0, BRIEF.clip.value).join("").trim();
    // The text may mention a version, which is fine; a title may not hold one.
    const title = title_ && !versionIn(title_, { allow: this.kb.schema.names.allow }) ? title_ : kind.charAt(0).toUpperCase() + kind.slice(1);
    return { sub: { ops: [{ op: "create", space, key, kind, title, tags: opts.tags, data }], reason }, key, space };
  }
  /** What this caller remembers about something, from its private spaces only. */
  async recall(query: string, opts: { also?: string[]; kind?: string; limit?: number; spaces?: string[]; situation?: Situation } = {}): Promise<Entry[]> {
    const spaces = opts.spaces ?? this.#own();
    if (!spaces.length) return [];
    const hits = await this.kb.search(this.actor, query, { ...opts, spaces });
    return (await Promise.all(hits.map((h) => this.#get(h.key, { spaces: [h.space] })))).filter((e) => e !== null);
  }
  /** Turn a private memory into shared knowledge. It passes the same policy as any change, so give a `source` beyond the memory itself. */
  async promote(memory: string, to: Learn, opts: { space?: string } = {}): Promise<Learned> {
    const spaces = opts.space ? [opts.space] : this.#own(), found = await this.kb.get(this.actor, memory, { spaces });
    if (!found) throw new AkbError("NOT_FOUND", `no memory ${memory}`);
    return this.learn({ ...to, source: [...proofOf(to.source), { type: "entry", ref: found.citation }], reason: to.reason ?? `Promoted from ${found.citation}` });
  }
  /** Private spaces this caller names outright. A wildcard grants access but does not say which one is meant. */
  #own(): string[] {
    return (this.actor.spaces ?? []).filter((s) => !s.endsWith(":*") && ["agent", "user", "session"].includes(typeOf(s)));
  }
}
/** Which of `n` things a part shows, and how many come after it. */
function paged(n: number, size: number, part: number) { const last = Math.max(Math.ceil(n / size), 1), from = (Math.min(part, last) - 1) * size, to = Math.min(from + size, n); return { from, to, rest: n - to, over: part > last }; }
/** What a change is about, with its space unless that is the shared one. */
const nameIn = (o: { space?: string; key: string }) => nameOf(o.space ?? MAIN, o.key);
/** `distinct_from` without marks, which only say here which fact should go. */
const namesIn = (list?: string[]) => list?.filter((k) => !marksIn(k).length);
/** The marks in what a caller reads, which stand for facts it may not know by name. */
const marksIn = (...said: (JsonValue | undefined)[]) => said.flatMap(strings).flatMap((s) => s.match(UNSEEN) ?? []);
/** When a period opens, as far as two changes made now can differ in it: empty if it has. */
const opens = (now: string, from?: string | null) => from && toTime(from) > now ? toTime(from) : "";
/** The day an edit takes its text from: its first, unless that is past. */
const startOf = (now: string, valid?: { from?: string }) => { const from = valid?.from && toTime(valid.from); return from && from > now ? from : now; };
/** The version an edit builds on: the one it names, or, when it gives dates, the one in force on the first of them. */
function meantBy(live: Entry[], rev: number | undefined, layer: boolean, now: string, valid?: { from?: string }): Entry | undefined {
  const start = startOf(now, valid), at = (e: Entry) => covers(e, start), later = (e: Entry) => (e.valid.from ?? "") > start, mine = live.filter((e) => e.rev === rev), own = live.filter((e) => e.override === layer), standing = live.filter((e) => !e.override);
  return !valid && mine[0]?.override === layer ? mine.find(at) ?? mine[0] : own.find(at) ?? (valid?.from ? undefined : own.find(later)) ?? standing.find(at) ?? standing.find(later) ?? live.filter((e) => e.valid.to && e.valid.to <= start).sort((a, b) => a.valid.to !== b.valid.to ? (a.valid.to! < b.valid.to! ? 1 : -1) : Number(b.override === layer) - Number(a.override === layer) || b.rev - a.rev)[0] ?? live[0];
}
/** The texts that could come back, or only the newest where the change says itself all that they differ in. `grows` names the lists it only adds to. */
function apartIn(over: Over[], given: Pick<Write, (typeof ABOUT)[number]>, data: Json, grows: string[]): Over[] {
  const left = (v: Version) => canonical([ABOUT.map((f) => given[f] === undefined ? v[f] : null), Object.fromEntries(Object.entries(v.data).filter(([f]) => !(f in data) || grows.includes(f)))]);
  return new Set(over.map(({ v }) => left(v))).size > 1 ? over : over.slice(0, 1);
}
const namesOf = (ops: ContentOp[]) => ops.map((o) => `${o.op === "retire" ? "end of " : ""}${nameIn(o)}${o.op === "retire" ? when(o.from) : o.op === "verify" ? "" : when(o.valid?.from, o.valid?.to, o.override)}`).join(", ");
const waiting = (r: SubmitResult, ops: ContentOp[]) => `Waiting for review by ${r.review_by.join(" or ") || "a person"}: ${namesOf(ops)}. Readers see no change until then.`;
const told = (done: string[], ended: string[], past: string[]) => [...(done.length ? [`Published ${done.join(", ")}.`] : []), ...(ended.length ? [`Ended ${ended.join(", ")}.`] : []), ...(past.length ? [`Corrected only the past: ${past.join(", ")}. It had ended and does not apply now; to bring it back, write to it without correct.`] : [])].join(" ");
/** Did this change nothing but what an ended version said? */
const pastOnly = (op: ContentOp, citation: string, live: Entry[]) => op.op === "update" && !!op.correct && !op.valid && !live.some((e) => e.citation === citation);
const noted = (r: SubmitResult, space: string) => r.status === "published" ? `Noted in ${space}.` : `Your note in ${space} waits for review.`;
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
/** All that a version says, on one line and without its citation. */
const textOf = (e: Entry, kind: CompiledKind) => flat(say(e, kind).replace(/^\[[^\]]*\] /, ""));
/** The times at which another version may be in force. */
const timesOf = (live: Entry[]) => live.flatMap((e) => [e.valid.from, e.valid.to]).filter((t) => t !== null);
/** The versions other than this one that apply at some time between these two. */
const besides = (own: Entry[], rev: number, start: string, to?: string) => own.filter((e) => e.rev !== rev && (!e.valid.to || start < e.valid.to) && (!to || (e.valid.from ?? "") < toTime(to)));
/** Is this version the one for that time? */
const covers = (e: Entry, at: string) => (e.valid.from ?? "") <= at && (!e.valid.to || at < e.valid.to);
/** From when, until when, and whether what stood before comes back. */
const when = (from?: string | null, to?: string | null, temporary = false) => `${temporary ? " temporarily" : ""}${from ? ` from ${day(from)}` : ""}${to ? ` until ${day(to)}` : ""}`;
/** Two changes of one call that would hold at the same time, so that one of them would be gone. */
function overlaps(list: Planned[]): Clash[] {
  const words = ({ op, was, spans }: Planned) => `${op.op === "retire" ? "an end" : op.op !== "verify" && "value" in (op.op === "update" ? op.set.data ?? {} : op.data) ? amount({ ...was?.data, ...(op.op === "update" ? op.set.data : op.data) }) : "a change"}${when(...spans![0]!, op.op !== "retire" && op.op !== "verify" && op.override)}`;
  const layer = (o: ContentOp) => o.op !== "verify" && o.op !== "retire" && (o.override ?? false);
  // One without dates is done first, and stays for the time that the other leaves it.
  const gives = (a: Planned, b: Planned) => a.yields && !a.spans!.every(([f, t]) => b.spans!.some(([g, u]) => g <= f && (!u || (!!t && t <= u))));
  return list.flatMap((a, i) => list.slice(i + 1).filter((b) => a.spans && b.spans && a.op.key === b.op.key && (a.op.space ?? MAIN) === (b.op.space ?? MAIN) && (a.op.op === "retire" || b.op.op === "retire" || layer(a.op) === layer(b.op))
    && a.spans.some(([f, t]) => b.spans!.some(([g, u]) => (!u || f < u) && (!t || g < t))) && !(gives(a, b) || gives(b, a)))
    .map((b) => ({ key: a.op.key, why: `${nameOf(a.op.space ?? MAIN, a.op.key)}: this call says ${words(a)} and ${words(b)}, which overlap. Give one a \`to\` or send only one.` })));
}
/** Changes to one version in one call become one change. Worked out apart, each would undo what the one before it added. */
function together(list: Named[]): Named[] {
  const out: Named[] = [];
  for (const c of list) {
    const id = nameOf(c.space, c.key), all = out.filter((o) => o.key === c.key && o.space === c.space), at = all.find((o) => o.from === c.from && o.to === c.to && o.temporary === c.temporary && (o.rev === c.rev || o.rev === undefined || c.rev === undefined));
    if (!at) {
      if (all.some((o) => [o, c].some((x) => x.add || x.asked_as))) throw new AkbError("INVALID", `${id}: adding to a list and changing another version of the entry need a call each`);
      // Those without dates come first, the lasting one before all, so that those with dates build on it.
      const next = c.from || c.to ? undefined : c.temporary ? all.find((o) => o.from || o.to) : all[0];
      out.splice(next ? out.indexOf(next) : out.length, 0, { ...c });
      continue;
    }
    const agree = (what: string, a?: JsonValue, b?: JsonValue) => { if (a !== undefined && b !== undefined && canonical(a) !== canonical(b)) throw new AkbError("INVALID", `${id}: this call gives ${what} twice, and not the same`); };
    const keep = <F extends keyof Named>(f: F) => { agree(f, at[f], c[f]); at[f] ??= c[f]; };
    for (const f of ["rev", "kind", "title", "value", "unit", "audience", "tags", "pinned", "replaces", "restore", "end", "correct"] as const) keep(f);
    for (const [f, v] of Object.entries(c.data ?? {})) agree(f, at.data?.[f], v);
    at.data = { ...at.data, ...c.data };
    for (const [f, items] of Object.entries(c.add ?? {})) at.add = { ...at.add, [f]: [...at.add?.[f] ?? [], ...items] };
    if (c.asked_as) at.asked_as = [...at.asked_as ?? [], ...c.asked_as];
    if (c.distinct_from) at.distinct_from = [...at.distinct_from ?? [], ...c.distinct_from];
  }
  return out;
}
/** Evidence as `learn` takes it. A bare text is a document. */
const proofOf = (source: Learn["source"]): Evidence[] => typeof source === "string" ? [{ type: "document", ref: source }] : source ? [source].flat() : [];
/** "document:returns memo" as evidence. The type is asked for, so a chat never passes for a document by accident. */
export function sourceOf(s: string | Evidence): Evidence {
  if (typeof s !== "string") return s;
  if (/^https?:\/\//.test(s)) return { type: "web", ref: s };
  const m = /^([a-z]+):\s*(.+)$/s.exec(s), type = EVIDENCE.find((t) => t === m?.[1]);
  if (!type) throw new AkbError("INVALID", `source "${clip(s, BRIEF.clip.name)}" must start with what it is: ${EVIDENCE.map((t) => `${t}:`).join(" ")}`);
  return { type, ref: m![2]!.trim() };
}
/** What a COMPETING refusal says reads alike. */
const alikeIn = ({ detail }: AkbError): { wrote: string; existing: string }[] => isJson(detail) && Array.isArray(detail.existing) ? detail.existing.filter(isJson).map((x) => ({ wrote: String(x.wrote), existing: String(x.existing) })) : [];
const NOTE_NEEDS = "a change without a key is a private note: its data is {text}, {when, do, because}, {topic, value} or {summary, outcome}";
/** Has it the texts that its kind of memory cannot do without? Its schema checks the rest. */
const isMemory = (d: Json): d is Json & Memory => ("topic" in d ? ["topic", "value"] : "do" in d ? ["do", "when"] : "summary" in d ? ["summary"] : ["text"]).every((f) => typeof d[f] === "string");
/** A few letters that stand for a text. */
const lettersOf = (s: string) => [...sha256(s).slice(0, HASH_LETTERS)].map((h) => "abcdefghijklmnop"[parseInt(h, HEX)]).join("");
const AMOUNT = new RegExp(`^(-?\\d+(?:\\.\\d+)?)(?:\\s*([\\p{L}%€$£][\\p{L}%€$£ /]{0,${MOST.unit}}))?$`, "u");
/** "45 days" as a value and a unit, the way an agent reads it back. Changes `data`. A clock time such as "4 pm" stays as written. */
function amountIn(data: Json, held?: Json) {
  const m = typeof data.value === "string" ? AMOUNT.exec(data.value.trim()) : null;
  // An amount in words of its own, such as "2 weeks (14 days)" or "free", does not take the old unit as well.
  if (held?.unit !== undefined && data.unit === undefined && !m && (typeof data.value === "boolean" || (typeof data.value === "string" && /\p{L}/u.test(data.value))) && data.value !== held.value) data.unit = null;
  if (!m || /^[ap]\.?m\.?$/i.test(m[2] ?? "") || (held && typeof held.value !== "number") || (!held && !m[2])) return;
  // Digits a number cannot hold, as in "0800" or a long account number, stay as written.
  if (String(Number(m[1])) !== (m[1]!.includes(".") ? m[1]!.replace(/\.?0+$/, "") : m[1])) return;
  if (m[2] && data.unit !== undefined && data.unit !== m[2]) return;
  data.value = Number(m[1]);
  if (m[2]) data.unit = m[2];
}
/** The title of an entry that was given none. */
const titleOf = (key: string) => { const words = key.replace(/[._-]+/g, " "); return words.charAt(0).toUpperCase() + words.slice(1); };
const plainOf = (topic: string) => topic.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").trim();
const wordsOf = (topic: string) => plainOf(topic).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
/** A key for a topic. What a key cannot spell, such as another script or "C++", is told apart by a few letters of its hash. */
function slugOf(topic: string): string {
  const plain = plainOf(topic), words = wordsOf(topic);
  if (words && words.length <= MOST.slug && !/[^a-z0-9\s._'-]/.test(plain)) return words;
  const mark = lettersOf(plain);
  return `${words.slice(0, MOST.slug).replace(/-+$/, "")}-${mark}`.replace(/^-/, "");
}
/** What can be remembered: an episode, a lesson or a preference, or an observation as plain text. */
export type Memory = { summary: string; outcome?: string } | { when: string; do: string; because?: string; /** Other ways to put the problem, for finding it again. */ phrasings?: string[]; /** When to bring it up again: files, commands, error codes or labels. */ triggers?: Trigger[] } | { topic: string; value: string } | { text: string };
