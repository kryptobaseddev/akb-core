import { z } from "zod";
import type { Actor } from "./engine.ts";
import { Kernel, type Doc } from "./kernel.ts";
import { PART, RANK, RECENT_MS } from "./limits.ts";
import { MAX_TIME, must, readJson, sha256 } from "./util.ts";
import { VERSION } from "./version.ts";
import { cutoff, docsOf, rankMatches, type View } from "./view.ts";

/** Private host data. Keep the digest in trusted storage, separate from the index contents. */
export type SearchIndex = { digest: string; content: string };

function binding(actor: Actor, schema: string, head: string) {
  return JSON.stringify([VERSION, schema, head, actor.id, actor.kind, actor.audience, actor.roles, actor.spaces]);
}

const Image = z.object({
  at: z.string(), until: z.string(), keys: z.array(z.string()), order: z.array(z.number()).optional(),
  successors: z.array(z.tuple([z.number(), z.number()])), data: z.string(),
});

/** Index the same readable words as a fresh Snapshot. Only live documents have result keys. */
export function saveIndex(v: View, actor: Actor, spaces: string[], now: string, head: string): SearchIndex | null {
  const can = v.schema.readable(actor.audience), kernel = new Kernel(), floor = cutoff(now);
  const keys: string[] = [], order: number[] = [], batch: Doc[] = [], first = new Map<string, number>(), heirs = new Map<number, string>();
  let size = 0, until = MAX_TIME;
  for (const e of v.byId.values()) {
    const live = v.inForce(e, now)?.rev, current = v.seen(actor, spaces, e.key, now);
    // Overlapping keys can match one space and display another's text.
    if (live && can.has(live.audience) && current?.entry.id !== e.id) return null;
    for (const p of e.periods) {
      // The active revision can change without a write. So can the words retained for recent history.
      if (p.from > now && p.from < until) until = p.from;
      if (p.to > now && p.to < until) until = p.to;
      if (p.to <= now && p.to > floor) {
        const leaves = new Date(Date.parse(p.to) + RECENT_MS).toISOString();
        if (leaves < until) until = leaves;
      }
    }
    const revisions = new Set(e.periods.filter(p => p.to > floor || e.successor).map(p => p.rev));
    for (const r of revisions) {
      if (!can.has(r.audience)) continue;
      // History closes with the current or final revision. Omitting its old words would change scores.
      if (!can.has(live?.audience ?? e.last_audience)) return null;
      const heir = !live && e.successor ? v.heir(e, r.id, now, can) : undefined;
      first.set(r.id, keys.length);
      for (const d of docsOf(v, v.schema.kind(e.kind), e.key, r)) {
        if (!can.has(d.audience)) continue;
        if (heir && can.has(heir.period.rev.audience)) heirs.set(keys.length, heir.period.rev.id);
        keys.push(live?.id === r.id ? e.key : "");
        if (spaces.length > 1) order.push(spaces.indexOf(e.space));
        batch.push({ audience: 0, space: 0, kind: 0, head: d.head, body: d.body });
        size += d.head.length + d.body.length;
        if (batch.length >= PART.docs || size >= PART.text) { kernel.add(batch); batch.length = size = 0; }
      }
    }
  }
  if (batch.length) kernel.add(batch);
  const successors = [];
  for (const [doc, rev] of heirs) {
    const to = first.get(rev);
    if (to === undefined || !keys[to]) return null;
    successors.push([doc, to]);
  }
  const data = Buffer.from(kernel.saveSearch()).toString("base64");
  if (!data) return null;
  const content = JSON.stringify({ at: now, until, keys, order: order.length ? order : undefined, successors, data });
  return { digest: sha256(binding(actor, v.schema.digest, head) + content), content };
}

type Loaded = SearchIndex & Omit<z.infer<typeof Image>, "data" | "successors"> & {
  binding: string; kernel: Kernel; heirs: Map<number, number>;
};

/** Compare the exact strings we verified. Both the host's index and the actor can change in place. */
export function loadIndex(index: SearchIndex, actor: Actor, schema: string, head: string, now: string, last: Loaded | null): Loaded | null {
  const { content, digest } = index, bound = binding(actor, schema, head);
  if (last && last.binding === bound && last.digest === digest && last.content === content)
    return last.at <= now && now < last.until ? last : null;
  if (typeof content !== "string" || sha256(bound + content) !== digest) return null;
  const image = Image.safeParse(readJson(content));
  if (!image.success || image.data.at > now || image.data.until <= now) return null;
  const { data, successors, ...meta } = image.data, kernel = new Kernel();
  if (!kernel.loadSearch(Buffer.from(data, "base64"))) return null;
  return { ...meta, content, digest, binding: bound, kernel, heirs: new Map(successors) };
}

/** Only the database supplies the results' text. */
export function lookup({ keys, order, kernel, heirs }: Loaded, query: string, limit: number, spaceFirst: boolean) {
  const shown = (doc: number) => {
    const next = heirs.get(doc);
    return next !== undefined ? { doc: next, by: RANK.heir } : keys[doc] ? { doc, by: 1 } : null;
  };
  const look = (n: number) => kernel.search(query, { audiences: [0], spaces: [0] }, n, true);
  for (let take = spaceFirst && order ? keys.length + 1 : limit * RANK.spare + RANK.extra; ; take *= RANK.wider) {
    const { hits, more } = rankMatches(look, shown, take, true), seen = new Set<string>();
    const rows = hits.map(h => ({ key: must(keys[h.doc], "an indexed key"), score: h.score, space: order?.[h.doc] ?? 0 }))
      .sort((a, b) => (spaceFirst ? a.space - b.space : 0) || b.score - a.score || (a.key < b.key ? -1 : 1))
      .filter(h => !seen.has(h.key) && seen.add(h.key));
    if (!more || rows.length >= limit) return rows.slice(0, limit);
  }
}
