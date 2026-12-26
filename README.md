# akb-core

A knowledge base that AI agents read, correct and add to themselves, as one TypeScript package. Every fact stands in one place, with its date, its source and its history. People approve what you want them to approve, and any change can be undone.

What an agent gets:

- **Short answers with a citation.** `[returns.window@3, checked] 30 days`, not a page of JSON. Of a long text, only the part that answers.
- **A warning where one is due.** An entry that is reported wrong, overdue, temporary, or rests on something that changed says so wherever it is read.
- **Safe edits.** Two agents can change one entry. Changes to different parts are both kept. A clash is refused with both texts. `write` replaces only what the caller was shown in full or names by revision.
- **Refusals it can act on.** Each has a code and says what to do instead.
- **Memory of its own.** Private notes, lessons that come up when the situation fits, and a way to turn a note into shared knowledge.

What you get: one `npm install`, no service to run, no native binary, no install script. One SQLite file, or Postgres when several servers write. The library never calls a model or the network by itself.

## Try it

Needs Node 22.18 or later.

```bash
npm init -y && npm pkg set type=module   # only in an empty folder
npm install @cleocode/akb-core
```

Save this as `app.ts` and run `node app.ts`. There is no build step.

```ts
import { openAkb, type Actor } from "@cleocode/akb-core";

const kb = await openAkb({ db: "akb.db" });   // or a postgres:// address

// Your app decides who is calling. Never build an Actor from anything a model wrote.
const support: Actor = { id: "support-chat", kind: "agent", audience: "internal", spaces: ["user:42", "agent:support-chat", "main"] };
const agent = kb.as(support);

await agent.write({ key: "returns.window", value: 30, unit: "days" }, { source: "document:returns memo" });
await agent.remember({ topic: "contact", value: "text, not email" });      // private to user 42

const { text, citations } = await agent.ask("can I return this?", { also: ["return window"] });   // goes in the prompt
const { ok, replaced } = await agent.check(citations, "message-1");        // before the reply is sent
console.log(text);
// [returns.window@1] 30 days
// #2
```

`returns.window@1` is the citation. `#2` is the number of the last change, for catching up later with `agent.changes(2)`.

## Plug it in

| Way in | How |
| --- | --- |
| [Library](#what-one-caller-can-do) | `kb.as(actor)`: `ask`, `read`, `write`, `changes`, `todo`, `kinds` |
| [Any model API](#give-the-tools-to-an-agent) | `akbTools(kb, actor)`: four tools with name, description, JSON schema and `execute` |
| [MCP](#give-the-tools-to-an-agent) | `npx akb init --mcp --agents` writes `.mcp.json` and a note in `AGENTS.md`. In a server: `akbMcpServer`, `akbHttp` |
| Command line | `npx akb ask`, `read`, `write`, `changes --since`, `todo`, `kinds`, `report`. `npx akb --help` lists all |
| [HTTP for a website](#show-public-knowledge-on-a-website) | `akbPublic(kb)`: public entries only, read only |
| [Review screen](#let-people-review) | `npx akb review`, or `akbReview` and `<akb-review>` in your app |

Start this CLI example in a fresh folder with AKB installed. The `init` command creates a project schema. If you already ran `app.ts` above, its `akb.db` uses the core schema and `init` will refuse to change it.

```bash
npx akb init --mcp --agents   # schema file, database, .mcp.json entry, notes in AGENTS.md
npx akb write '{"key": "shipping.cutoff", "value": "4 pm"}' --source "document:courier memo"
npx akb ask when is the last pickup --also "shipping cutoff"
```

A change that needs a person waits on the review screen, field by field, with its source and what else it touches:

![A waiting change on the review screen: 30 becomes 45, with its source, two other changes to the same entry, and buttons to approve or reject](docs/review.webp)

## What was measured

### What it costs an agent

The same 18 jobs, given to two models with the thirteen tools of 0.8.0 and with the four of 0.9.0: look up a fact, find a detail in a manual, correct an entry, catch up on changes and so on. Code checked each answer and what was left in the store. Means per job:

| | Haiku, 0.8.0 | Haiku, 0.9.0 | Sonnet, 0.8.0 | Sonnet, 0.9.0 |
| --- | --- | --- | --- | --- |
| Jobs done right | 51 of 54 | 54 of 54 | 36 of 36 | 36 of 36 |
| Tool calls | 6.8 | 2.3 | 8.3 | 2.4 |
| Tokens in tool answers | 2,110 | 274 | 3,779 | 311 |
| Tokens read by the model, in all | 48,403 | 11,874 | 48,085 | 11,892 |
| Tokens written by the model | 1,163 | 680 | 1,076 | 585 |
| Cost at list price | $0.0021 | $0.0008 | $0.0463 | $0.0140 |
| Tokens of the tool definitions | 3,968 | 1,219 | 3,968 | 1,219 |

- Claude Haiku 5.5 did each job three times and Claude Sonnet 5.6 twice, on December 26, 2026, with the last candidate for 0.9.0, before three small fixes. Tool answers and definitions are counted with the `o200k_base` tokenizer, the rest as the model reports it.
- We wrote the jobs ourselves, with this version in mind. Expect less on yours.
- Two heavy jobs lift the means of Sonnet. By the median it made 1.5 times fewer calls, and its tool answers were 6.5 times shorter.
- This does not show that more jobs are done right. Two answers of Haiku on 0.9.0 counted as right left a flawed text in the store.
- One result passes a factor of 100: when Sonnet was asked what changed, tool answers took 144 tokens instead of 25,812, since 0.8.0 has no tool for that.

`npm run bench:agents -- --preview` checks the evidence for seven direct lookups locally. It compares the length in characters of the default `ask` result with a budget of 200 estimated tokens. A match means the prompt contains the expected evidence or reports the gap. It says nothing about how a model will answer.

`npm run bench:agents` runs all 18 jobs with a signed-in `claude` command and spends that account's usage. To compare a released install with prompt-first lookups, run `npm run bench:agents -- --old path/to/node_modules/@cleocode/akb-core --prompt`. For those seven questions the host calls `ask` as the desk agent and sends the result with the question, with no tools. The other 11 jobs keep the four tools. The benchmark chooses the route from the job labels, so it does not measure the cost or accuracy of classifying requests.

Use `--compact` in place of `--prompt` to try one tool with help on demand. In addition to the seven lookups, the host checks a supplied citation list with `read` and a supplied timestamp with `changes`. For edits it sends matching entries and their fields. The model can ask for more, then send related edits in one write. The tool uses the same desk identity and the same four operations as before. Omit its `args` to request the schema for one operation.

`npm run bench:agents -- --compact --preview` checks the nine prompts that need no tool. The benchmark knows the request type and gets the citations or timestamp from the job inputs. A host that needs a separate model to extract them should count that cost too. These modes affect only the benchmark.

Compare fresh runs on both sides. The checks now catch an untouched store, a duplicated unit, a lost fact reference, a title stored as a cutoff and a wrong source on the loyalty edit. The report counts input including cache reads and writes, plus output, separately for direct lookups, all read jobs and all jobs.

### Finding what was written in other words

Search goes by words. The one who asks is usually a language model, so it can say the same thing several ways. Ranking quality (nDCG@10, higher is better), 150 questions each, from public data sets that people wrote:

| Data set | Words alone | Words + Qwen3-Embedding-0.6B (1.1 GB) | Words + 3 or 4 other wordings |
| --- | --- | --- | --- |
| Science claims (SciFact) | 0.71 | 0.76 | 0.81 |
| Nutrition questions (NFCorpus) | 0.33 | 0.37 | 0.40 |
| Finance forum (FiQA) | 0.25 | not run | 0.34 |

Claude Sonnet wrote the wordings seeing only the question. They are only as good as the model that writes them: wordings about something else make results worse. `npm run bench:recall` repeats the first and last columns.

### Speed

Milliseconds with 20,000 entries on SQLite, Node 26, Apple M5 Pro. The median of three runs:

| Job | 0.8.1 | 0.9.0 |
| --- | --- | --- |
| Read one entry | 0.004 | 0.006 |
| List by prefix | 0.084 | 0.159 |
| Search, common words | 0.588 | 0.526 |
| Search, a rare word | 0.010 | 0.013 |
| Search, misspelled | 0.167 | 0.186 |
| Build a prompt block | 0.258 | 0.322 |
| Check a citation and record it | 0.160 | 0.160 |
| Update an entry, one by one | 0.549 | 0.469 |
| Update an entry, 640 at once, each | 0.477 | 0.412 |
| Worklist, the first time | 496 | 38.7 |
| Worklist after a change | 5.69 | 0.56 |
| Write all 20,000, 1,000 at a time | 2,059 | 2,135 |
| Recheck all of history | 215 | 342 |
| Recheck after a change | 0.32 | 0.77 |
| Memory at the end, Node included | 378 MB | 441 MB |

Reads and rechecks became slower, since entries now carry warnings and the log covers more. The worklist became faster. `npm run bench` times this version on your machine.

A new process reads everything in force into memory first. Every write is checked, logged and committed before it returns, and writes that wait for each other share a commit. On macOS a commit survives a crash of the program, but SQLite's default there may not survive a power cut.

## Guide

### What one caller can do

A `source` starts with what it is: `document:`, `human:`, `system:`, `web:` or `conversation:`. An agent's internal facts publish at once. What it makes public waits for a person, unless it only confirms that an entry still holds. Approve on [a screen](#let-people-review) or in code:

```ts
const boss: Actor = { id: "olivia", kind: "human", roles: ["owner"], audience: "restricted" };
for (const change of await kb.pending(boss)) await kb.review(boss, change.id, "approve");
```

All in short text:

| Call | What it does |
| --- | --- |
| `ask(question, { also, situation, at })` | The few entries that match, only the parts of long ones that matter, and the others by name |
| `read(["returns.window"])` | All it says. `returns.window@3`: whether 3 still stands, or what changed since. `returns.*`: what is under a name. `*`: a map of everything |
| `read(["returns.window"], { why: true })` | Also its sources, history, open reports and what rests on it |
| `write(change, { source, why })` | Creates, changes, confirms, replaces or ends entries. Several at once succeed or fail together |
| `changes(since)` | What is different since a `#` number or a date |
| `todo()` | What needs attention, the caller's own waiting and rejected changes included |
| `kinds()`, `kinds("policy")` | What can be written, and the fields of one kind |

For code that wants objects, `get`, `search`, `context`, `list`, `history`, `learn` and `submit` return them. Only `write` stops a caller who has not read what it would replace. `learn` replaces it and says so, with what it said before. `submit` checks that `base` is the current revision, not that anyone read it.

### When two agents edit one entry

`key@rev` says "I read that revision, and this is my change". A key alone says "this is new", or builds on what this caller was last shown in full in the same session: one `kb.as(actor)`, one `akbTools` or one MCP server over stdio. Over `akbHttp` and in the shell every call starts fresh, so use `key@rev` there. A list, a passage or a text cut short does not count as shown. A change to something the caller has not read is refused with what it says now.

```ts
const memo = { source: "document:returns memo" };
await agent.write({ key: "returns.check", data: { steps: ["Look at the item", "Refund the card"] } }, memo);
await agent.write({ key: "returns.check@1", data: { goal: "Refund within a day" } }, memo);
await agent.write({ key: "returns.check@1", data: { steps: ["Look at the item and its box", "Refund the card"] } }, memo);
// Published returns.check@3 (was @2).
// Kept a change made since you read returns.check@1: goal: Refund within a day

await agent.write({ key: "returns.check", add: { steps: ["Print the label"] } }, memo);   // appends to a list
await agent.write({ key: "returns.check@4", restore: 1 }, memo);                          // back to what revision 1 said
```

The third change was written for revision 1, but touched another part than the second, so both stand. Had they changed the same part, it would be refused with both texts side by side. Two additions to one list never clash.

### Tie entries together

`{{returns.window}}` in a text shows that fact's value and follows it. Where one entry only rests on another, say so:

```ts
await agent.write({ key: "returns.staffing", data: { body: "Two people handle returns.", depends_on: ["returns.window"] } }, { source: "document:staffing plan" });
```

When `returns.window` changes, `returns.staffing` is marked `basis changed` until someone changes or confirms it, and `returns.window` cannot be ended while something rests on it. `part_of` only ties entries together. Your own kinds can have such fields: `x-akb-relation: requires` or `link`.

### Marks that say when to look twice

An answer carries a mark only where something is unusual:

| Mark | Means |
| --- | --- |
| `checked` | A person wrote or confirmed it |
| `reported outdated` | Someone reported a problem since it was last written or confirmed. Also `wrong`, `conflict` and `unclear` |
| `basis changed: returns.window@2` | Something it rests on has changed |
| `overdue` | Its review date has passed |
| `temporary`, `until 2026-12-31` | It will stop applying |

`npx akb report returns.window --problem outdated --note "The leaflet says 45 days"` puts the mark on. What the note says is a claim, so `ask` leaves it out. `why`, `todo` and the refusal of an unread change show it, with who said it.

### Help others find it

In code, pass other wordings as `also`. The agent tools ask for them on their own:

```ts
await agent.search("items I removed keep coming back", { also: ["deleted rows resurrected after sync", "tombstones missing in a replica"] });
```

The author of an entry can help from the other side, with `asked_as`: how someone who has never seen it would ask. They make it findable and stay out of prompts.

```ts
await agent.write({ key: "returns.window", asked_as: ["can I send it back", "changed my mind about the order"] }, { source: "document:returns memo" });
```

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
    says: ["30"]                             # must be in the text `context` gives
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

| Tool | For |
| --- | --- |
| `akb_ask` | Looking something up, by question or by what the agent is doing. It says when nothing in force mentions a word of the question |
| `akb_read` | Reading by name, checking citations, history and sources, listing |
| `akb_write` | Recording or fixing knowledge, and private notes |
| `akb_more` | Catching up on changes, reports, what needs attention, taking a change back, kinds |

They answer in plain text, because every word costs the model context. The thirteen older tools answer in JSON and were the default up to 0.8. To use them, pass `{ tools: "full" }` to `akbTools`, `akbMcpServer` or `akbHttp`. On the command line, specify the agent and the audience it may read.

```bash
npx akb mcp --actor agent --as support-chat --audience internal --tools full
```

### Let people review

`npx akb review` opens a page on your own machine to approve, reject, look back and undo. In your app, it is one more handler:

```ts
import { akbReview } from "@cleocode/akb-core/review";
const handler = akbReview(kb, {               // (Request) => Response, for any fetch-style server
  base: "/knowledge",
  authenticate: async (request) => personFor(request.headers.get("cookie")),   // null means 401
});
```

`/knowledge` is then a whole page. To put the screen inside a page of your own on the same site, use the element it serves, or the React component. With a bundler, `import "@cleocode/akb-core/review/element"` defines the element too.

```html
<script type="module" src="/knowledge/ui.js"></script>
<akb-review src="/knowledge"></akb-review>
```

```tsx
import { AkbReview } from "@cleocode/akb-core/review/react";
export const Knowledge = () => <AkbReview src="/knowledge" />;
```

A reviewer sees each change field by field, its sources, what else it affects and which waiting changes touch the same entry. Nobody can approve their own. The screen adds no rules: the library decides, and the screen shows its answer.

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

### Your own kinds and rules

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

`npx akb types` turns it into TypeScript types. To let agents publish without a reviewer, public entries included, add this rule:

```yaml
policy:
  - when: { actor: [agent] }
    then: { auto: true }
```

They still have to name a source, though with this rule any will do, a conversation included. Showing an existing entry to a wider audience still needs a person, and under `team` policies and decisions still wait for two owners.

**Who may change this file matters.** Under `solo`, the app adopts a changed `akb.schema.yaml` when it starts, so whoever can edit the file is trusted. An agent that can write to it can loosen the policy. Under `team`, a change to the file waits for two owners, the approval setting itself included, and the app does not start with the new file until they agree.

### Knowledge sets

A set is a folder, a file or an npm package that holds an `akb.yaml` and entries. A project lists the ones it wants:

```ts
await openAkb({ db: "akb.db", sets: ["./knowledge", "@acme/returns-kb"] });
```

Sets install once and update when their content changes. Entries your project edited stay as you left them. A set can add kinds but never loosen your rules. Make one with `npx akb export ./my-set --name my-set --version 1.0.0`.

### Is the history intact?

`npx akb verify` recomputes every hash and says what does not fit. In code, `kb.checkIntegrity()` does the same, and `kb.verifyChanges()` looks only at what changed since the last check that found nothing wrong. It rechecks everything whenever another connection has written, and always on Postgres. Damage on disk that SQLite has not read again shows only in a new process.

## Security

The library enforces identity, audience, spaces and policy. The database does not: anyone who can open the SQLite file or holds the Postgres password can read everything. Give agents the library, the tools or the MCP server, never the database. Whoever runs the `akb` command is trusted to say who they are.

## More

- [docs/UPGRADE.md](docs/UPGRADE.md): coming from 0.8, and going back
- [docs/SPEC.md](docs/SPEC.md): the design, the reasons for it and the known limits
- [AGENTS.md](AGENTS.md): how to work on this code
- [schema/core.yaml](schema/core.yaml): every core kind, audience, space and rule

MIT licensed.
