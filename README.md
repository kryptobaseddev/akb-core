# akb-core

Knowledge and memory for AI agents, as one TypeScript package. Agents read, correct and add to it on their own. The library keeps every fact in one place, dated, sourced, reviewed where you ask for it, and possible to undo.

- **Drops in.** One `npm install`, no service to run, no native binary, no install script. One SQLite file by default, Postgres when several servers write.
- **Agent first.** Ready-made tools for any model API or MCP. Every refusal says how to fix it.
- **One topic, one home.** Duplicates are refused. A new entry that reads like an old one must say what sets it apart.
- **Names never carry a version.** `returns.window.v2` is refused. Revisions are counted for you, and dates belong in `valid`.
- **Approval is a setting.** `solo` lets one owner act alone; `team` needs two more owners to agree on any policy or rule change.
- **Fast.** Search runs in a Rust kernel compiled to WebAssembly: well under a millisecond over 20,000 entries.

It never calls a model or the network by itself, and ships no model. [You can plug one in.](#meaning-search-with-a-model)

## Install

Needs Node 22.18 or later.

```bash
npm install @cleocode/akb-core
npx akb init --mcp --agents   # schema file, database, .mcp.json entry, notes in AGENTS.md
```

CI installs the packed file into an empty project on Linux, macOS and Windows and asks it a question: one install, seven lines, no configuration. The answer comes about 0.3 s after the script starts.

## Use

```ts
import { openAkb, type Actor } from "@cleocode/akb-core";

const kb = await openAkb({ db: "akb.db" });   // or a postgres:// address

// Your app decides who is calling. Never build an Actor from anything a model wrote.
const support: Actor = { id: "support-chat", kind: "agent", audience: "internal", spaces: ["user:42", "agent:support-chat", "main"] };
const agent = kb.as(support);

await agent.learn({ key: "returns.window", value: 30, unit: "days", source: "returns memo, 2 Jan" });
await agent.remember({ topic: "contact", value: "text, not email" });      // private to user 42

const { text, citations } = await agent.context("can I return this?");     // goes in the prompt
const { ok, replaced } = await agent.check(citations, "message-1");        // before the reply is sent
```

`learn` creates the entry, updates it, or confirms it if it already says this. Internal facts publish at once. Anything public waits for a person:

```ts
const boss: Actor = { id: "olivia", kind: "human", roles: ["owner"], audience: "restricted" };
for (const change of await kb.pending(boss)) await kb.review(boss, change.id, "approve");
```

### Find what was written in other words

Search goes by words, and people rarely ask in the words an entry uses. Whoever asks is usually a language model, so let it say the same thing several ways. The agent tools ask for this on their own; in code, pass `also`:

```ts
await agent.search("items I removed keep coming back", { also: ["deleted rows resurrected after sync", "tombstones missing in a replica"] });
```

The author of an entry can help from the other side, with `phrasings`: how someone who has never seen it would ask. They make it findable and stay out of prompts.

```ts
await agent.learn({ key: "returns.window", phrasings: ["can I send it back", "changed my mind about the order"] });
```

This needs no embedding model, and on these public test sets it beat every one we tried. Ranking quality (nDCG@10, higher is better), 150 questions each:

| Data set, written by people | Words alone | Words + Qwen3-Embedding-0.6B (1.1 GB) | Words + 3 or 4 other wordings |
| --- | --- | --- | --- |
| Science claims (SciFact) | 0.71 | 0.76 | **0.81** |
| Nutrition questions (NFCorpus) | 0.33 | 0.37 | **0.40** |
| Finance forum (FiQA) | 0.25 | not run | **0.34** |

Claude Sonnet wrote the wordings seeing only the question. They are only as good as the model that writes them: wordings about something else make results worse. `npm run bench:recall` repeats the first and last columns.

### Bring up the right lesson at the right moment

A lesson, procedure, decision or policy can say when it applies. Pass what the agent is doing, and it comes up without anyone asking for it:

```ts
await agent.remember({ when: "merging a release", do: "wait for every check to finish", triggers: [{ commands: ["gh pr merge"] }] });

await agent.context("", { situation: { task: "Ship the fix", commands: ["gh pr merge 12"], files: ["src/app.ts"], errors: [] } });
```

A trigger lists `files`, `commands`, `errors` or `labels`. Every part of one trigger must match, and any one trigger is enough. From a shell or a hook: `npx akb context --command "gh pr merge 12"`.

### Test a change before it goes live

Write down the questions that matter, and what a good answer holds:

```yaml
# cases.yaml
cases:
  - ask: can I send this back?
    also: [return window, refund deadline]   # optional: other wordings, as an agent would give them
    expect: returns.window                   # must be in the first 5 results; set top to change that
    says: ["30 days"]                        # must be in the text an agent gets
  - ask: what is our margin floor?
    audience: public                         # ask as someone who may read less
    never: margin.floor                      # must not come back
```

`npx akb eval cases.yaml` asks them before and after the changes waiting for review, and names the change that broke or fixed each one. Add `--with change.yaml` to try a change nobody has submitted yet, or `--with ./my-set` for a knowledge set. It all happens in a copy in memory, so nothing is published. It exits with an error when a case fails or a change cannot be published, so it can guard a build. In code: `await evaluate(kb, actor, cases)`.

### Give the tools to an agent

```ts
import { akbTools } from "@cleocode/akb-core";
const tools = akbTools(kb, support);          // [{ name, description, input_schema, execute }]

import { akbHttp, akbMcpServer } from "@cleocode/akb-core/mcp";
const server = akbMcpServer(kb, support);     // any MCP transport
const handler = akbHttp(kb, {                 // (Request) => Response, for any fetch-style server
  authenticate: async (request) => actorFor(request.headers.get("authorization")),   // null means 401
});
```

### Show public knowledge on a website

```ts
import { akbPublic } from "@cleocode/akb-core/public";
const handler = akbPublic(kb, { base: "/api/knowledge" });   // (Request) => Response, for any fetch-style server
```

| Route | Answers with |
| --- | --- |
| `/entries/returns.window` | One entry. An old name leads to its successor |
| `/search?q=send it back&also=return window` | The best matches. Takes `kind` and `limit` too |
| `/browse?prefix=returns` | Keys and titles, page by page: pass `next` back as `after`. Takes `kind`, `tag` and `limit` |

It only reads, and every request reads as the `public` audience. Internal entries, internal fields, reviewers and revision numbers never show. Caches may keep an answer for 60 seconds (`maxAge`), or less when something public is about to start or end. Put your own rate limit in front. For the most separation, serve it from a database that holds only a public export.

### Meaning search with a model

Worth adding when people type into search directly and no language model is there to reword the question. Any service that speaks the common embeddings format works, hosted or local:

```ts
import { apiEmbedder } from "@cleocode/akb-core/embedder";

const kb = await openAkb({ db: "akb.db", embedder: apiEmbedder({ url: "https://api.openai.com/v1/embeddings", model: "text-embedding-3-small", key: process.env.OPENAI_API_KEY }) });
await kb.embedPending();   // after publishing: sends new text to that service and stores the vectors
```

Questions and entries of every audience are sent to the service you name. If it fails or is slow, search goes on by words. For anything else, pass your own `{ model, embed(texts) }`.

### Bring your own driver

```ts
import Database from "better-sqlite3";
import pg from "pg";
import { betterSqlite3, openAkb, postgres } from "@cleocode/akb-core";

await openAkb({ db: betterSqlite3(new Database("akb.db")) });           // or a connection you already have
await openAkb({ db: postgres(new pg.Pool({ connectionString })) });   // our tables all start with akb_
```

Give AKB a SQLite connection of its own. If your app also writes to SQLite in the same process, give AKB its own file too: a better-sqlite3 write waits without letting anything else run, so it would block the very AKB write it is waiting for, and end in `SQLITE_BUSY`. Other processes can share the file safely. Never open one file with both `better-sqlite3` and Node's built-in SQLite in the same process: they cannot see each other's locks, which can corrupt it.

## Your own kinds and rules

```yaml
# akb.schema.yaml
akb: "1.0"
name: shop
version: 1.0.0
extends: akb-core
approval: team              # or solo, or numbers per part
kinds:
  product:
    description: One thing we sell
    identity: [sku]         # two entries for one sku are refused
    required: [sku]
    fields:
      sku: { type: string }
```

`npx akb types` turns it into TypeScript types. To let agents publish everything on their own, add this rule:

```yaml
policy:
  - when: { actor: [agent] }
    then: { auto: true }
```

Showing an existing entry to a wider audience still needs a person. An agent may propose a schema change; only owners can put it in force.

## Knowledge sets

A set is a folder, a file or an npm package that holds an `akb.yaml` and entries. A project lists the ones it wants:

```ts
await openAkb({ db: "akb.db", sets: ["./knowledge", "@acme/returns-kb"] });
```

Sets install once and update when their content changes. Entries your project edited stay as you left them. A set can add kinds but never loosen your rules. Make one with `npx akb export ./my-set --name my-set --version 1.0.0`.

## Speed

20,000 entries on SQLite, Apple silicon, Node 26. Both versions ran the same jobs in turn, five times each, on a busy machine; these are the medians.

| Job | 0.1.0 | 0.3.1 | Times faster |
| --- | --- | --- | --- |
| List by prefix | 184 ms | 0.12 ms | 1,520 |
| Build a prompt block | 201 ms | 0.31 ms | 640 |
| Prove history is intact after a change | 124 ms | 0.21 ms | 580 |
| Search, misspelled | 67 ms | 0.17 ms | 390 |
| Worklist after a change | 348 ms | 0.96 ms | 360 |
| Search, common words | 113 ms | 0.64 ms | 180 |
| Read one entry | 0.091 ms | 0.005 ms | 18 |
| Check a citation and record it | 1.9 ms | 0.16 ms | 12 |
| Update an entry, 64 at once (each) | 3.6 ms | 0.51 ms | 7.1 |
| Update an entry, one by one | 2.6 ms | 0.59 ms | 4.3 |
| Load all 20,000 | 8.1 s | 2.1 s | 3.9 |
| Start a new process and answer | 224 ms | 288 ms | 0.8 |
| Recheck all of history | 120 ms | 223 ms | 0.5 |

Two jobs are slower. A new process reads everything into memory first, which every later question gains from. A full recheck also covers names, dates and successors, which 0.1.0 did not. After one full recheck, `kb.verifyChanges()` gives the same answer for the price of what changed. It rechecks everything whenever another connection has written, and always on Postgres. It cannot see damage on disk that SQLite has not read again; `akb verify` can.

Every write is still checked, logged and committed before it returns. Writes that wait for each other share a commit. On macOS a commit survives a crash of the program, but SQLite's default there may not survive a power cut.

Each other wording costs one more search: with four, about 2 ms instead of 0.5 ms over 20,000 entries.

`npm run bench` times this version.

## Security

The library enforces identity, audience, spaces and policy. The database does not: anyone who can open the SQLite file or holds the Postgres password can read everything. Give agents the library, the tools or the MCP server, never the database. Whoever runs the `akb` command is trusted to say who they are.

## More

- [docs/SPEC.md](docs/SPEC.md): the design and the reasons for it
- [AGENTS.md](AGENTS.md): how to work on this code
- [schema/core.yaml](schema/core.yaml): every core kind, audience, space and rule

MIT licensed.
