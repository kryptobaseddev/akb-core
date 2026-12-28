import type { EventDetails, Tables } from "./ddl.ts";
import type { Json } from "./schema.ts";
import { topicOf } from "./kernel.ts";
import { CORE_SCHEMA } from "./core-schema.ts";
import { LATEST } from "./limits.ts";
import { ERASED, ERASED_KEY, KEY, SALT_ITEM, typeOf } from "./names.ts";
import { PAST_CORES, type Schema } from "./schema.ts";
import { marks, parsed, type Db, type RowOf } from "./sql.ts";
import { must, sha256 } from "./util.ts";
import { View, identityOf, referencesOf } from "./view.ts";

export type Logged = { e: Omit<Tables["akb_event"], "details" | "prev_hash" | "hash">; d: EventDetails };
/** What the log says less about, because an earlier release wrote it: how many records of each sort, and the last such change. */
export type OlderCover = { through: number; change_sets: number; reviews: number; reports: number; packages: number; erased: number };

// What the log keeps of a record: one hash over all of it. Its salt is in the record, so erasing the record takes the salt along,
// and the hash that stays cannot confirm a guess. Without a salt there is no hash, and the record counts as written by an earlier release.
/** What nobody can vouch for: release 0.8 or earlier may have done it after a newer one wrote here, or someone did it by hand. */
const MAYBE = "release 0.8 or earlier may have done this after a newer one used the store, or someone did it by hand. This does not prove damage, nor that there is none: compare with a backup, or ask who ran the older release";
type Of<T extends keyof Tables> = Tables[T];
const hashed = (salt: string, ...row: (string | number | null)[]) => sha256(salt + JSON.stringify(row));
const saltOf = (cs: Pick<Of<"akb_changeset">, "options">) => parsed(cs.options).salt;
const review = (r: Of<"akb_review">) => [r.changeset_id, r.reviewer_id, r.decision, r.comment, r.at];
const filed = (cs: Of<"akb_changeset">) => [cs.id, cs.ops, cs.reason, cs.evidence, cs.author_id, cs.author_kind, cs.run, cs.idempotency_key, cs.options, cs.created_at, cs.erased];
/** A change set as it was filed. Where it got to since is in the log in plain words. */
export const filedRow = (cs: Of<"akb_changeset">) => { const s = saltOf(cs); return s ? hashed(s, ...filed(cs)) : undefined; };
export const reviewRow = (cs: Pick<Of<"akb_changeset">, "options">, r: Of<"akb_review">) => { const s = saltOf(cs); return s ? hashed(s, ...review(r)) : undefined; };
export const whyRow = (cs: Pick<Of<"akb_changeset">, "options">, why: string | null) => { const s = saltOf(cs); return s ? hashed(s, why) : undefined; };
/** What erasing left of a change set, with its reviews, under its new salt. */
export const setLeft = (cs: Of<"akb_changeset">, reviews: Of<"akb_review">[]) => hashed(saltOf(cs) ?? "", ...filed(cs), ...reviews.map((r) => JSON.stringify(review(r))).sort());
const revisionLeft = (r: Of<"akb_revision">) => JSON.stringify([r.id, r.rev, r.title, r.audience, r.tags, r.pinned, r.layer, r.valid_from, r.valid_to, r.data, r.schema_digest, r.changeset_id, r.author_id, r.trust, r.recorded_at, r.salt, r.hash, r.erased_at]);
const leftHash = (e: Of<"akb_entry">, revisions: string[], spans: Omit<Of<"akb_publication">, "id">[]) => sha256(JSON.stringify([e.id, e.space, e.key, e.kind, e.topic, e.created_at, e.managed_by,
  ...revisions.sort(), ...spans.map((p) => JSON.stringify([p.revision_id, p.layer, p.valid_from, p.valid_to, p.published_seq, p.retired_seq])).sort()]));
/** What erasing left of an entry. All of it is still there to read, so this needs no salt. */
export const entryLeft = (e: Of<"akb_entry">, revisions: Of<"akb_revision">[], spans: Omit<Of<"akb_publication">, "id">[]) => leftHash(e, revisions.map(revisionLeft), spans);
/** A report as it was made. The salt is the part of its id after the dot; earlier releases had none, and wrote the id in the log. */
export const reportRow = (s: Omit<Of<"akb_signal">, "status">) => s.id.includes(".") ? hashed("", s.id, s.at, s.actor_id, s.kind, s.space, s.key, s.note, s.audience) : undefined;
/** A package with its items, one of which is the salt. */
export const packageRow = (p: Of<"akb_package">, items: Of<"akb_package_item">[]) => hashed("", p.name, p.version, p.digest, p.changeset_id, p.at, ...items.map((i) => JSON.stringify([i.item, i.hash])).sort());
export const began = (s: Of<"akb_schema">) => hashed("", s.seq, s.digest, s.body, s.at);

/** The kinds of space that people may erase. A schema may have allowed it once and not now. */
export const erasable = async (db: Db, schema: Schema) => new Set([schema.spaces, ...(await db.all("SELECT body FROM akb_schema")).map((s) => parsed(s.body).spaces ?? {})].flatMap((of) => Object.entries(of).filter(([, x]) => x.erasable).map(([type]) => type)));
/** What the log says was erased although it says too that it was in a space where nothing can be. Releases up to 0.8.0 did not log the space. */
export function wronglyErased(log: Logged[], may: Set<string>): string[] {
  const gone = new Set(log.flatMap(({ e, d }) => e.action === "space.erased" ? [...d.entries ?? [], ...Object.keys(d.sets ?? {}), ...d.gone ?? []] : [])), out: string[] = [];
  if (gone.size) for (const { e, d } of log) {
    if (!d.spaces) continue;
    const [one = ""] = d.spaces, none = !d.spaces.some((s) => may.has(s));
    for (const [i, id] of (d.entries ?? []).entries()) if (gone.has(id) && !may.has(d.spaces[i] ?? one)) out.push(`entry ${id}`);
    if (none && e.object_id && gone.has(e.object_id)) out.push(`change set ${e.object_id}`);
    if (none && e.action === "signal.opened" && d.row && gone.has(d.row)) out.push(`signal of change ${e.seq}`);
  }
  return out;
}

type Seqs = { entry_id: string; published_seq: number; retired_seq: number | null };
/** What the caller has read and checked by hash. */
type Held = {
  entries: Tables["akb_entry"][];
  revisions: AsyncIterable<{ r: Tables["akb_revision"]; data: Json }[]>;
  spans: Omit<Tables["akb_publication"], "id">[]; successors: Seqs[];
};
/** Reads the rows a list of ids is about, or all of them. */
type Those = <const Q extends string>(select: Q, by: string, ids: string[]) => Promise<RowOf<Q>[]>;

/**
 * The columns no hash covers, compared with what the log or a hashed column says about them. Gives a name for each row that differs.
 * `since` is the last change that was checked before: then only what changed after it is looked at.
 *
 * What an earlier release wrote has less in the log, and is counted in `older`. Nothing speaks for `akb_use`, `akb_cited`, `akb_vector`
 * and the id of a publication: test/recheck.test.ts holds the list, with the reasons.
 */
export async function recheck(db: Db, schema: Schema, log: Logged[], held: Held, those: Those, since?: number): Promise<{ bad: string[]; older: OlderCover; unvouched: string[] }> {
  const unvouched: string[] = [], bad = new Set<string>(), say = (ok: boolean, what: string) => { if (!ok) bad.add(what); };
  const bySeq = new Map(log.map((x) => [x.e.seq, x])), about = new Map<string, Logged[]>(), wrote = new Map<string, Logged>(), wiped = new Map<string, Set<string>>(), of = (action: string) => log.filter((x) => x.e.action === action);
  for (const x of log) {
    if (x.e.object_id) { const l = about.get(x.e.object_id); if (l) l.push(x); else about.set(x.e.object_id, [x]); }
    for (const h of x.d.revisions ?? []) wrote.set(h, x);
    if (x.e.action === "space.erased") for (const id of x.d.entries ?? []) { const l = wiped.get(id); if (l) l.add(x.e.at); else wiped.set(id, new Set([x.e.at])); }
  }
  const older: OlderCover = { through: log.findLast((x) => /^(changeset\.(submitted|published|approve|reject|stale)|schema|signal|package|space)/.test(x.e.action) && (!(x.d.row || x.d.review || x.d.why || x.d.left) || (/^(changeset\.(submitted|published)|signal\.opened)$/.test(x.e.action) && !x.d.spaces)))?.e.seq ?? 0, change_sets: 0, reviews: 0, reports: 0, packages: 0, erased: 0 };
  /** The last word of the erasures on each name. */
  const last = (part: "left" | "sets") => new Map(log.flatMap((x) => Object.entries(x.d[part] ?? {}))), left = last("left"), emptied = last("sets");
  // The first format logged less still, so what it wrote is only counted. Zero when there is none.
  const dim = log.findLast((x) => x.e.action === "changeset.published" && !x.d.states)?.e, narrow = dim?.seq ?? 0, then = dim?.at ?? "";
  const changes = of("schema.changed").filter((x) => x.e.seq > narrow), wipes = of("space.erased"), ids = [...new Set([...about.keys(), ...emptied.keys()])];
  // Earlier releases can go on writing after a newer one has. Their erasures say less, and take the salts along.
  const wiped8 = wipes.findLast((x) => !x.d.left)?.e.seq ?? 0;
  const may = wipes.length ? await erasable(db, schema) : new Set<string>(), fixed = (x: Logged | undefined) => !!x?.d.spaces && !x.d.spaces.some((s) => may.has(s));
  for (const what of wronglyErased(log, may)) bad.add(what);
  /** A number of a change: the one the log gives, or one that was checked before. */
  const at = (n: number | null, x: Logged | undefined) => x ? n === x.e.seq : n === null || (since !== undefined && n <= since);

  const sets = new Map((await those("SELECT * FROM akb_changeset", "id", ids)).map((cs) => [cs.id, cs])), reviews = new Map<string, Tables["akb_review"][]>();
  for (const r of await those("SELECT * FROM akb_review", "changeset_id", ids)) { const l = reviews.get(r.changeset_id); if (l) l.push(r); else reviews.set(r.changeset_id, [r]); }
  for (const cs of sets.values()) {
    if (narrow && (about.get(cs.id)?.[0]?.e.seq ?? 0) <= narrow) { older.change_sets++; continue; }
    const what = `change set ${cs.id}`, last = (...actions: string[]) => about.get(cs.id)?.findLast((x) => actions.includes(x.e.action));
    const sent = last("changeset.submitted"), done = last("changeset.published", "schema.changed"), stale = last("changeset.stale"), undone = last("changeset.undone"), ended = stale ?? last("changeset.reject", "changeset.withdrawn");
    // One that needed nobody's approval was published as it was sent, so that change speaks for both.
    const first = sent ?? (since === undefined ? done : undefined);
    if (first) say(cs.author_id === first.e.actor_id && cs.author_kind === first.e.actor_kind && cs.created_at === first.e.at, what);
    else say(since !== undefined, what);
    say(at(cs.published_seq, done) && at(cs.undone_seq, undone), what);
    if (done) say(cs.status === "published", what);
    else if (ended) say(cs.status === (stale ? "stale" : ended.e.action === "changeset.reject" ? "rejected" : "withdrawn"), what);
    // Erasing withdraws a waiting change, and the log does not name it.
    else if (sent) say(cs.status === (cs.erased ? "withdrawn" : "pending"), what);
    const hash = emptied.get(cs.id), rows = (about.get(cs.id) ?? []).flatMap((x) => x.d.row ?? []);
    // Erasing empties only what wrote to a space that can be erased and, once published, to an entry it erased.
    if (cs.erased) say(!fixed(about.get(cs.id)?.find((x) => x.d.spaces)), what);
    if (cs.erased && done) say([...done.d.entries ?? [], ...Object.keys(done.d.states ?? {})].some((id) => wiped.has(id)), what);
    // Only an old erasure could have removed the salt without saying what was left.
    const covered = cs.erased && wiped8 && !saltOf(cs) ? log.findLast((x) => x.d.sets?.[cs.id]) ?? about.get(cs.id)?.findLast((x) => x.d.row) : undefined;
    if (covered && wiped8 > covered.e.seq) unvouched.push(`${what}: erased with its reviews, and the log does not say what was left; ${MAYBE}`);
    else if (hash) say(setLeft(cs, reviews.get(cs.id) ?? []) === hash, what);
    else if (rows.length) { const now = filedRow(cs); say(rows.every((r) => r === now), what); }
    else if (cs.erased || first) older.change_sets++;
    // A review raises it when the rules became stricter in between.
    const asked = about.get(cs.id)?.findLast((x) => x.d.review_by);
    const raised = (from: Logged) => cs.reviews_needed > Number(from.d.reviews_needed) && changes.some((x) => x.e.seq > from.e.seq && about.get(cs.id)?.some((y) => y.e.seq > x.e.seq && /^changeset\.(approve|reject)$/.test(y.e.action) && !y.d.review));
    if (asked && raised(asked)) unvouched.push(`who has to approve change set ${cs.id}: raised by a review whose record does not say so; ${MAYBE}`);
    else if (asked) say(cs.reviews_needed === asked.d.reviews_needed && cs.review_by === JSON.stringify(asked.d.review_by), what);
    else if (sent) say(cs.reviews_needed === sent.d.reviews_needed || (cs.reviews_needed > Number(sent.d.reviews_needed) && changes.some((x) => x.e.seq > sent.e.seq && (last("changeset.approve", "changeset.reject")?.e.seq ?? 0) > x.e.seq)), what);
    else if (first) say(cs.reviews_needed === 0 && cs.review_by === "[]", what);
    if (cs.erased) say(cs.reason === ERASED && cs.stale_why === null && (wipes.length > 0 || since !== undefined), what);
    else if (stale) say(stale.d.why ? whyRow(cs, cs.stale_why) === stale.d.why : !!cs.stale_why?.startsWith(`${stale.d.code}: `), what);
    // Earlier releases wrote the reason in the log itself. A change set of theirs may have no salt, and then nothing covers it.
    else if (undone && undone.d.reason === undefined) say(undone.d.why ? whyRow(cs, cs.stale_why) === undone.d.why : !saltOf(cs), what);
    else if (cs.status !== "stale") say(cs.stale_why === null, what);
  }

  for (const x of log) if (x.e.object_id && x.e.seq > narrow && /^(changeset|schema)\./.test(x.e.action)) say(sets.has(x.e.object_id), `change set ${x.e.object_id}`);

  const kinds = new Map(held.entries.map((e) => [e.id, e])), view = new View(schema), none = new Set<string>();
  /** Who vouches for what each change set wrote. Worked out once: one import can write thousands. */
  const trust = new Map([...sets.values()].map((cs) => [cs.id, !parsed(cs.options).imported && (cs.author_kind === "human" || cs.reviews_needed > 0) ? "human" : "machine"]));
  for (const e of held.entries) say(wiped.has(e.id) ? e.topic === "" && e.key === ERASED_KEY + e.id : e.topic === topicOf(e.key), `entry ${e.id}`);

  // Erasure hashes sort the remaining fields of one entry, even if its revisions span pages.
  const spans = new Map<string, Held["spans"]>(), remains = new Map<string, string>();
  for (const p of held.spans) if (wiped.has(p.entry_id)) {
    const list = spans.get(p.entry_id); if (list) list.push(p); else spans.set(p.entry_id, [p]);
  }
  let wiping: Tables["akb_entry"] | undefined;
  const kept: string[] = [], finish = () => {
    if (wiping) remains.set(wiping.id, leftHash(wiping, kept, spans.get(wiping.id) ?? []));
    kept.length = 0;
  };
  for await (const page of held.revisions) {
    const mine = page.map(({ r }) => r.id), refs = new Map<string, Set<string>>(), same = new Map<string, string>();
    for (const r of await db.all(`SELECT revision_id, key, audience FROM akb_reference WHERE revision_id IN (${marks(mine.length)})`, mine)) { const l = refs.get(r.revision_id), x = `${r.audience} ${r.key}`; if (l) l.add(x); else refs.set(r.revision_id, new Set([x])); }
    for (const r of await db.all(`SELECT revision_id, identity FROM akb_identity WHERE revision_id IN (${marks(mine.length)})`, mine)) same.set(r.revision_id, r.identity);
    for (const { r, data } of page) {
      if (wiping && wiping.id !== r.entry_id) { finish(); wiping = undefined; }
      if (wiped.has(r.entry_id) && left.has(r.entry_id)) { wiping = kinds.get(r.entry_id); if (wiping) kept.push(revisionLeft(r)); }
      const what = `revision ${r.id}`, x = wrote.get(r.hash), cs = sets.get(r.changeset_id), e = kinds.get(r.entry_id), kind = e && schema.kinds.get(e.kind);
      if (narrow && (x?.e.seq ?? 0) <= narrow) continue;
      if (x) {
        say(r.changeset_id === x.e.object_id && r.recorded_at === x.e.at && r.schema_digest === x.d.schema, what);
        if (cs) say(r.author_id === cs.author_id && r.trust === trust.get(cs.id), what);
        if (r.rev === 1) say(e?.created_at === x.e.at, `entry ${r.entry_id}`);
      }
      if (r.erased_at) say(r.tags === "[]" && r.salt === "" && (!!wiped.get(r.entry_id)?.has(r.erased_at) || since !== undefined), what);
      if (!kind || !e) continue;
      must(data, "a text");
      const want = r.erased_at ? [] : referencesOf(view, kind, data, r.audience).map((f) => `${f.audience} ${f.key}`), got = refs.get(r.id) ?? none;
      // Older releases also kept what only looks like a key.
      if (want.length || got.size) say(want.every((f) => got.has(f)) && [...got].every((f) => want.includes(f) || !KEY.test(f.slice(f.indexOf(" ") + 1))), `references of ${r.id}`);
      say((same.get(r.id) ?? null) === (r.erased_at ? null : identityOf(kind, e.key, data)), `identity of ${r.id}`);
    }
  }
  finish();

  for (const id of wiped.keys()) {
    const e = kinds.get(id), hash = left.get(id);
    if (e) say(may.has(typeOf(e.space)), `entry ${id}`);
    if (hash) say(!!e && (remains.get(id) ?? leftHash(e, [], spans.get(id) ?? [])) === hash, `entry ${id}`);
    else older.erased++;
  }

  // A version starts and ends with a change that names its entry.
  const touched = new Map(log.map((x) => [x.e.seq, new Set([...x.d.entries ?? [], ...Object.keys(x.d.states ?? {})])]));
  for (const p of [...held.spans, ...held.successors]) for (const n of [p.published_seq, p.retired_seq]) if (n !== null && n > Math.max(since ?? 0, narrow)) say(!!touched.get(n)?.has(p.entry_id), `entry ${p.entry_id}`);

  // A period taken out by the change that put it in is in no state the log has, so those are counted.
  const empty = new Map<number, number>();
  for (const p of held.spans) if (p.retired_seq !== null && p.published_seq >= p.retired_seq) { say(p.published_seq === p.retired_seq, `entry ${p.entry_id}`); empty.set(p.published_seq, (empty.get(p.published_seq) ?? 0) + 1); }
  for (const x of log) if (x.e.seq > narrow && (x.d.row || x.e.action !== "changeset.published")) say((empty.get(x.e.seq) ?? 0) === (x.d.empty ?? 0), `publications of change ${x.e.seq}`);

  const verdicts = new Map([...of("changeset.approve"), ...of("changeset.reject")].map((x) => [`${x.e.object_id} ${x.e.actor_id}`, x]));
  for (const r of [...reviews.values()].flat()) {
    const who = `${r.changeset_id} ${r.reviewer_id}`, x = verdicts.get(who), cs = sets.get(r.changeset_id); verdicts.delete(who);
    if (narrow && (x?.e.seq ?? 0) <= narrow) { older.reviews++; continue; }
    if (!x || !cs) { say(since !== undefined, `review of ${r.changeset_id}`); continue; }
    say(x.e.action === `changeset.${r.decision}` && r.at === x.e.at && (!x.d.review || !!cs.erased || reviewRow(cs, r) === x.d.review), `review of ${r.changeset_id}`);
    if (!x.d.review && !emptied.has(cs.id)) older.reviews++;
  }
  for (const x of verdicts.values()) if (x.e.seq > narrow) bad.add(`review of ${x.e.object_id}`);

  const checks = new Set<string>();
  for (const v of await db.all("SELECT * FROM akb_verification WHERE seq>?", [Math.max(since ?? 0, narrow)])) {
    const x = bySeq.get(v.seq), cs = sets.get(x?.e.object_id ?? "");
    checks.add(`${v.seq} ${v.revision_id} ${v.by_kind}`);
    say(!!x?.d.verified?.includes(`${v.revision_id} ${v.by_kind}`) && v.at === x.e.at && v.by_id === cs?.author_id, `verification of ${v.revision_id}`);
  }
  for (const x of log) if (x.e.seq > narrow) for (const v of x.d.verified ?? []) say(checks.has(`${x.e.seq} ${v}`), `verification of ${v.split(" ")[0]}`);

  // Reports have no name in the log, only a hash. Releases up to 0.8.0 did not log that one was made, and wrote its id when it was closed.
  const told = log.filter((x) => /^(signal|space)\./.test(x.e.action)), start = log.find((x) => x.d.row || x.d.review || x.d.why || x.d.left)?.e.at;
  if (since === undefined || told.length) {
    const made = new Set<string>(), closed = new Set<string>(), gone = new Set(told.flatMap((x) => x.d.gone ?? [])), all = await db.all("SELECT * FROM akb_signal"), counted = told.findLast((x) => x.d.reports !== undefined);
    // The last word counts: one that was settled counts again when what settled it is undone.
    for (const x of told) { const h = x.d.row ?? x.e.object_id; if (h) { const shut = x.e.action === "signal.closed"; (shut ? closed : made).add(h); (shut ? made : closed).delete(h); } }
    for (const s of all) {
      const h = reportRow(s), known = h !== undefined && (made.has(h) || closed.has(h)), late = !h && !!start && (!!log[0]?.d.began || s.at > start);
      if (known || (since === undefined && s.at > then)) say(s.status === (closed.has(s.id) || (h && closed.has(h)) ? "closed" : "open") && (!h || known), `signal ${s.id}`);
      if (late) { unvouched.push(`report ${s.id}: the log does not say it was made; ${MAYBE}`); }
      if (h) { made.delete(h); closed.delete(h); } else if (!late) older.reports++;
    }
    let taken = 0;
    for (const x of told) { const h = x.d.row; if (!h || gone.has(h) || !(made.has(h) || closed.has(h))) continue; if (wiped8 > x.e.seq && !fixed(x)) { taken++; unvouched.push(`the report of change ${x.e.seq} is gone, and a later erasure does not say which it took; ${MAYBE}`); } else bad.add(`signal of change ${x.e.seq}`); }
    // Those made since are counted apart, so what is left has to be there still.
    const since8 = counted ? all.filter((s) => !s.id.includes(".") && s.at > counted.e.at).length : 0, more = counted ? all.length - since8 - Number(counted.d.reports) : 0;
    if (more < 0) { if (wiped8 <= (counted?.e.seq ?? 0)) bad.add("signals"); else if (-more > taken) unvouched.push(`${-more - taken} more reports are gone than the log tells of; ${MAYBE}`); }
    else if (more > 0) unvouched.push(`${more} reports more than the log counted; ${MAYBE}`);
  }

  const packs = new Map<string, { at: string; row?: string; x?: Logged }>();
  for (const x of log) {
    if (x.e.action === "package.imported") packs.set(String(x.d.name), { at: x.e.at, x, ...(x.d.row ? { row: x.d.row } : {}) });
    for (const [name, row] of Object.entries(x.d.packages ?? {})) packs.set(name, { ...packs.get(name) ?? { at: "" }, row });
  }
  if (since === undefined || packs.size) {
    const items = new Map<string, Tables["akb_package_item"][]>();
    for (const i of await db.all("SELECT * FROM akb_package_item")) { const l = items.get(i.package); if (l) l.push(i); else items.set(i.package, [i]); }
    for (const p of await db.all("SELECT * FROM akb_package")) {
      const want = packs.get(p.name), mine = items.get(p.name) ?? [], x = want?.x; packs.delete(p.name); items.delete(p.name);
      if (narrow && !want?.row && (x?.e.seq ?? 0) <= narrow) { older.packages++; continue; }
      if (!want) { say(since !== undefined, `package ${p.name}`); continue; }
      if (want.row) say(packageRow(p, mine) === want.row && (!want.at || p.at === want.at), `package ${p.name}`);
      // A version written as a number was kept as the database wrote it.
      else { older.packages++; say(p.at === want.at && p.digest === x?.d.digest && (typeof x.d.version !== "string" || p.version === x.d.version) && !mine.some((i) => i.item === SALT_ITEM), `package ${p.name}`); }
    }
    if (!narrow) for (const name of [...packs.keys(), ...since === undefined ? items.keys() : []]) bad.add(`package ${name}`);
  }

  // Every schema but the first came with a change.
  const bodies = await db.all("SELECT seq, digest, body, at FROM akb_schema ORDER BY seq DESC LIMIT ?", [since === undefined ? LATEST : changes.length]);
  for (const [i, s] of bodies.entries()) { const under = bodies[i + 1]; say(!under || s.seq === under.seq + 1, `schema ${s.seq}`); }
  for (const x of changes.toReversed()) { const s = bodies.shift(); say(!!s && s.digest === x.d.digest && sha256(s.body) === x.d.rules && s.at === x.e.at, `schema ${s?.seq ?? "missing"}`); }
  if (!narrow) say(bodies.length === (since === undefined ? 1 : 0), "schema");
  const first = log[0]?.d.began;
  if (first && since === undefined) say(!!bodies[0] && began(bodies[0]) === first, "schema 1");
  // The digest of an old core would put the core in its place.
  if (!narrow) for (const s of bodies) {
    say(!PAST_CORES.has(s.digest) || parsed(s.body).name === CORE_SCHEMA.name, `schema ${s.seq}`);
    // The first event says when it was made, unless an earlier release wrote it. A clock can step back in between.
    if (!first && log[0] && s.at > log[0].e.at) unvouched.push(`schema ${s.seq}: dated after the first change; the clock went back, or someone changed the date by hand`);
  }
  return { bad: [...bad], older, unvouched };
}
