import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import type { Actor, Akb } from "./engine.ts";
import { Stopped, refusal, toolset, type ToolSet } from "./tools.ts";
import { AkbError, errorOf } from "./util.ts";
import { VERSION } from "./version.ts";

/** One server per caller: the actor is fixed here by the host and cannot be changed by a tool argument. */
export function akbMcpServer<K extends object>(kb: Akb<K>, actor: Actor, opts: { tools?: ToolSet } = {}): McpServer {
  kb.assertActor(actor);
  const { tools, instructions } = toolset(opts.tools), server = new McpServer({ name: "akb", version: VERSION }, { instructions });
  const agent = kb.as(actor), words = (v: string | object) => typeof v === "string" ? v : JSON.stringify(v), text = (t: string) => ({ type: "text" as const, text: t });
  for (const t of tools) server.registerTool(t.name, { description: t.description, inputSchema: t.input, annotations: { readOnlyHint: t.readOnly, destructiveHint: false } }, async (args) => {
    const call = t.ready(args);
    if ("wrong" in call) return { isError: true, content: [{ type: "text" as const, text: call.wrong }] };
    // How to go on is a text of its own, so the first is still the answer and nothing else.
    try { const r = await call.run(kb, actor, undefined, agent) ?? { found: false }; return { content: r instanceof Stopped ? [text(words(r.value)), text(r.more)] : [text(words(r))] }; }
    catch (e) {
      if (!(e instanceof AkbError)) throw e;
      return { isError: true, content: [{ type: "text" as const, text: opts.tools === "full" ? JSON.stringify({ code: e.code, message: e.message, detail: e.detail }) : refusal(e, kb) }] };
    }
  });
  return server;
}

/**
 * MCP over HTTP as one `(Request) => Response` function, for Hono, Next.js or any other fetch-style server.
 * `authenticate` checks the request's token and says who is calling. Null means 401, and nothing else runs.
 */
export function akbHttp<K extends object>(kb: Akb<K>, opts: { authenticate(request: Request): Promise<Actor | null> | Actor | null; tools?: ToolSet; onError?(e: Error): void }): (request: Request) => Promise<Response> {
  const callers = new WeakMap<object, Actor>();
  const handler = createMcpHandler((ctx) => {
    const extra = ctx.authInfo?.extra, actor = extra && callers.get(extra);
    if (!actor) throw new Error("no caller"); // unreachable by design; never serve without one
    return akbMcpServer(kb, actor, { tools: opts.tools });
  }, { ...(opts.onError ? { onerror: opts.onError } : {}) });
  return async (request) => {
    let actor: Actor | null = null;
    try { actor = await opts.authenticate(request); if (actor) kb.assertActor(actor); } catch (e) { actor = null; opts.onError?.(errorOf(e)); }
    if (!actor) return Response.json({ error: "unauthorized" }, { status: 401, headers: { "www-authenticate": "Bearer" } });
    const extra = {};
    callers.set(extra, actor);
    return handler.fetch(request, { authInfo: { token: "", clientId: actor.id, scopes: [], extra } });
  };
}
