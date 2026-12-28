import { stringify } from "yaml";
import { z } from "zod";
import { day } from "./brief.ts";
import { stripped, type Actor, type Akb, type Entry, type Evidence, type Grounds, type StoredOp } from "./engine.ts";
import { CORE_SCHEMA } from "./core-schema.ts";
import { HEX, LATEST, LOOK_BACK, MOST, PAGE } from "./limits.ts";
import { BUNDLE_FORMAT, DECISIONS, DEFAULT_AUDIENCE, ERASED, KEY, MAIN, UNAVAILABLE, UNSEEN, named, nameOf } from "./names.ts";
import { PAST_CORES, Schema, SchemaFile, checked, type Json, type JsonValue } from "./schema.ts";
import { REVIEW_UI } from "./review-ui.ts";
import { AkbError, canonical, must } from "./util.ts";
import { mapStrings } from "./view.ts";

/** One field of an entry, as text, before and after a change. */
export type FieldChange = { field: string; before: string | null; after: string | null;
  /** The two differ and would read the same, so both stand here as they are stored. */
  exact?: true };
export type EntryChange = { op: string; space: string; key: string; title: string; kind: string; audience: string; fields: FieldChange[];
  /** What a reviewer should know before deciding. */
  notes: string[];
  /** Entries that embed this one or rest on it. */
  affects: string[] };

/** A mark for something the reader may not see is numbered by version, which is no change to the text. */
const unnumbered = (v: JsonValue | undefined) => mapStrings(v, (s) => s.replace(UNSEEN, UNAVAILABLE));
/** Each item of a list has a line of its own, and further lines of one item are set in, so no two lists read alike by their line breaks. */
const shown = (v: JsonValue | undefined): string | null => v === undefined || v === null ? null : typeof v === "string" ? v : Array.isArray(v) ? v.map((x) => `- ${(typeof x === "string" ? x : JSON.stringify(x)).replaceAll("\n", "\n  ")}`).join("\n") : typeof v === "object" ? JSON.stringify(v, null, 2) : String(v);
/** What an eye can tell apart. */
const seen = (t: string | null) => t?.replace(/[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu, "") ?? "";
/** As it is stored, with every sign that does not show written out. */
const exact = (v: JsonValue | undefined) => v === undefined ? null : JSON.stringify(v).replace(/ {2,}|[^\S ]|[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, (s) => Array.from({ length: s.length }, (_, i) => `\\u${s.charCodeAt(i).toString(HEX).padStart(4, "0")}`).join(""));
const alike = (a: JsonValue | undefined, b: JsonValue | undefined) => a === undefined || b === undefined ? a === b : canonical(a) === canonical(b);
function beside(field: string, was: JsonValue | undefined, is: JsonValue | undefined): FieldChange {
  const a = unnumbered(was), b = unnumbered(is), before = shown(a), after = shown(b);
  return alike(a, b) || seen(before) !== seen(after) ? { field, before, after } : { field, before: exact(a), after: exact(b), exact: true };
}
function compare(before: Json, after: Json, name = (field: string) => field.replaceAll("_", " ")): FieldChange[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => !alike(unnumbered(before[f]), unnumbered(after[f]))).map((f) => beside(name(f), before[f], after[f]));
}
/** Parts of a change that `explain` puts in words of its own. Any other part, also one added later, is shown by its name. */
const WORDED = new Set(["op", "space", "key", "base", "kind", "title", "data", "set", "replaces", "distinct_from", "valid", "from", "correct", "override", "read"]);
const said = (r: { title: string; data: Json }): Json => ({ title: r.title, ...r.data });

/** Published changes this caller may see, newest first, as far back as a page waits for. */
async function* earlier<K extends object>(kb: Akb<K>, actor: Actor, before?: number) {
  for (let i = 0; i < LOOK_BACK; i++) {
    const list = await kb.published(actor, { limit: PAGE.published.most, before });
    yield* list;
    if (list.length < PAGE.published.most) return;
    before = list.at(-1)?.seq;
  }
}

type SchemaChange = Extract<StoredOp, { op: "schema" }>;
/** What a schema puts in force, with the core it extends, in parts that are compared one by one. */
function rules(s: Schema): Json {
  const yaml = (v: object) => stringify(v, { aliasDuplicateObjects: false, lineWidth: 0 });
  // Read as a file is, so that the parts of a rule stand in one order wherever it came from.
  const { policy } = checked(SchemaFile, { akb: BUNDLE_FORMAT, name: s.source.name, version: s.source.version, policy: s.policy }), told = (v: JsonValue) => v !== null && v !== false && !(Array.isArray(v) && !v.length);
  return { schema: `${s.source.name} ${s.source.version}`, audiences: yaml(Object.fromEntries(s.audiences().map((a) => [a, { reads: [...s.readable(a)] }]))), spaces: yaml(s.spaces), approval: yaml(s.approval), competing: s.competing, names: yaml(s.names), policy: yaml(policy ?? []),
    ...Object.fromEntries([...s.kinds.values()].map((k) => [`kind ${k.name}`, yaml(Object.fromEntries(Object.entries({ description: k.description, spaces: k.spaces, identity: k.identity, inline: k.inline, governed: k.governed, review_days: k.reviewDays, expires_days: k.expiresDays, required: k.required, fields: k.fields }).filter(([, v]) => told(v))))])) };
}
/** The schema that a published change replaced, or undefined when that is not to be found from here. */
async function replaced<K extends object>(kb: Akb<K>, actor: Actor, o: SchemaChange, seq: number): Promise<Schema | undefined> {
  const core = new Schema();
  if (o.base === core.digest || PAST_CORES.has(o.base)) return core;
  for await (const c of earlier(kb, actor, seq)) {
    const ops: readonly StoredOp[] = stripped(c.ops), was = ops.find((x) => x.op === "schema");
    // An owner sees every change of the schema, so the one before is the one replaced. Its digest differs once the core has changed since.
    if (was && (was.digest === o.base || actor.roles?.includes("owner"))) return new Schema(was.schema, true);
  }
  return undefined;
}
async function schemaChange<K extends object>(kb: Akb<K>, actor: Actor, o: SchemaChange, was?: { seq: number }): Promise<EntryChange> {
  const card: EntryChange = { op: "schema", space: "", key: "Schema and rules", title: "", kind: "schema", audience: "", notes: ["This changes what can be stored and who has to approve changes."], affects: [], fields: [] };
  const before = was ? await replaced(kb, actor, o, was.seq) : kb.schema;
  if (before) card.fields = compare(rules(before), rules(new Schema(o.schema, true)), (part) => part);
  if (before && !card.fields.length) card.notes.push("What is in force stays the same. Only how the schema is written differs.");
  if (!before) card.notes.push("What stood before this is not to be found from here, so the difference is not shown.");
  return card;
}

/** Where each version of an entry stands today, in words, by its number. */
async function standings<K extends object>(kb: Akb<K>, actor: Actor, space: string, key: string, past: readonly { rev: number; at: string; changeset: string }[]): Promise<Map<number, string>> {
  // As of the first event, so that versions which have ended since are among them.
  const { now } = await kb._versions(actor, space, key), { live: all } = await kb._versions(actor, space, key, { after: LATEST, at: 1 });
  const begun = (e: Entry) => !e.valid.from || e.valid.from <= now, over = (e: Entry) => !!e.valid.to && e.valid.to <= now, until = (e: Entry) => e.valid.to ? ` until ${day(e.valid.to)}` : "";
  const short = all.find((e) => e.override && begun(e) && !over(e)), out = new Map<number, string>();
  for (const rev of new Set(all.map((e) => e.rev))) {
    const mine = all.filter((e) => e.rev === rev).sort((a, b) => (a.valid.from ?? "") < (b.valid.from ?? "") ? -1 : 1), on = mine.find((e) => begun(e) && !over(e)), next = mine.find((e) => !begun(e)), starts = next?.valid.from ? `starts on ${day(next.valid.from)}${next.valid.to ? ` and ends on ${day(next.valid.to)}` : ""}` : "", last = mine.findLast(over)?.valid.to;
    if (on && short && !on.override) out.set(rev, `set aside${until(short)} by version ${short.rev}`);
    else if (on) out.set(rev, `in force${until(on)}${starts && `, and again ${starts}`}`);
    else out.set(rev, starts || `ended on ${day(last ?? now)}`);
  }
  // The rest stand nowhere any more: taken back, or overwritten for their whole time.
  const left = new Map(past.filter((r) => !out.has(r.rev)).map((r) => [r.changeset, r]));
  if (left.size) for await (const c of earlier(kb, actor)) {
    const r = left.get(c.id);
    if (r) { left.delete(c.id); if (c.undone) out.set(r.rev, "undone"); }
    if (!left.size || [...left.values()].every((x) => x.at > c.at)) break;
  }
  return out;
}

/** What each part of a change does, field by field. `was` is given for one already published. */
async function explain<K extends object>(kb: Akb<K>, actor: Actor, ops: readonly StoredOp[], was?: { seq: number; at: string }): Promise<EntryChange[]> {
  const grounds = await kb._grounds(actor, ops, was);
  return Promise.all(ops.map(async (o, i): Promise<EntryChange> => {
    if (o.op === "schema") return schemaChange(kb, actor, o, was);
    const space = o.space ?? MAIN, { kind, before, after, stale }: Grounds = must(grounds[i], "a part of a change"), notes: string[] = [], now = after ?? before;
    if (o.key === ERASED) return { op: o.op, space, key: o.key, title: "", kind, audience: "", fields: [], notes: ["The text was erased."], affects: [] };
    const made = o.op === "create" || o.op === "supersede" ? o : undefined, set = o.op === "update" ? o.set : undefined;
    const fields = o.op === "verify" ? [] : compare(before ? said(before) : {}, after ? said(after) : {});
    if (o.op === "supersede") for (const r of o.replaces) notes.push(r.key === ERASED ? "What this replaced was erased." : `Replaces ${nameOf(r.space ?? MAIN, r.key)}, which will point here.`);
    if (o.op === "update" && o.correct) notes.push("Corrects the past too: it takes the place of the old text for the whole time that applied.");
    if (o.op === "retire") notes.push(o.from ? `Stops applying on ${day(o.from)}.` : "Stops applying at once.");
    if (o.op === "verify") notes.push("Confirms that this still holds. Nothing in it changes.");
    if (!was) for (const s of stale) notes.push(`This was written for version ${s.base}${made ? ` of ${s.key}` : ""}, and what it would change now is version ${s.now}. Approving it will be refused if the two clash.`);
    const held: Json = before ? { tags: before.tags, pinned: before.pinned, audience: before.audience } : {};
    for (const [name, v] of Object.entries<JsonValue | undefined>({ ...o, ...set })) if (!WORDED.has(name) && v !== undefined) fields.push(beside(name.replaceAll("_", " "), held[name], v));
    if (after?.pinned) notes.push("Pinned: everyone who may read this gets it with every question, whatever they ask about.");
    if ("override" in o && o.override) notes.push("Overrides the standing version for as long as it applies.");
    if ("distinct_from" in o && o.distinct_from?.length) notes.push(`The author says this is a different topic from ${o.distinct_from.join(", ")}.`);
    const valid = "valid" in o ? o.valid : undefined;
    if (valid?.from || valid?.to) notes.push(`Applies${valid.from ? ` from ${day(valid.from)}` : ""}${valid.to ? ` until ${day(valid.to)}` : ""}.`);
    // Only as told: whoever may not read the version it is about gets the change without it.
    if (o.op === "update" && o.read) notes.push(`When the author read this, it applied${o.read.from ? ` from ${day(o.read.from)}` : ""}${o.read.to ? ` until ${day(o.read.to)}` : " without an end"}.${was ? "" : " Approving it will be refused if that has changed."}`);
    const found = was || made ? null : await kb.trace(actor, o.key, { spaces: [space] }), t = found && named(found.citation)?.key === o.key ? found : null;
    return { op: o.op, space, key: o.key, title: now?.title || o.key, kind, audience: now?.audience ?? DEFAULT_AUDIENCE, fields, notes, affects: [...new Set([...t?.shown_in ?? [], ...t?.used_by ?? []])] };
  }));
}

/** The body of a request, or undefined when it is too long. Reading stops there. */
async function bodyOf(request: Request): Promise<string | undefined> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const p of request.body ?? []) { size += p.length; if (size > MOST.reviewBytes) return undefined; parts.push(p); }
  const all = Buffer.concat(parts).toString("utf8");
  return all.length > MOST.review ? undefined : all;
}

const Words = z.string().trim().max(MOST.question);
const Id = z.string().min(1).max(MOST.id), Said = z.string().max(MOST.comment).default("");
const Asks = {
  review: z.strictObject({ id: Id, decision: z.enum(DECISIONS), comment: Said }),
  withdraw: z.strictObject({ id: Id }), settle: z.strictObject({ id: Id }), undo: z.strictObject({ id: Id, reason: Said }),
};
const page = (head: string, main: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Knowledge review</title>${head}</head>
<body><main>${main}</main></body></html>`;
const screen = (base: string) => page(`<script type="module" src="${base}/ui.js"></script>`, `<akb-review src="${base}" page></akb-review><noscript>This page needs JavaScript.</noscript>`);
const SIGN_IN = page("", "<h1>Knowledge review</h1><p>You are not signed in. Sign in, then open this page again.</p>");

/**
 * A screen where people approve, reject, look back and undo, as one `(Request) => Response` function: a page at `base`,
 * and the JSON it reads under `base/api`. `authenticate` says who is asking, from your own session. Null means 401.
 * It adds no rules: the engine decides who may do what, and the screen shows its answer.
 */
export function akbReview<K extends object>(kb: Akb<K>, opts: {
  authenticate(request: Request): Promise<Actor | null> | Actor | null;
  /** The path it is mounted under, such as "/knowledge". */
  base?: string;
  onError?(e: Error): void;
}): (request: Request) => Promise<Response> {
  const base = (opts.base ?? "").replace(/\/+$/, "");
  if (!/^(\/[A-Za-z0-9._~-]+)*$/.test(base)) throw new AkbError("INVALID", "base is a plain path such as /knowledge");
  const common = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
  const json = (status: number, body: object) => Response.json(body, { status, headers: common });
  const html = (status: number, body: string) => new Response(body, { status, headers: { ...common, "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY",
    "content-security-policy": "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" } });
  const whole = (v: string | null) => v && /^\d{1,15}$/.test(v) ? Number(v) : undefined;

  async function matching(actor: Actor, words: string) {
    const { normal } = PAGE.search, hits = await kb.search(actor, words, { limit: normal + 1 });
    return { matches: hits.slice(0, normal).map(({ citation, space, key, title, snippet }) => ({ citation, space, key, title, snippet })), more: hits.length > normal };
  }
  async function read(path: string, q: URLSearchParams, actor: Actor): Promise<object | null> {
    if (path === "pending") {
      const list = (await kb.pending(actor)).map((p) => ({ ...p, ops: stripped(p.ops) })), touches = (p: { ops: readonly StoredOp[] }) => p.ops.flatMap((o) => o.op === "schema" ? [] : [o, ...(o.op === "supersede" ? o.replaces ?? [] : [])].map((x) => nameOf(x.space ?? MAIN, x.key)));
      return { me: { id: actor.id }, changes: await Promise.all(list.map(async ({ ops, ...p }) => ({ ...p, mine: p.author === actor.id, entries: await explain(kb, actor, ops),
        /** Others waiting that touch the same entries. Only one of them can be approved as it stands. */
        rivals: list.filter((x) => x.id !== p.id && touches(x).some((k) => touches({ ops }).includes(k))).map((x) => ({ id: x.id, author: x.author, reason: x.reason })) }))) };
    }
    if (path === "published") {
      const list = await kb.published(actor, { limit: PAGE.published.normal, before: whole(q.get("before")) });
      return { may_undo: actor.kind === "human" && !!actor.roles?.some((r) => r === "owner" || r === "editor"), changes: await Promise.all(list.map(async ({ ops, ...p }) => ({ ...p, /** Its text is gone, so it cannot be undone. */ erased: p.reason === ERASED, entries: await explain(kb, actor, stripped(ops), p) }))), next: list.length === PAGE.published.normal ? list.at(-1)!.seq : null };
    }
    if (path === "attention") {
      const w = await kb.worklist(actor);
      return { reports: w.signals, stale: w.stale_changes, rejected: w.rejected_changes, basis: w.basis_changed, alike: w.may_compete, alike_total: w.may_compete_total, alike_at_least: w.may_compete_at_least, overdue: w.overdue_review, ending: w.ending_within_30_days, unchecked: w.public_but_not_human_checked };
    }
    // A name opens what it names. Anything else, and a name that leads nowhere for this caller, is looked for by its words.
    if (path === "find") {
      const words = checked(Words, q.get("words") ?? "");
      return await read("entry", new URLSearchParams({ key: words }), actor) ?? await matching(actor, words);
    }
    if (path === "entry") {
      const n = named(q.get("key") ?? "");
      if (!n || !KEY.test(n.key) || !kb.schema.hasSpace(n.space) || !kb._may(actor, n.space)) return null;
      const { space, key } = n, e = await kb._get(actor, key, { spaces: [space] });
      const past = await kb.history(actor, key, { space });
      if (!e && !past.length) return null;
      const t = e ? await kb.trace(actor, key, { spaces: [space] }) : null, stands = await standings(kb, actor, space, key, past);
      return { key, space, entry: e ? { citation: e.citation, title: e.title, kind: e.kind, audience: e.audience, trust: e.trust, stale: e.stale, flagged: e.flagged ?? [], basis_changed: e.basis_changed ?? [], valid: e.valid, fields: compare({}, e.data) } : null,
        sources: t?.sources ?? null as Evidence[] | null, reports: t?.reports ?? [], affects: [...new Set([...t?.shown_in ?? [], ...t?.used_by ?? []])],
        past: past.map((r, i) => ({ rev: r.rev, at: r.at, live: r.live, stands: stands.get(r.rev) ?? "no longer applies", author: r.author, reason: r.reason, approved_by: r.approved_by, erased: r.erased, fields: past[i + 1] ? compare(said(past[i + 1]!), said(r)) : compare({}, said(r)) })) };
    }
    return null;
  }
  async function act(path: string, body: unknown, actor: Actor): Promise<object | null> {
    if (path === "review") { const a = checked(Asks.review, body); return kb.review(actor, a.id, a.decision, a.comment); }
    if (path === "undo") { const a = checked(Asks.undo, body); if (!a.reason.trim()) throw new AkbError("INVALID", "say why"); return { seq: await kb.undo(actor, a.id, a.reason) }; }
    if (path === "withdraw") await kb.withdraw(actor, checked(Asks.withdraw, body).id);
    else if (path === "settle") await kb.closeSignal(actor, checked(Asks.settle, body).id);
    else return null;
    return { done: true };
  }
  /** Another site may make a signed-in browser send a request here. It cannot send JSON, or hide where it comes from. */
  const foreign = (r: Request) => {
    const site = r.headers.get("sec-fetch-site"), origin = r.headers.get("origin");
    if (!/^application\/json\b/i.test(r.headers.get("content-type") ?? "")) return true;
    return site ? site !== "same-origin" : !!origin && origin !== new URL(r.url).origin;
  };

  return async (request) => {
    const url = new URL(request.url), at = url.pathname.replace(/\/+$/, "");
    if (at !== base && !at.startsWith(`${base}/`)) return json(404, { error: "not found" });
    const path = at.slice(base.length);
    let actor: Actor | null = null;
    try { actor = await opts.authenticate(request); if (actor) kb.assertActor(actor); } catch (e) { actor = null; opts.onError?.(e as Error); }
    if (!actor) return request.method === "GET" && path === "" ? html(401, SIGN_IN) : json(401, { error: "Sign in to review." });
    try {
      if (request.method === "GET" && path === "") return html(200, screen(base));
      if (request.method === "GET" && path === "/ui.js") return new Response(REVIEW_UI, { headers: { ...common, "content-type": "text/javascript; charset=utf-8" } });
      const name = /^\/api\/([a-z]+)$/.exec(path)?.[1];
      if (name && request.method === "GET") { const r = await read(name, url.searchParams, actor); return r ? json(200, r) : json(404, { error: "not found" }); }
      if (name && request.method === "POST") {
        if (foreign(request)) return json(403, { error: "This request did not come from the review page." });
        const raw = await bodyOf(request);
        let body: unknown;
        try { body = raw === undefined ? undefined : JSON.parse(raw); } catch { body = undefined; }
        const r = await act(name, body, actor);
        return r ? json(200, r) : json(404, { error: "not found" });
      }
      return json(name || path === "" || path === "/ui.js" ? 405 : 404, { error: name ? "method not allowed" : "not found" });
    } catch (e) {
      if (e instanceof AkbError) return json(e.code === "DENIED" ? 403 : e.code === "NOT_FOUND" ? 404 : e.code === "INVALID" ? 400 : 409, { error: e.message, code: e.code });
      opts.onError?.(e as Error);
      return json(500, { error: "Something went wrong. Nothing was changed by this page." });
    }
  };
}
