#!/usr/bin/env node
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { stringify } from "yaml";
import { z } from "zod";
import { Akb, AkbError, Schema, SchemaFile, evaluate, exportBundle, generateTypes, importBundle, parseSchema, readBundle, writeFolder, type Actor } from "./index.ts";
import { connect, findSet, projectName } from "./open.ts";

const HELP = `akb <command>
  init [--mcp] [--agents]      create akb.schema.yaml and the database; --mcp adds AKB to .mcp.json,
                               --agents adds usage notes to AGENTS.md
  import <path|npm-package> [--dry-run] [--conflicts ours|theirs] [--prune] [--prefix p] [--into space]
  export <file.json|folder> --name n --version v [--audience public] [--lock]
  get <key> [--at date] [--known time] | list [prefix] | history <key>
  search [words] [--also w] [--task t] [--file f] [--command c] [--error e] [--label l]
                               by words, by what you are doing, or both; --also is another wording of
                               the same question; all but --task may repeat
  context [words]              the same, as text ready for a prompt
  submit <file.yaml>           a change set: { reason, evidence, ops }
  eval <cases.yaml> [--with change.yaml|set] [--published] [--all]
                               ask test questions before and after the changes waiting for review, and
                               say which change broke which; --with also tries one not submitted yet,
                               --published leaves waiting changes out, --all lists passing cases too
  pending | approve <id> | reject <id> | undo <id> --reason r | undo-run <run> --reason r
  worklist                     what needs attention
  verify                       recompute every hash
  schema [--json]              show the active schema, or the JSON Schema for schema files
  schema apply <file>          adopt a schema after checking every entry against it, or propose it
                               when the approval setting asks for more people
  types                        TypeScript types for the active schema
  dump <file> | restore <file> full copy with history, also between SQLite and Postgres
  mcp                          serve agents over stdio
Options: --db path|postgres-url (or AKB_DB, default akb.db)  --as id  --actor human|agent|system
         --role r  --audience a  --space s   Whoever runs this command is trusted to say who they are.`;

const { values: o, positionals: [cmd, arg, arg2] } = parseArgs({ allowPositionals: true, options: {
  db: { type: "string" }, as: { type: "string" }, actor: { type: "string" }, role: { type: "string", multiple: true }, audience: { type: "string" }, space: { type: "string", multiple: true },
  "dry-run": { type: "boolean" }, conflicts: { type: "string" }, prune: { type: "boolean" }, prefix: { type: "string" }, into: { type: "string" }, name: { type: "string" }, version: { type: "string" }, lock: { type: "boolean" },
  at: { type: "string" }, known: { type: "string" }, also: { type: "string", multiple: true }, task: { type: "string" }, file: { type: "string", multiple: true }, command: { type: "string", multiple: true }, error: { type: "string", multiple: true }, label: { type: "string", multiple: true }, reason: { type: "string" }, json: { type: "boolean" }, with: { type: "string", multiple: true }, published: { type: "boolean" }, all: { type: "boolean" }, mcp: { type: "boolean" }, agents: { type: "boolean" }, help: { type: "boolean" } } });

async function main() {
  if (!cmd || o.help) return console.log(HELP);
  if (cmd === "schema" && o.json) return print(z.toJSONSchema(SchemaFile, { io: "input" }));
  if (cmd === "types" && !existsSync(o.db ?? process.env.AKB_DB ?? "akb.db")) return process.stdout.write(generateTypes(new Schema(existsSync("akb.schema.yaml") ? parseSchema(readFileSync("akb.schema.yaml", "utf8")) : undefined)));
  const url = o.db ?? process.env.AKB_DB ?? "akb.db", pg = /^postgres(ql)?:/.test(url);
  if (!pg && !["init", "restore"].includes(cmd) && !existsSync(url)) throw new AkbError("NOT_FOUND", `${url} does not exist; run akb init`);
  if (cmd === "init" && !existsSync("akb.schema.yaml")) writeFileSync("akb.schema.yaml", starter());
  const driver = await connect(url);
  if (cmd === "restore") { const kb = await Akb.restore(driver, JSON.parse(readFileSync(arg!, "utf8"))); print({ restored: true, head: await kb.head() }); return kb.close(); }
  const kb = await Akb.open<any>(driver, cmd === "init" && existsSync("akb.schema.yaml") ? { schema: parseSchema(readFileSync("akb.schema.yaml", "utf8")) } : {});
  const kind = (o.actor ?? "human") as Actor["kind"], all = kb.schema.audiences();
  // Default to whoever can read the most, which is the schema's top audience.
  const top = all.reduce((a, b) => kb.schema.readable(b).size > kb.schema.readable(a).size ? b : a);
  const actor: Actor = { id: o.as ?? process.env.USER ?? "cli", kind, roles: o.role ?? (kind === "human" ? ["owner"] : []), audience: cmd === "export" ? top : o.audience ?? top, spaces: o.space ?? ["main"] };
  const need = (v: string | undefined, what: string) => { if (!v) throw new AkbError("INVALID", `${what} is required`); return v; };
  try {
    switch (cmd) {
      case "init": {
        const wrote = [...(o.mcp ? [addMcp(url)] : []), ...(o.agents ? [addAgents()] : [])];
        return print({ ...(wrote.length ? { wrote } : {}), ready: url, dialect: kb.dialect, schema: `${kb.schema.source.name}@${kb.schema.source.version}`, kinds: [...kb.schema.kinds.keys()] });
      }
      case "import": return print(await importBundle(kb, actor, readBundle(findSet(need(arg, "path")), kb.schema), { dryRun: o["dry-run"], conflicts: o.conflicts as "ours", prune: o.prune, prefix: o.prefix, into: o.into, reason: o.reason }));
      case "export": {
        const b = await exportBundle(kb, { ...actor, audience: o.audience ?? "public" }, { name: need(o.name, "--name"), version: need(o.version, "--version"), locked: o.lock, spaces: actor.spaces, prefix: o.prefix, withSchema: true });
        if (/\.json$/.test(need(arg, "path"))) writeFileSync(arg!, JSON.stringify(b, null, 2)); else writeFolder(arg!, b, kb.schema);
        return print({ entries: b.entries.length, audience: o.audience ?? "public", digest: b.digest });
      }
      case "get": return print(await kb.get(actor, need(arg, "key"), { at: o.at, known: o.known }));
      case "search": case "context": {
        const s = { task: o.task, files: o.file, commands: o.command, errors: o.error, labels: o.label }, situation = Object.values(s).some((x) => x !== undefined) ? s : undefined;
        if (cmd === "context") { const c = await kb.context(actor, { query: arg, also: o.also, at: o.at, situation }); return c.text ? console.log(c.text) : undefined; }
        return print(await kb.search(actor, situation ? arg ?? "" : need(arg, "words"), { also: o.also, at: o.at, situation }));
      }
      case "list": return print(await kb.list(actor, { prefix: arg }));
      case "history": return print(await kb.history(actor, need(arg, "key"), { space: o.space?.[0] }));
      case "submit": return print(await kb.submit(actor, parseSchema(readFileSync(need(arg, "file"), "utf8")) as any));
      case "eval": {
        const file = parseSchema(readFileSync(need(arg, "file"), "utf8")) as any;
        const changes = (o.with ?? []).map((w) => { const path = findSet(w), one = statSync(path).isDirectory() ? undefined : parseSchema(readFileSync(path, "utf8")) as any; return one?.ops ? one : readBundle(path, kb.schema); });
        const r = await evaluate(kb, actor, Array.isArray(file) ? file : file?.cases, { pending: !o.published, changes });
        if (!r.ok) process.exitCode = 1;
        return print(o.all ? r : { ...r, cases: r.cases.filter((c) => !c.ok || c.before) });
      }
      case "pending": return print(await kb.pending(actor));
      case "approve": case "reject": return print(await kb.review(actor, need(arg, "id"), cmd, o.reason));
      case "undo": return print({ seq: await kb.undo(actor, need(arg, "id"), need(o.reason, "--reason")) });
      case "undo-run": return print(await kb.undoRun(actor, need(arg, "run"), need(o.reason, "--reason")));
      case "worklist": return print(await kb.worklist(actor));
      case "verify": { const bad = await kb.verifyIntegrity(); print({ intact: !bad.length, problems: bad }); if (bad.length) process.exitCode = 1; return; }
      case "types": return void process.stdout.write(generateTypes(kb.schema));
      case "schema": if (arg !== "apply") return console.log(stringify(kb.schema.source)); return print({ ...await kb.setSchema(actor, parseSchema(readFileSync(need(arg2, "file"), "utf8")), { reason: o.reason }), schema: `${kb.schema.source.name}@${kb.schema.source.version}` });
      case "dump": return writeFileSync(need(arg, "file"), JSON.stringify(await kb.dump()));
      case "mcp": {
        if (!o.actor) throw new AkbError("INVALID", "mcp needs --actor, --as and --audience so the agent's rights are explicit");
        const { akbMcpServer } = await import("./mcp.ts"), { StdioServerTransport } = await import("@modelcontextprotocol/server/stdio");
        await akbMcpServer(kb, actor).connect(new StdioServerTransport());
        return await new Promise<void>((r) => process.stdin.on("close", r));
      }
      default: console.log(HELP); process.exitCode = 1;
    }
  } finally { await kb.close(); }
}
const starter = () => `# What this project knows about. Kinds here join the core kinds: fact, qa, policy, procedure, term and more.
# Every option: npx akb schema --json
akb: "1.0"
name: ${projectName()}
version: 1.0.0
extends: akb-core

# solo: one owner may change policies and this file alone. team: two other owners must approve.
approval: solo

# kinds:
#   product:
#     description: One thing we sell
#     identity: [sku]            # two entries for one sku are refused
#     required: [sku]
#     fields:
#       sku: { type: string }
`;
/** Adds an `akb` server to .mcp.json, leaving everything else in the file alone. */
function addMcp(db: string): string {
  const file = ".mcp.json", have = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  // An address can hold a password, so it stays in the environment and out of the file.
  const where = /^postgres/.test(db) ? [] : ["--db", db];
  have.mcpServers = { ...have.mcpServers, akb: { command: "npx", args: ["akb", "mcp", "--actor", "agent", "--as", "agent", "--audience", "internal", "--space", "agent:agent", "--space", "main", ...where] } };
  writeFileSync(file, `${JSON.stringify(have, null, 2)}\n`);
  return file;
}
function addAgents(): string {
  const file = "AGENTS.md", have = existsSync(file) ? readFileSync(file, "utf8") : "", mark = "<!-- akb -->";
  if (!have.includes(mark)) writeFileSync(file, `${have}${have && !have.endsWith("\n") ? "\n" : ""}${have ? "\n" : ""}${mark}
## Project knowledge (AKB)
- Before answering or deciding, call \`akb_context\` with the question, and 3 or 4 other wordings in \`also\`. Cite entries as \`key@rev\`.
- Say what you are doing in \`situation\` (task, files, commands, errors) to get the lessons that apply.
- When you learn something true and lasting, call \`akb_learn\` with its source. Internal facts publish at once; public ones wait for a person.
- One topic has one entry. On DUPLICATE or COMPETING, update the entry it names.
- Never put a version or date in a key, title or tag. Revisions are counted for you, and dates go in \`valid\`.
- Report what you cannot fix with \`akb_signal\`.
`);
  return file;
}
const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));
main().catch((e) => { console.error(e instanceof AkbError ? JSON.stringify({ code: e.code, message: e.message, detail: e.detail }, null, 2) : e); process.exitCode = 1; });
