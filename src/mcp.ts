import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import type { Actor, Akb } from "./engine.ts";
import { INSTRUCTIONS, TOOLS } from "./tools.ts";
import { AkbError } from "./util.ts";

/** One server per caller: the actor is fixed here by the host and cannot be changed by a tool argument. */
export function akbMcpServer(kb: Akb<any>, actor: Actor): McpServer {
  kb.assertActor(actor);
  const server = new McpServer({ name: "akb", version: "0.2.0" }, { instructions: INSTRUCTIONS });
  for (const t of TOOLS) server.registerTool(t.name, { description: t.description, inputSchema: t.input, annotations: { readOnlyHint: t.readOnly, destructiveHint: false } }, async (args: any) => {
    try { return { content: [{ type: "text" as const, text: JSON.stringify(await t.run(kb, actor, args) ?? { found: false }) }] }; }
    catch (e) {
      if (!(e instanceof AkbError)) throw e;
      return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ code: e.code, message: e.message, detail: e.detail }) }] };
    }
  });
  return server;
}

/**
 * MCP over HTTP as one `(Request) => Response` function, for Hono, Next.js or any other fetch-style server.
 * `authenticate` checks the request's token and says who is calling. Null means 401, and nothing else runs.
 */
export function akbHttp(kb: Akb<any>, opts: { authenticate(request: Request): Promise<Actor | null> | Actor | null; onError?(e: Error): void }): (request: Request) => Promise<Response> {
  const callers = new WeakMap<object, Actor>();
  const handler = createMcpHandler((ctx) => {
    const actor = ctx.authInfo && callers.get(ctx.authInfo.extra as object);
    if (!actor) throw new Error("no caller"); // unreachable by design; never serve without one
    return akbMcpServer(kb, actor);
  }, { ...(opts.onError ? { onerror: opts.onError } : {}) });
  return async (request) => {
    let actor: Actor | null = null;
    try { actor = await opts.authenticate(request); if (actor) kb.assertActor(actor); } catch (e) { actor = null; opts.onError?.(e as Error); }
    if (!actor) return Response.json({ error: "unauthorized" }, { status: 401, headers: { "www-authenticate": "Bearer" } });
    const extra = {};
    callers.set(extra, actor);
    return handler.fetch(request, { authInfo: { token: "", clientId: actor.id, scopes: [], extra } });
  };
}
