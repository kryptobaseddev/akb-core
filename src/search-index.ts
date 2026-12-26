import { z } from "zod";
import type { Actor } from "./engine.ts";
import { Kernel, type Doc } from "./kernel.ts";
import { PART, RANK } from "./limits.ts";
import { MAX_TIME, readJson, sha256 } from "./util.ts";
import { VERSION } from "./version.ts";
import { cutoff, docsOf, type View } from "./view.ts";

/** Private host data. Keep the digest in trusted storage, separate from the index contents. */
export type SearchIndex = { digest: string; content: string };

function digest(actor: Actor, schema: string, head: string, content: string) {
  return sha256(JSON.stringify([VERSION, schema, head, actor.id, actor.kind, actor.audience, actor.roles, actor.spaces]) + content);
}

const Image = z.object({ at: z.string(), keys: z.array(z.string()), order: z.array(z.number()).optional(), data: z.string() });

/** Only one live document per visible key. A change in date must never change which words count. */
export function saveIndex(v: View, actor: Actor, spaces: string[], now: string, head: string): SearchIndex | null {
  const can = v.schema.readable(actor.audience), kernel = new Kernel(), keys: string[] = [], order: number[] = [], batch: Doc[] = [], floor = cutoff(now);
  let size = 0;
  for (const e of v.byId.values()) {
    const periods = e.periods.filter(p => p.to > floor || e.successor);
    if (!periods.some(p => can.has(p.rev.audience))) continue;
    const [p] = periods;
    if (!p || periods.length !== 1 || e.successor || p.from > now || p.to !== MAX_TIME || v.seen(actor, spaces, e.key, now)?.entry.id !== e.id) return null;
    const visible = docsOf(v, v.schema.kind(e.kind), e.key, p.rev).filter(d => can.has(d.audience));
    if (visible.length !== 1) return null;
    const { head, body } = visible[0]!;
    keys.push(e.key);
    if (spaces.length > 1) order.push(spaces.indexOf(e.space));
    batch.push({ audience: 0, space: 0, kind: 0, head, body });
    size += head.length + body.length;
    if (batch.length >= PART.docs || size >= PART.text) { kernel.add(batch); batch.length = size = 0; }
  }
  if (batch.length) kernel.add(batch);
  const data = Buffer.from(kernel.saveSearch()).toString("base64");
  if (!data) return null;
  const content = JSON.stringify({ at: now, keys, order: order.length ? order : undefined, data });
  return { digest: digest(actor, v.schema.digest, head, content), content };
}

/** A miss here asks the normal reader to rebuild. Only the database supplies the results' text. */
export function lookup(index: SearchIndex, actor: Actor, schema: string, head: string, now: string, query: string, limit: number, spaceFirst: boolean) {
  const { content } = index;
  if (typeof content !== "string" || digest(actor, schema, head, content) !== index.digest) return null;
  const image = Image.safeParse(readJson(content));
  if (!image.success || image.data.at > now) return null;
  const { keys, data, order } = image.data, kernel = new Kernel();
  if (!kernel.loadSearch(Buffer.from(data, "base64"))) return null;
  const take = spaceFirst && order ? keys.length : limit * RANK.spare + RANK.extra;
  const hits = kernel.search(query, { audiences: [0], spaces: [0] }, take);
  if (hits.some(h => !keys[h.doc])) return null;
  return hits.map(h => ({ key: keys[h.doc]!, score: h.score, space: order?.[h.doc] ?? 0 }))
    .sort((a, b) => (spaceFirst ? a.space - b.space : 0) || b.score - a.score || (a.key < b.key ? -1 : 1)).slice(0, limit);
}
