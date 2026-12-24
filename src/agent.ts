import type { Actor, Akb, Entry, Evidence, KindMap, ReadOptions, Submission, SubmitResult } from "./engine.ts";
import { versionIn } from "./kernel.ts";
import type { Json } from "./schema.ts";
import type { Situation, Trigger } from "./triggers.ts";
import { AkbError, canonical, sha256, uuidv7 } from "./util.ts";

export type Learned = SubmitResult & {
  key: string;
  /** What the entry said before, so an agent sees what it replaced. Null when the entry is new. */
  previous: { citation: string; data: Json } | null;
  /** True when the entry already said this. It was confirmed instead of rewritten. */
  unchanged: boolean;
};
export type Learn = {
  key: string;
  /** The value of a fact. For other kinds, use `data`. */
  value?: string | number | boolean; unit?: string;
  kind?: string; data?: Json; title?: string;
  /** Other ways people ask for this. Added to the ones the entry already has. */
  phrasings?: string[];
  /** Where this comes from: a document reference, or full evidence. */
  source?: string | Evidence | Evidence[];
  reason?: string; space?: string; audience?: string; tags?: string[]; pinned?: boolean;
  valid?: { from?: string; to?: string }; distinct_from?: string[]; run?: string;
};

/** A knowledge base as one caller sees it. The caller is fixed by the host; nothing here can change it. */
export class AkbAgent<K extends KindMap> {
  readonly kb: Akb<K>; readonly actor: Actor;
  constructor(kb: Akb<K>, actor: Actor) { this.kb = kb; this.actor = actor; }

  get<N extends keyof K & string>(key: string, opts?: ReadOptions & { kind?: N }): Promise<Entry<K[N]> | null> { return this.kb.get(this.actor, key, opts); }
  search(query: string, opts?: Parameters<Akb<K>["search"]>[2]) { return this.kb.search(this.actor, query, opts); }
  list(opts?: Parameters<Akb<K>["list"]>[1]) { return this.kb.list(this.actor, opts); }
  history(key: string, opts?: { space?: string }) { return this.kb.history(this.actor, key, opts); }
  submit(sub: Submission<K>) { return this.kb.submit(this.actor, sub); }
  check(citations: string[], reference: string, at?: string) { return this.kb.check(this.actor, { citations, reference, at }); }
  signal(s: Parameters<Akb<K>["signal"]>[1]) { return this.kb.signal(this.actor, s); }
  worklist() { return this.kb.worklist(this.actor); }
  /** Prompt-ready knowledge for a question, for what the caller is doing, or both. */
  context(query?: string, opts?: { also?: string[]; budget?: number; at?: string; spaces?: string[]; situation?: Situation }) { return this.kb.context(this.actor, { ...opts, query }); }

  /**
   * State what is true. Creates the entry, updates it if it says something else, or confirms it if it already says this.
   * Policy, evidence and lookalike checks apply as they do to any change.
   */
  async learn(l: Learn): Promise<Learned> {
    const space = l.space ?? "main", evidence = typeof l.source === "string" ? [{ type: "document" as const, ref: l.source }] : l.source ? [l.source].flat() : [];
    const data: Json = { ...l.data, ...(l.value !== undefined ? { value: l.value } : {}), ...(l.unit !== undefined ? { unit: l.unit } : {}) };
    const send = (op: object, why: string) => this.kb.submit(this.actor, { ops: [{ ...op, space } as any], reason: l.reason ?? why, evidence, ...(l.run ? { run: l.run } : {}) });
    const was = await this.kb.get(this.actor, l.key, { spaces: [space], raw: true, ...(l.valid?.from ? { at: l.valid.from } : {}) });
    // Ended or scheduled entries still own their key, so they are updated rather than created again.
    const past = await this.kb.history(this.actor, was?.key ?? l.key, { space });
    const newest = past.find((r) => r.live) ?? past[0];
    const ways = (held?: Json) => { if (l.phrasings?.length) data.phrasings = [...new Set([...(held?.phrasings as string[] | undefined) ?? [], ...l.phrasings])]; };
    if (!was && !past.length) {
      ways();
      const kind = l.kind ?? "fact", words = l.key.replace(/[._-]+/g, " ");
      const r = await send({ op: "create", key: l.key, kind, title: l.title ?? words[0]!.toUpperCase() + words.slice(1), audience: l.audience, tags: l.tags, pinned: l.pinned, valid: l.valid, distinct_from: l.distinct_from, data }, `Learned ${l.key}`);
      return { ...r, key: l.key, previous: null, unchanged: false };
    }
    const held = was ? { kind: was.kind as string, citation: was.citation, data: was.data as Json } : { kind: newest!.kind, citation: newest!.citation, data: newest!.data }, key = was?.key ?? l.key;
    if (l.kind && l.kind !== held.kind) throw new AkbError("EXISTS", `${key} is already a ${held.kind}; supersede it to change what kind of entry it is`, { existing: held.citation });
    ways(held.data);
    const differs = (f: string, v: unknown) => canonical(held.data[f]) !== canonical(v);
    const same = was && !l.valid && !Object.entries(data).some(([f, v]) => differs(f, v)) && (l.title ?? was.title) === was.title && (l.audience ?? was.audience) === was.audience
      && (!l.tags || canonical([...new Set(l.tags)].sort()) === canonical(was.tags)) && (l.pinned ?? was.pinned) === was.pinned;
    // Without dates, this edits the version in force, a temporary one included. With dates, it states the standing rule from then on.
    // That may replace scheduled versions, so it names the newest.
    const base = was && !(l.valid && newest) ? was.rev : newest!.rev;
    if (same) return { ...await send({ op: "verify", key, base }, `Confirmed ${key}`), key, previous: { citation: held.citation, data: held.data }, unchanged: true };
    // `display` is the old value in words, so it goes when the value does.
    if (held.data.display !== undefined && !("display" in data) && ["value", "unit"].some((f) => f in data && differs(f, data[f]))) data.display = null;
    const set = { ...(l.title !== undefined ? { title: l.title } : {}), ...(l.audience !== undefined ? { audience: l.audience } : {}), ...(l.tags ? { tags: l.tags } : {}), ...(l.pinned !== undefined ? { pinned: l.pinned } : {}), data };
    return { ...await send({ op: "update", key, base, valid: l.valid, override: l.valid ? undefined : was?.override, distinct_from: l.distinct_from, set }, `Updated ${key}`), key, previous: { citation: held.citation, data: held.data }, unchanged: false };
  }

  /**
   * Keep something in this caller's own space. Plain text and episodes expire; lessons and preferences stay.
   * A preference replaces the earlier one on the same topic.
   */
  async remember(what: string | Memory, opts: { space?: string; reason?: string; tags?: string[] } = {}): Promise<SubmitResult & { key: string; space: string }> {
    const data = typeof what === "string" ? { text: what } : what;
    const kind = "topic" in data ? "preference" : "do" in data ? "lesson" : "summary" in data ? "episode" : "observation";
    const allowed = this.kb.schema.kind(kind).spaces, space = opts.space ?? this.#own().find((s) => allowed.includes(s.split(":")[0]!));
    if (!space) throw new AkbError("INVALID", `this caller has no private space for a ${kind}; give it one of type ${allowed.join(" or ")}, such as ${allowed[0]}:42`, { spaces: this.actor.spaces ?? ["main"] });
    const reason = opts.reason ?? "Noted during work";
    if ("topic" in data) {
      const key = `preference.${slugOf(data.topic)}`;
      const note = { key, kind, title: data.topic, data, space, reason, tags: opts.tags };
      return { ...await this.learn(note).catch((e) => {
        // "C" and "C++" read alike because only their signs differ. The topics as written say they are two things.
        const like = e instanceof AkbError && e.code === "COMPETING" && key !== `preference.${wordsOf(data.topic)}` ? (e.detail as { existing: { existing: string }[] }).existing.map((h) => h.existing.replace(/^.*\/|@\d+$/g, "")) : [];
        if (!like.length) throw e;
        return this.learn({ ...note, distinct_from: like });
      }), space };
    }
    const key = `${kind}.${uuidv7(Date.now()).replaceAll("-", "")}`, gist = ("do" in data ? data.when : "summary" in data ? data.summary : data.text).replace(/\s+/g, " ").trim().match(/^.{0,80}/su)![0].trim();
    // The text may mention a version, which is fine; a title may not hold one.
    const title = gist && !versionIn(gist, { allow: this.kb.schema.names.allow }) ? gist : kind[0]!.toUpperCase() + kind.slice(1);
    const r = await this.submit({ ops: [{ op: "create", space, key, kind, title, tags: opts.tags, data } as any], reason });
    return { ...r, key, space };
  }
  /** What this caller remembers about something, from its private spaces only. */
  async recall(query: string, opts: { also?: string[]; kind?: string; limit?: number; spaces?: string[]; situation?: Situation } = {}): Promise<Entry[]> {
    const spaces = opts.spaces ?? this.#own();
    if (!spaces.length) return [];
    const hits = await this.kb.search(this.actor, query, { ...opts, spaces });
    return (await Promise.all(hits.map((h) => this.kb.get(this.actor, h.key, { spaces: [h.space] })))).filter((e) => e !== null) as Entry[];
  }
  /** Turn a private memory into shared knowledge. It passes the same policy as any change, so give a `source` beyond the memory itself. */
  async promote(memory: string, to: Learn, opts: { space?: string } = {}): Promise<Learned> {
    const spaces = opts.space ? [opts.space] : this.#own(), found = await this.kb.get(this.actor, memory, { spaces });
    if (!found) throw new AkbError("NOT_FOUND", `no memory ${memory}`);
    const given = typeof to.source === "string" ? [{ type: "document" as const, ref: to.source }] : to.source ? [to.source].flat() : [];
    return this.learn({ ...to, source: [...given, { type: "entry", ref: found.citation }], reason: to.reason ?? `Promoted from ${found.citation}` });
  }
  /** Private spaces this caller names outright. A wildcard grants access but does not say which one is meant. */
  #own(): string[] {
    return (this.actor.spaces ?? []).filter((s) => !s.endsWith(":*") && ["agent", "user", "session"].includes(s.split(":")[0]!));
  }
}
const plainOf = (topic: string) => topic.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").trim();
const wordsOf = (topic: string) => plainOf(topic).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
/** A key for a topic. What a key cannot spell, such as another script or "C++", is told apart by a few letters of its hash. */
function slugOf(topic: string): string {
  const plain = plainOf(topic), words = wordsOf(topic);
  if (words && words.length <= 100 && !/[^a-z0-9\s._'-]/.test(plain)) return words;
  const mark = [...sha256(plain).slice(0, 10)].map((h) => "abcdefghijklmnop"[parseInt(h, 16)]).join("");
  return `${words.slice(0, 100).replace(/-+$/, "")}-${mark}`.replace(/^-/, "");
}
/** What can be remembered: an episode, a lesson or a preference, or an observation as plain text. */
export type Memory = { summary: string; outcome?: string } | { when: string; do: string; because?: string; /** Other ways to put the problem, for finding it again. */ phrasings?: string[]; /** When to bring it up again: files, commands, error codes or labels. */ triggers?: Trigger[] } | { topic: string; value: string } | { text: string };
