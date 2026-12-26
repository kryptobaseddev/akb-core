import { z } from "zod";
import type { Actor, Akb } from "./engine.ts";
import { AkbError, errorOf, sha256 } from "./util.ts";
import { OPEN, MOST } from "./limits.ts";
import { KEY, MAIN, PUBLIC } from "./names.ts";
import { View } from "./view.ts";

const one = z.array(z.string()).length(1, "give it once").transform((v) => v[0]!);
const whole = (most: number) => one.pipe(z.string().regex(/^\d{1,6}$/, "is not a whole number").transform(Number).pipe(z.number().min(1).max(most)));
const name = one.pipe(z.string().min(1).max(MOST.key)).optional();
const Search = z.strictObject({ q: one.pipe(z.string().min(1).max(OPEN.question)), also: z.array(z.string().min(1).max(OPEN.question)).max(OPEN.wordings).optional(), kind: name, limit: whole(OPEN.search).optional() });
const Browse = z.strictObject({ prefix: name, kind: name, tag: name, after: name, limit: whole(OPEN.browse.most).optional() });

/**
 * Public knowledge over plain HTTP, as one `(Request) => Response` function. Read only, and nobody signs in: every
 * request reads as the `public` audience, whatever it says. Routes: /entries/:key, /search and /browse.
 */
export function akbPublic<K extends object>(kb: Akb<K>, opts: {
  /** The path it is mounted under, such as "/api/knowledge". */
  base?: string;
  /** Most specific first. Default: main. */
  spaces?: string[];
  /** The longest, in seconds, that a cache may keep an answer. Default 60. A correction can take this long to show. */
  maxAge?: number;
  onError?(e: Error): void;
} = {}): (request: Request) => Promise<Response> {
  const spaces = opts.spaces ?? [MAIN], actor: Actor = { id: "public", kind: "agent", audience: PUBLIC, spaces }, base = (opts.base ?? "").replace(/\/+$/, ""), maxAge = opts.maxAge ?? OPEN.maxAge;
  kb.assertActor(actor);
  if (!Number.isInteger(maxAge) || maxAge < 0) throw new AkbError("INVALID", "maxAge is a whole number of seconds");
  for (const s of spaces) if (kb.schema.erasable(s)) throw new AkbError("DENIED", `${s} holds personal memory, which is never served to the public`);

  const common = { "access-control-allow-origin": "*", "x-content-type-options": "nosniff" };
  const refuse = (status: number, error: string, more: Record<string, string> = {}) => Response.json({ error }, { status, headers: { ...common, "cache-control": "no-store", ...more } });
  const read = <T>(shape: z.ZodType<T>, q: URLSearchParams) => shape.safeParse(Object.fromEntries([...new Set(q.keys())].map((k) => [k, q.getAll(k)])));

  /** The answer to one route: a body, a key to go to instead, a refusal, or null when there is nothing. */
  async function answer(path: string, q: URLSearchParams): Promise<{ body: object } | { to: string } | { wrong: string } | null> {
    if (path === "/search") {
      const a = read(Search, q);
      if (!a.success) return { wrong: z.prettifyError(a.error) };
      const { q: query, ...how } = a.data;
      return { body: { results: (await kb.search(actor, query, how)).map(({ key, kind, title, snippet }) => ({ key, kind, title, snippet })) } };
    }
    if (path === "/browse") {
      const a = read(Browse, q);
      if (!a.success) return { wrong: z.prettifyError(a.error) };
      const limit = a.data.limit ?? OPEN.browse.normal, rows = await kb.list(actor, { ...a.data, after: a.data.after ?? "", limit: limit + 1 });
      return { body: { entries: rows.slice(0, limit).map(({ key, kind, title }) => ({ key, kind, title })), next: rows.length > limit ? rows[limit - 1]!.key : null } };
    }
    const key = path.startsWith("/entries/") ? path.slice("/entries/".length) : "";
    if (key.length > MOST.key || !KEY.test(key)) return null;
    if (q.size) return { wrong: "an entry takes no parameters" };
    const e = await kb._get(actor, key);
    if (!e) return null;
    if (e.redirected_from) {
      // An old name is only given away if the public could once read it.
      for (const space of spaces) if ((await kb.history(actor, key, { space })).length) return { to: e.key };
      return null;
    }
    return { body: { key: e.key, kind: e.kind, title: e.title, tags: e.tags, valid: e.valid, data: new View(kb.schema).content(e.kind, e.data) } };
  }

  return async (request) => {
    const { pathname, searchParams } = new URL(request.url), head = request.method === "HEAD";
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...common, "access-control-allow-methods": "GET, HEAD", "access-control-allow-headers": "if-none-match" } });
    if (!head && request.method !== "GET") return refuse(405, "read only", { allow: "GET, HEAD, OPTIONS" });
    if (base && !pathname.startsWith(`${base}/`)) return refuse(404, "not found");
    try {
      // Asked first, so an answer that changes in between is kept for less time, never for more.
      const { expires_at } = await kb.context(actor, { budget: 1 }), a = await answer(pathname.slice(base.length), searchParams);
      if (a && "wrong" in a) return refuse(400, a.wrong);
      const left = expires_at ? Math.floor((Date.parse(expires_at) - Date.now()) / 1000) : Infinity;
      const headers: Record<string, string> = { ...common, "cache-control": `public, max-age=${Math.max(0, Math.min(maxAge, left))}` };
      if (!a) return new Response(head ? null : JSON.stringify({ error: "not found" }), { status: 404, headers: { ...headers, "content-type": "application/json" } });
      if ("to" in a) return new Response(null, { status: 302, headers: { ...headers, location: a.to } });
      const body = JSON.stringify(a.body), etag = `"${sha256(body).slice(0, OPEN.etag)}"`;
      headers.etag = etag;
      const had = (request.headers.get("if-none-match") ?? "").split(",").map((t) => t.trim().replace(/^W\//, ""));
      if (had.includes(etag) || had.includes("*")) return new Response(null, { status: 304, headers });
      return new Response(head ? null : body, { headers: { ...headers, "content-type": "application/json" } });
    } catch (e) { opts.onError?.(errorOf(e)); return refuse(500, "unavailable"); }
  };
}
