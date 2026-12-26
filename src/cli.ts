#!/usr/bin/env node
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { stringify } from "yaml";
import { z } from "zod";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { akbReview } from "./review.ts";
import { readWrites, refusal } from "./tools.ts";
import { Submitted, UNDO_RUN_NOTE, type KindMap } from "./engine.ts";
import { readCases } from "./eval.ts";
import { MOST, PAGE, SCREEN } from "./limits.ts";
import { readJson } from "./util.ts";
import { BUNDLE_FORMAT, CALLERS, CONFLICTS, DEFAULT_AUDIENCE, MAIN, PUBLIC, REPORTS, TOOL_SETS, inside, placed } from "./names.ts";
import { JsonObject, checked, isJson, isOneOf, readYaml } from "./schema.ts";
import { Akb, AkbError, Schema, SchemaFile, evaluate, exportBundle, generateTypes, importBundle, parseSchema, readBundle, writeFolder, type Actor } from "./index.ts";
import { connect, findSet, projectName } from "./open.ts";

const HELP = `akb <command>
For agents, in few words (the same as the tools ask, read, write and more):
  ask [words] [--also w] [--task t] [--file f] [--command c] [--error e] [--label l] [--at date] [--part n]
  read <key|key@rev|prefix.*|*>... [--find words] [--part n] [--why] [--at date] [--known time|number] [--reply id]
  write '<json>' [--source document:ref] [--reason r]   one change, or a list; - reads it from stdin
  changes --since <number|date> [key|prefix.*] [--limit n] | todo [--limit n] | kinds [kind]
  report [key] --problem wrong|outdated|conflict|unclear|gap --note n
Each call starts fresh, so name the revision you read: write '{"key": "returns.window@3", "value": 45}'
For people and scripts, in JSON:
  init [--mcp] [--agents]      create akb.schema.yaml and the database; --mcp adds AKB to .mcp.json,
                               --agents adds usage notes to AGENTS.md
  import <path|npm-package> [--dry-run] [--conflicts ours|theirs] [--prune] [--prefix p] [--into space]
  export <file.json|folder> --name n --version v [--audience public] [--lock]
  get <key> [--at date] [--known time] | list [prefix] | history <key>
  search [words] [--also w] [--task t] [--file f] [--command c] [--error e] [--label l] [--limit n]
                               by words, by what you are doing, or both; --also is another wording of
                               the same question; all but --task may repeat
  context [words]              the same, as text ready for a prompt
  submit <file.yaml>           a change set: { reason, evidence, ops }
  eval <cases.yaml> [--with change.yaml|set] [--published] [--all]
                               ask test questions before and after the changes waiting for review, and
                               say which change broke which; --with also tries one not submitted yet,
                               --published leaves waiting changes out, --all lists passing cases too
  review [--port n]            open a page on this machine to approve, reject, look back and undo
  pending | approve <id> | reject <id> | undo <id> --reason r | undo-run <run> --reason r
                               ${(UNDO_RUN_NOTE.match(/.{1,72}(?= |$)/g) ?? []).map((l) => l.trim()).join("\n                               ")}
  worklist                     what needs attention
  verify                       recompute every hash; also tells what an older release wrote with less in the
                               log, and what only a person can judge
  schema [--json]              show the active schema, or the JSON Schema for schema files
  schema apply <file>          adopt a schema after checking every entry against it, or propose it
                               when the approval setting asks for more people
  types                        TypeScript types for the active schema
  dump <file> | restore <file> full copy with history, also between SQLite and Postgres
  mcp --actor agent --as id --audience a [--space s] [--tools lean|compact|full]
                               serve agents over stdio; full is thirteen tools that answer in JSON
Options: --db path|postgres-url (or AKB_DB, default akb.db)  --as id  --actor human|agent|system
         --role r  --audience a  --space s   Whoever runs this command is trusted to say who they are.`;

const { values: o, positionals: [cmd, ...args] } = parseArgs({ allowPositionals: true, options: {
  db: { type: "string" }, as: { type: "string" }, actor: { type: "string" }, role: { type: "string", multiple: true }, audience: { type: "string" }, space: { type: "string", multiple: true },
  "dry-run": { type: "boolean" }, conflicts: { type: "string" }, prune: { type: "boolean" }, prefix: { type: "string" }, into: { type: "string" }, name: { type: "string" }, version: { type: "string" }, lock: { type: "boolean" },
  at: { type: "string" }, known: { type: "string" }, also: { type: "string", multiple: true }, task: { type: "string" }, file: { type: "string", multiple: true }, command: { type: "string", multiple: true }, error: { type: "string", multiple: true }, label: { type: "string", multiple: true }, reason: { type: "string" }, json: { type: "boolean" }, with: { type: "string", multiple: true }, published: { type: "boolean" }, all: { type: "boolean" }, find: { type: "string" }, part: { type: "string" }, why: { type: "boolean" }, reply: { type: "string" }, since: { type: "string" }, limit: { type: "string" }, source: { type: "string", multiple: true }, problem: { type: "string" }, note: { type: "string" }, tools: { type: "string" }, port: { type: "string" }, mcp: { type: "boolean" }, agents: { type: "boolean" }, help: { type: "boolean" } } });

const [arg, arg2] = args;
/** An option that takes one of a few words. */
function among<const V extends string>(name: string, given: string | undefined, words: readonly V[]): V | undefined {
  if (given === undefined || isOneOf(words, given)) return given;
  throw new AkbError("INVALID", `--${name} is ${words.join(", ")}, not "${given}"`);
}
/** What `akb dump` writes. `restore` looks at every cell of it. */
const Dump = z.object({ tables: z.record(z.string(), z.array(JsonObject)) });
const yamlIn = (path: string) => readYaml(readFileSync(path, "utf8"));

async function main() {
  if (!cmd || o.help) return console.log(HELP);
  if (cmd === "schema" && o.json) return print(z.toJSONSchema(SchemaFile, { io: "input" }));
  if (cmd === "types" && !existsSync(o.db ?? process.env.AKB_DB ?? "akb.db")) return process.stdout.write(generateTypes(new Schema(existsSync("akb.schema.yaml") ? parseSchema(readFileSync("akb.schema.yaml", "utf8")) : undefined)));
  const url = o.db ?? process.env.AKB_DB ?? "akb.db", pg = /^postgres(ql)?:/.test(url);
  if (!pg && !["init", "restore"].includes(cmd) && !existsSync(url)) throw new AkbError("NOT_FOUND", `${url} does not exist; run akb init`);
  if (cmd === "init" && !existsSync("akb.schema.yaml")) writeFileSync("akb.schema.yaml", starter());
  const kind = among("actor", o.actor, CALLERS) ?? "human", tools = among("tools", o.tools, TOOL_SETS), conflicts = among("conflicts", o.conflicts, CONFLICTS), problem = among("problem", o.problem, REPORTS);
  const driver = await connect(url);
  if (cmd === "restore") { const kb = await Akb.restore(driver, checked(Dump, readJson(readFileSync(arg!, "utf8")), arg)); print({ restored: true, head: await kb.head() }); return kb.close(); }
  const kb = await Akb.open<KindMap>(driver, cmd === "init" && existsSync("akb.schema.yaml") ? { schema: parseSchema(readFileSync("akb.schema.yaml", "utf8")) } : {});
  const all = kb.schema.audiences();
  // Default to whoever can read the most, which is the schema's top audience.
  const top = all.reduce((a, b) => kb.schema.readable(b).size > kb.schema.readable(a).size ? b : a);
  const actor: Actor = { id: o.as ?? process.env.USER ?? "cli", kind, roles: o.role ?? (kind === "human" ? ["owner"] : []), audience: cmd === "export" ? top : o.audience ?? top, spaces: o.space ?? [MAIN] };
  const whole = (name: "limit" | "part") => { const v = o[name], n = Number(v); if (v !== undefined && !(Number.isSafeInteger(n) && n > 0)) throw new AkbError("INVALID", `--${name} is a whole number above 0`); return v === undefined ? undefined : n; };
  const limit = whole("limit"), part = whole("part"), where = placed(arg ?? "", undefined);
  // What is left out goes to the other stream, so the answer can still be read by a program.
  const note = (s: string) => console.error(s);
  const need = (v: string | undefined, what: string) => { if (!v) throw new AkbError("INVALID", `${what} is required`); return v; };
  try {
    switch (cmd) {
      case "init": {
        const wrote = [...(o.mcp ? [addMcp(url)] : []), ...(o.agents ? [addAgents()] : [])];
        return print({ ...(wrote.length ? { wrote } : {}), ready: url, dialect: kb.dialect, schema: `${kb.schema.source.name}@${kb.schema.source.version}`, kinds: [...kb.schema.kinds.keys()] });
      }
      case "import": return print(await importBundle(kb, actor, readBundle(findSet(need(arg, "path")), kb.schema), { dryRun: o["dry-run"], conflicts, prune: o.prune, prefix: o.prefix, into: o.into, reason: o.reason }));
      case "export": {
        const b = await exportBundle(kb, { ...actor, audience: o.audience ?? PUBLIC }, { name: need(o.name, "--name"), version: need(o.version, "--version"), locked: o.lock, spaces: actor.spaces, prefix: o.prefix, withSchema: true });
        if (/\.json$/.test(need(arg, "path"))) writeFileSync(arg!, JSON.stringify(b, null, 2)); else writeFolder(arg!, b, kb.schema);
        return print({ entries: b.entries.length, audience: o.audience ?? PUBLIC, digest: b.digest });
      }
      case "ask": { const s = { task: o.task, files: o.file, commands: o.command, errors: o.error, labels: o.label }; return console.log((await kb.as(actor).ask(args.join(" "), { also: o.also, at: o.at, part, ...(Object.values(s).some((x) => x !== undefined) ? { situation: s } : {}) })).text); }
      case "read": need(arg, "a key"); return console.log(await kb.as(actor).read(args, { find: o.find, part, why: o.why, at: o.at, known: o.known && /^\d+$/.test(o.known) ? Number(o.known) : o.known, reference: o.reply }));
      case "write": { const { list, how } = readWrites(readYaml(arg === "-" ? readFileSync(0, "utf8") : need(arg, "a change")), { source: o.source, why: o.reason }); return console.log((await kb.as(actor).write(list, how)).text); }
      case "changes": { const since = need(o.since, "--since"); return console.log(await kb.as(actor).changes(/^\d+$/.test(since) ? Number(since) : since, { prefix: arg, limit })); }
      case "todo": return console.log(await kb.as(actor).todo(limit));
      case "kinds": return console.log(kb.as(actor).kinds(arg));
      case "report": await kb.signal(actor, { kind: problem ?? "unclear", note: need(o.note, "--note"), key: arg }); return console.log("Reported.");
      case "get": need(arg, "key"); return print(await kb.get(actor, where.key, { at: o.at, known: o.known, ...(where.space ? { spaces: [where.space] } : {}) }));
      case "search": case "context": {
        const s = { task: o.task, files: o.file, commands: o.command, errors: o.error, labels: o.label }, situation = Object.values(s).some((x) => x !== undefined) ? s : undefined;
        if (cmd === "context") { const c = await kb.context(actor, { query: arg, also: o.also, at: o.at, situation }); if (c.left_out.length) note(`Did not fit: ${c.left_out.join(", ")}`); if (c.more) note("More match; search with --limit lists them."); return c.text ? console.log(c.text) : undefined; }
        const most = limit ?? PAGE.search.normal, hits = await kb.search(actor, situation ? arg ?? "" : need(arg, "words"), { also: o.also, at: o.at, situation, limit: most + 1 });
        if (hits.length > most) note(`More match; --limit ${most * 4} shows more.`);
        return print(hits.slice(0, most));
      }
      case "list": { const { key, space } = inside(arg ?? ""); return print(await kb.list(actor, { prefix: key, limit: PAGE.list.most, ...(space ? { spaces: [space] } : {}) })); }
      case "history": need(arg, "key"); return print(await kb.history(actor, where.key, { space: where.space ?? o.space?.[0] }));
      case "submit": return print(await kb.submit(actor, checked(Submitted, yamlIn(need(arg, "file")))));
      case "eval": {
        const cases = readCases(yamlIn(need(arg, "file")));
        const changes = (o.with ?? []).map((w) => { const path = findSet(w), one = statSync(path).isDirectory() ? undefined : yamlIn(path); return one && typeof one === "object" && "ops" in one ? checked(Submitted, one, w) : readBundle(path, kb.schema); });
        const r = await evaluate(kb, actor, cases, { pending: !o.published, changes });
        if (!r.ok) process.exitCode = 1;
        return print(o.all ? r : { ...r, cases: r.cases.filter((c) => !c.ok || c.before) });
      }
      case "review": return await serve(kb, actor);
      case "pending": return print(await kb.pending(actor));
      case "approve": case "reject": return print(await kb.review(actor, need(arg, "id"), cmd, o.reason));
      case "undo": return print({ seq: await kb.undo(actor, need(arg, "id"), need(o.reason, "--reason")) });
      case "undo-run": return print(await kb.undoRun(actor, need(arg, "run"), need(o.reason, "--reason")));
      case "worklist": return print(await kb.worklist(actor));
      case "verify": { const { problems: bad, older, unvouched } = await kb.checkIntegrity(); print({ intact: !bad.length, problems: bad, ...(older ? { written_with_less_in_the_log: older } : {}), ...(unvouched.length ? { unvouched } : {}) }); if (bad.length) process.exitCode = 1; return; }
      case "types": return void process.stdout.write(generateTypes(kb.schema));
      case "schema": if (arg !== "apply") return console.log(stringify(kb.schema.source)); return print({ ...await kb.setSchema(actor, parseSchema(readFileSync(need(arg2, "file"), "utf8")), { reason: o.reason }), schema: `${kb.schema.source.name}@${kb.schema.source.version}` });
      case "dump": return writeFileSync(need(arg, "file"), JSON.stringify(await kb.dump()));
      case "mcp": {
        if (!o.actor) throw new AkbError("INVALID", "mcp needs --actor, --as and --audience so the agent's rights are explicit");
        const { akbMcpServer } = await import("./mcp.ts"), { StdioServerTransport } = await import("@modelcontextprotocol/server/stdio");
        await akbMcpServer(kb, actor, { tools }).connect(new StdioServerTransport());
        return await new Promise<void>((r) => process.stdin.on("close", r));
      }
      default: console.log(HELP); process.exitCode = 1;
    }
  } catch (e) {
    if (!(e instanceof AkbError) || !["ask", "read", "write", "changes", "todo", "kinds", "report"].includes(cmd)) throw e;
    console.error(refusal(e, kb)); process.exitCode = 1;
  } finally { await kb.close(); }
}
/** The review screen on this machine only. The address holds a one-time secret, so no other user, page or program can use it. */
async function serve(kb: Akb<KindMap>, actor: Actor) {
  const secret = randomBytes(SCREEN.secret).toString("base64url"), cookie = "akb_review", screen = akbReview(kb, { authenticate: () => actor, onError: (e) => console.error(e) });
  const portOf = () => { const at = server.address(); return at && typeof at === "object" ? at.port : 0; };
  const server = createServer(async (req, res) => {
    const port = portOf(), url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`), say = (status: number, headers: Record<string, string>, body: string) => { res.writeHead(status, headers).end(body); };
    // Another name for this address means a page elsewhere is reaching in through DNS.
    if (req.headers.host !== `127.0.0.1:${port}`) return say(SCREEN.forbidden, {}, "forbidden");
    if (url.searchParams.get("key") === secret && url.pathname === "/") return say(SCREEN.opened, { location: "/", "set-cookie": `${cookie}=${secret}; HttpOnly; SameSite=Strict; Path=/`, "referrer-policy": "no-referrer" }, "");
    if (!(req.headers.cookie ?? "").split(/; */).includes(`${cookie}=${secret}`)) return say(SCREEN.unknown, { "content-type": "text/plain" }, "Open the address that akb review printed.");
    const parts: Buffer[] = [];
    let size = 0;
    for await (const p of req as AsyncIterable<Buffer>) { size += p.length; if (size > MOST.reviewBytes) return say(SCREEN.tooLarge, { connection: "close" }, "too large"); parts.push(p); }
    const r = await screen(new Request(url, { method: req.method!, headers: Object.entries(req.headers).flatMap(([k, v]): [string, string][] => v === undefined ? [] : [[k, String(v)]]), ...(parts.length ? { body: Buffer.concat(parts) } : {}) }));
    say(r.status, Object.fromEntries(r.headers), await r.text());
  });
  await new Promise<void>((ok, no) => server.once("error", no).listen(Number(o.port ?? 0), "127.0.0.1", ok));
  console.log(`Review as ${actor.id}: http://127.0.0.1:${portOf()}/?key=${secret}\nPress Ctrl+C to stop.`);
  await new Promise<void>((done) => { for (const s of ["SIGINT", "SIGTERM"] as const) process.once(s, () => done()); });
  server.closeAllConnections(); server.close();
}
const starter = () => `# What this project knows about. Kinds here join the core kinds: fact, qa, policy, procedure, term and more.
# Every option: npx akb schema --json
akb: "${BUNDLE_FORMAT}"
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
  const file = ".mcp.json", have = existsSync(file) ? checked(JsonObject, readJson(readFileSync(file, "utf8")), file) : {};
  // An address can hold a password, so it stays in the environment and out of the file.
  const where = /^postgres/.test(db) ? [] : ["--db", db];
  have.mcpServers = { ...(isJson(have.mcpServers) ? have.mcpServers : {}), akb: { command: "npx", args: ["akb", "mcp", "--actor", "agent", "--as", "agent", "--audience", DEFAULT_AUDIENCE, "--space", "agent:agent", "--space", MAIN, ...where] } };
  writeFileSync(file, `${JSON.stringify(have, null, 2)}\n`);
  return file;
}
function addAgents(): string {
  const file = "AGENTS.md", have = existsSync(file) ? readFileSync(file, "utf8") : "", mark = "<!-- akb -->";
  if (!have.includes(mark)) writeFileSync(file, `${have}${have && !have.endsWith("\n") ? "\n" : ""}${have ? "\n" : ""}${mark}
## Project knowledge (AKB)
- Before answering or deciding, call \`akb_ask\` with the question, and 3 or 4 other wordings in \`also\`. Cite entries as \`key@rev\`.
- Say what you are doing in \`doing\` (the task, \`file:\`, \`cmd:\`, \`error:\`) to get the rules and lessons that apply.
- When you learn something true and lasting, call \`akb_write\` with its source. Internal facts publish at once; public ones wait for a person.
- One topic has one entry. On COMPETING or CONFLICT, change the entry it names.
- To check something you read earlier, call \`akb_read\` with its \`key@rev\`. To catch up, call \`akb_more\` with \`changes\`.
- Never put a version or date in a key, title or tag. Revisions are counted for you, and dates go in \`from\` and \`to\`.
- Report what you cannot fix with \`akb_more\`, \`report\`.
`);
  return file;
}
const print = (v: object | null) => console.log(JSON.stringify(v, null, 2));
main().catch((e: unknown) => { console.error(e instanceof AkbError ? JSON.stringify({ code: e.code, message: e.message, detail: e.detail }, null, 2) : e); process.exitCode = 1; });
