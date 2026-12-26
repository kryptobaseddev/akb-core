// Benchmark-only MCP adapter. The caller and database belong to the synthetic shop host.
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { Akb, akbTools, sqlite, type Actor, type Entry } from "../src/index.ts";
import { named } from "../src/names.ts";

export const desk = { id: "desk", kind: "agent", audience: "internal", spaces: ["agent:desk", "main"] } satisfies Actor;

// An answer may combine a fact's title with its value, or turn a list into a paragraph.
// Show the editable fields only for matching revisions the desk can still read.
export async function editContext(kb: Akb, question: string) {
  const { text, citations } = await kb.as(desk).ask(question, { budget: 300 });
  const fields = [];
  for (const citation of citations) {
    const n = named(citation);
    if (!n) continue;
    const e: Entry | null = await kb.get(desk, n.key, { spaces: [n.space] });
    if (e?.citation !== citation) continue;
    fields.push(e.kind === "fact" ? { key: citation, value: e.data.value, unit: e.data.unit }
      : { key: citation, kind: e.kind, fields: Object.keys(e.data).map(k => "data." + k + (Array.isArray(e.data[k]) ? "[]" : "")) });
  }
  return fields.length ? text + "\nCurrent fields: " + JSON.stringify(fields) : text;
}

export function compactServer(kb: Akb) {
  const tools = akbTools(kb, desk), server = new McpServer({ name: "akb", version: "1" });
  server.registerTool("akb", {
    description: "Omit args for one operation's full schema. ask {q,also?,at?:date}. read {keys:[key or key@rev to check or prefix.*],why?:true for history,known?:date}. more {do:changes,since} or {do:report,key,problem,note}. write {changes:[{key,value,unit?} or {key,data} or {key,add:{field:[items]}} or {key,restore:number}],source:['document:name']}. Use key@rev to edit, plain key to create, no key and data:{text} for a private note. Preserve existing value types. Omit unchanged units. Use numeric amounts with separate units for new facts. Never put a title in the value. Keep {{key}} references. Batch related edits.",
    inputSchema: z.strictObject({ op: z.enum(["ask", "read", "write", "more"]), args: z.record(z.string(), z.unknown()).optional() }),
  }, async ({ op, args }) => {
    const tool = tools.find(t => t.name === "akb_" + op)!;
    const text = (value: string | object) => ({ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) });
    if (!args) return { content: [text(tool.description), text(tool.input_schema)] };
    const result = await tool.execute(args);
    if (!result.ok) return { isError: true, content: [text(result.error.message)] };
    return { content: [text(result.result), ...result.more ? [text(result.more)] : []] };
  });
  return server;
}

if (import.meta.main) {
  if (!process.argv[2]) throw new Error("Expected the benchmark database");
  const kb = await Akb.open(sqlite(process.argv[2]));
  try {
    await compactServer(kb).connect(new StdioServerTransport());
    await new Promise<void>(resolve => process.stdin.once("close", resolve));
  } finally { await kb.close(); }
}
