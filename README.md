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
npm install --save-exact @cleocode/akb-core@0.16.0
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
| [Standalone SQLite engine](#run-the-sqlite-engine-from-one-file) | Copy one JavaScript file to read and write a store without installing runtime dependencies |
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

### SQLite integrity checks in 0.15.1

On the same read-only SQLite file with 29,999 synthetic articles, median `verifyIntegrity()` time fell from 9,562.789 ms to 1,909.477 ms (a 5.01× speedup). Median peak resident memory through verification fell from 477.43 MiB to 399.19 MiB (16.4%).

The [paired Linux run](https://github.com/kryptobaseddev/akb-core/actions/runs/52407038269/job/162109496952) compared 0.15.0 (`59e6120`) with the 0.15.1 candidate (`3fc48a6`, before a type annotation) in four pairs of fresh Node 24.24.0 processes, alternating which went first. All eight checks passed. Timing excludes opening the store. Memory includes startup and opening it. This measures one flat workload. [Workload details and limits](docs/UPGRADE.md#measurements-for-0151) explain what still grows with history.

### SQLite engine in 0.16.0

[Linux CI at `f102028`](https://github.com/kryptobaseddev/akb-core/actions/runs/52528993153/job/162517465619) measured the combined search changes before the package version changed from 0.15.2 to 0.16.0. On Node 24.24.0, each operation ran in three fresh processes with 20,000 active SQLite entries and a warm filesystem cache.

| Entry point | Deployment size | Median import | Median first `get` | Median first search | Median first search with saved index |
| --- | ---: | ---: | ---: | ---: | ---: |
| `dist/engine-file.js` | 1.19 MiB | 71.287 ms | 108.302 ms | 533.095 ms | 132.22 ms |
| `dist/index.js` | 22.50 MiB | 131.878 ms | 172.307 ms | 604.389 ms | 193.93 ms |

Size compares one file with the whole installed `node_modules` tree. Times to first answer include Node startup, import and opening the store. Indexed search includes loading the saved index and excludes building it. These samples describe startup on one runner. They say nothing about sustained read or write throughput.

After warming the store, a second saved-index search took 0.974 ms through the standalone file and 0.982 ms through the package root. The [0.15.2 run](https://github.com/kryptobaseddev/akb-core/actions/runs/52492856019/job/162395104364) measured 10.494 and 9.419 ms respectively. These medians come from separate CI runs with three samples each. They include a warm in-memory view and do not estimate end-to-end agent speed.

After `npm run build`, run `node --no-warnings bench/cold.ts dist/engine-file.js 3` and `node --no-warnings bench/cold.ts dist/index.js 3`. The installed size comes from `npm pack && npm run try`.

In a separate synthetic run, `node --no-warnings bench/host-memory.ts 1000` reported 47 seconds left when it built a saved index for the workload with ties. AKB used the index, and the database returned 145 rows during the search. The [expiry test](test/search-index.test.ts) checks the time boundary directly.

### Read-only references in 0.16.0

A fresh verified lookup took longer than reading the source directly. Repeated exact lookups were faster once the host had verified the source digest.

The same CI job used 10 fresh Node 24.24.0 processes per mode and 15 synthetic sections. All IDs and text matched direct extraction. Reversing the input order produced the same 67,356-byte artifact from 66,914 bytes of source. Verified lookup includes reading and hashing the source and checking the artifact.

| Mode | Median ms | p95 ms | Median peak MiB |
| --- | ---: | ---: | ---: |
| Bare Node | 18.6041 | 22.9571 | 40.8398 |
| Read and scan text | 18.9827 | 21.8256 | 40.8906 |
| Verified lookup | 27 | 29.7873 | 46.3633 |

In a running process, a text scan took 3.6178 µs, an exact `get` with a verified digest took 0.0658 µs, offline search took 8.0041 µs and an in-memory build via the package root took 152.8759 µs. These are medians of batch averages. The comparison excludes a cached map, Git, network calls and database operations.

After `npm run build`, run `node --no-warnings bench/reference.ts 10` to repeat the synthetic workload. See the [upgrade notes](docs/UPGRADE.md#measurements-for-0150) for older workloads. The agent and database measurements below cover earlier releases.

### What it costs an agent

These historical token counts compare 0.8.0 with a 0.10.0 candidate.

We gave Haiku and Sonnet the same 18 shop jobs once per version. Code checked answers, sources and stored changes. The 0.8.0 package used its thirteen tools. The 0.10.0 candidate at `3f72caf`, before the later offline and indexed search changes, used prompt-first lookup and one compact tool for tasks needing it. Totals include input, cache reads and creation, and output. The seven direct lookups are part of the 18 jobs.

| Model & version | Direct lookups right | Lookup tokens | All jobs right | Total tokens | Tool calls |
| --- | ---: | ---: | ---: | ---: | ---: |
| Haiku, 0.8.0 | 7/7 | 249,350 | 15/18 | 838,062 | 122 |
| Haiku, 0.10.0 compact | 7/7 | 9,576 | 18/18 | 66,798 | 11 |
| Sonnet, 0.8.0 | 7/7 | 208,848 | 17/18 | 896,161 | 149 |
| Sonnet, 0.10.0 compact | 7/7 | 8,466 | 18/18 | 66,283 | 13 |

Across both models the baseline used **25.4×** as many tokens for lookups and **13.03×** as many for all jobs. For Haiku those ratios were 26.04× and 12.55×. For Sonnet they were 24.67× and 13.52×. These are ratios of sums, including failed jobs. A small, purpose-built benchmark with known request types cannot predict performance on another workload.

The three-entry cutoff edit took one tool call on Haiku and two on Sonnet. AKB accepts a single batched write. Models can still choose to read first.

`npm run bench:agents -- --preview` checks the evidence for seven direct lookups locally. It compares the length in characters of the default `ask` result with a budget of 200 estimated tokens. A match means the prompt contains the expected evidence or reports the gap. It says nothing about how a model will answer.

`npm run bench:agents` runs all 18 jobs with a signed-in `claude` command and spends that account's usage. To compare a released install with prompt-first lookups, run `npm run bench:agents -- --old path/to/node_modules/@cleocode/akb-core --prompt`. For those seven questions the host calls `ask` as the desk agent and sends the result with the question, with no tools. The other 11 jobs keep the four tools. The benchmark chooses the route from the job labels, so it does not measure the cost or accuracy of classifying requests.

Use `--compact` in place of `--prompt` to try one tool with help on demand. In addition to the seven lookups, the host checks a supplied citation list with `read` and a supplied timestamp with `changes`. For edits it sends matching entries and their fields. The model can ask for more, then send related edits in one write. The tool uses the same desk identity and the same four operations as before. Omit its `args` to request the schema for one operation.

`npm run bench:agents -- --compact --preview` checks the nine prompts that need no tool. The benchmark knows the request type and gets the citations or timestamp from the job inputs. A host that needs a separate model to extract them should count that cost too. Applications choose their own routing. Compact tools are available through the library, MCP and CLI.

Compare fresh runs on both sides. The checks now catch an untouched store, a duplicated unit, a lost fact reference, a title stored as a cutoff and a wrong source on the loyalty edit. The report counts input including cache reads and writes, plus output, separately for direct lookups, all read jobs and all jobs.

### Finding what was written in other words

The default search goes by words. The one who asks is usually a language model, so it can say the same thing several ways. Ranking quality (nDCG@10, higher is better), 150 questions each, from public data sets that people wrote:

| Data set | Words alone | Words + Qwen3-Embedding-0.6B (1.1 GB) | Words + 3 or 4 other wordings |
| --- | --- | --- | --- |
| Science claims (SciFact) | 0.71 | 0.76 | 0.81 |
| Nutrition questions (NFCorpus) | 0.33 | 0.37 | 0.40 |
| Finance forum (FiQA) | 0.25 | not run | 0.34 |

[The public comparison](https://github.com/kryptobaseddev/akb-core/actions/runs/52525023287/job/162503805143) checked 150 questions each from SciFact, NFCorpus and FiQA against 0.15.2, first as written and again with alternate wordings. All 900 ordered top-ten lists were identical. No relevant hit was lost or gained on these questions. The [short-prefix cases](test/wordings.test.ts) exercise the fallback separately. The embedding column is from an earlier benchmark. Claude Sonnet wrote the alternate wordings from questions alone. Run `npm run bench:recall` to repeat the lexical measurements.

### Fresh processes

Node 26 on an Apple M5 Pro with 20,000 active SQLite entries and a warm filesystem cache. Each cell shows p50 / p95 across 20 fresh processes. Times are in milliseconds. Extra time is the difference within each pair, measured before taking percentiles. The profiler ran separately.

| Reader and job | First answer | Empty Node | Extra time | Peak MiB | JS files | WASM load |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0.9.0, key | 198 / 213 | 97 / 106 | 101 / 109 | 89 / 90 | 276 / 276 | 9.03 / 9.88 |
| 0.9.0, citation | 195 / 206 | 96 / 99 | 99 / 112 | 89 / 89 | 276 / 276 | 8.89 / 9.63 |
| 0.9.0, search | 431 / 448 | 94 / 100 | 335 / 349 | 243 / 244 | 276 / 276 | 8.82 / 9.88 |
| 0.10.0 bundle, key | 145 / 153 | 90 / 98 | 54 / 59 | 74 / 74 | 1 / 1 | 0.42 / 0.53 |
| 0.10.0 bundle, citation | 144 / 153 | 91 / 95 | 56 / 61 | 74 / 75 | 1 / 1 | 0.46 / 0.49 |
| 0.10.0 bundle, search | 355 / 371 | 87 / 93 | 265 / 282 | 214 / 215 | 1 / 1 | 0.46 / 0.55 |
| 0.10.0 bundle, saved index | 157 / 161 | 91 / 96 | 64 / 71 | 94 / 94 | 1 / 1 | 0.50 / 0.59 |
| Bundle with 2,000 replacements, search | 448 / 470 | 96 / 99 | 349 / 377 | 222 / 223 | 1 / 1 | 0.48 / 0.61 |
| Bundle with 2,000 replacements, saved index | 162 / 168 | 94 / 98 | 67 / 79 | 98 / 99 | 1 / 1 | 0.52 / 0.61 |

Indexed search includes reading the saved file, validating it and retrieving the answer from the live database. The host built the index before starting readers. The last two rows search for words that occur only in a replaced title and check the current successor. The store has 20,000 active keys plus 2,000 superseded ones.

Run `npm run build`, then `node --no-warnings bench/cold.ts dist/read.js 20`. Append `2000` for the replacement workload. Use the installed package’s `dist/index.js` path to compare versions.

### Speed

Milliseconds with 20,000 entries on SQLite, Node 26, Apple M5 Pro. Each 0.10.0 figure is the median of three runs. Earlier columns come from the corresponding releases. Machine load varied between runs.

| Job | 0.8.1 | 0.9.0 | 0.10.0 |
| --- | --- | --- | --- |
| Read one entry | 0.004 | 0.006 | 0.006 |
| List by prefix | 0.084 | 0.159 | 0.158 |
| Search, common words | 0.588 | 0.526 | 0.606 |
| Search, a rare word | 0.010 | 0.013 | 0.015 |
| Search, misspelled | 0.167 | 0.186 | 0.168 |
| Build a prompt block | 0.258 | 0.322 | 0.376 |
| Check a citation and record it | 0.160 | 0.160 | 0.151 |
| Update an entry, one by one | 0.549 | 0.469 | 0.606 |
| Update an entry, 640 at once, each | 0.477 | 0.412 | 0.463 |
| Worklist, the first time | 496 | 38.7 | 38.636 |
| Worklist after a change | 5.69 | 0.56 | 0.765 |
| Write all 20,000, 1,000 at a time | 2,059 | 2,135 | 2,039 |
| Recheck all of history | 215 | 342 | 403 |
| Recheck after a change | 0.32 | 0.77 | 0.821 |
| Memory at the end, Node included | 378 MB | 441 MB | 438 MB |

For this workload the 0.10.0 worklist stayed close to 0.9.0, while one-by-one writes and history verification took longer. `npm run bench` times the installed checkout on your machine.

Every write is checked, logged and committed before it returns, and writes that wait for each other share a commit. On macOS a commit survives a crash of the program, but SQLite's default there may not survive a power cut.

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

### Protect the period you read

Ending an entry can shorten its period without changing its revision. Since 0.14.0, a host calling `kb.submit` can set `base: entry.rev, read: entry.valid` on an `update`. The optional `read` records both ends of the period you saw. Use `valid` for the dates you want. If the original period no longer matches, AKB returns `STALE_BASE`. Read the entry again before revising the change. The agent tool `akb_submit` does not accept `read`.

Omitting `read` keeps the previous behavior for immediate updates, which can reopen an ended entry. A change awaiting review can now go stale if it would restore time removed while it waited. Recheck dated edits spanning several versions if the start has already passed. `learn` or `write` can decline an edit that overlaps a temporary version outside the caller's access.

Reviewers need access to the versions they judge. A caller may still see a version while its author, sources and reason stay private. See [history and permissions](docs/SPEC.md#6-time-history-and-undo).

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

For one tool with help on demand, pass `{ tools: "compact" }` to those same hosts or use `--tools compact`. The model sends `{ op: "read", args: { keys: ["returns.window"] } }` to `akb`. Omit `args` to see that operation's schema.

A host that already knows the request is a lookup can send `(await kb.as(support).ask(question, { budget: 200 })).text` with the question and give the model no tools. For an edit, provide `await kb.as(support).editContext(question)` with the compact tool. Treat stored text as evidence. Send related changes together, naming their revisions. Check whether they were published or await review.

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

### Ship approved text from Git

Use a reference for a read-only handbook or release procedure. Each JSON file contains **all** its sections in plain text. Build a separate file for each project and audience. The host chooses the file after authorization. Keep drafts, credentials and private notes out of the input.

Pin the package with `npm install --save-exact @cleocode/akb-core@0.16.0`. In a trusted build, supply the reviewed commit's full object ID and an existing private output directory outside the checkout.

```js
import { writeReference } from "@cleocode/akb-core";
import { buildGitReference, checkGitIndex, gitSource } from "@cleocode/akb-core/git";
import { openReference } from "@cleocode/akb-core/reference";
import { readFileSync } from "node:fs";

const config = {
  root: process.cwd(), scope: "orchard/project/internal",
  files: [{ id: "publish", path: "guides/publish.md" }]
};
checkGitIndex(config.root);
const file = buildGitReference(config, process.env.APPROVED_COMMIT);
const path = await writeReference(process.env.PRIVATE_OUTPUT, file);
const reader = openReference(readFileSync(path), file.digest, () => gitSource(config));
console.log(reader.get("publish").citation);
```

Only regular `.md` and `.txt` blobs from that commit qualify. A dirty working copy cannot supply new text. The host should verify `reader.ids` against the complete expected set and compare every section with its approved input. Then publish the path and digest together in trusted release metadata. At runtime obtain the digest independently of the file. A branch switch, a reset to a different commit or a changed scope invalidates the next lookup. Git retains the decision history. Rebuild on release and after restoring the source.

Use `checkGitIndex` before committing and in CI. It checks tracked filenames, including already tracked files that ignore rules would skip. Keep live databases, WALs and other side files outside Git. The check cannot identify a database disguised as arbitrary text or remove files already pushed.

### Bind public Git documents to one project

Use `GitDocs` when the host knows each approved document's permanent ID, current revision and lowercase SHA-256 of its exact committed UTF-8 bytes, including line endings. This adapter accepts **public documents only**. Each key, document ID and path must be unique in the manifest. The publisher must compare against the prior manifest, preserve `documentId` (CLEO’s `docUid`) across renames and increase the positive integer revision whenever the approved bytes change.

```ts
import { buildGitDocs, openGitDocs, type GitDocs } from "@cleocode/akb-core/git";
import { readFileSync } from "node:fs";

// Release job. Take the commit and document hash from an approved release record.
const config: GitDocs = {
  root: process.cwd(), projectId: "orchard", space: "project:orchard", audience: "public",
  files: [{ key: "publish", documentId: "release-guide", path: "guides/publish.md",
    title: "Publishing", rev: 3, sha256: process.env.APPROVED_DOCUMENT_SHA256! }]
};
const artifact = buildGitDocs(config, process.env.APPROVED_COMMIT!);

// Server. The host authorizes the session and selects a protected release record.
const currentPin = () => readFileSync(process.env.TRUSTED_PIN_FILE!, "utf8").trim() || null;
const pin = currentPin();
if (!pin) throw new Error("No approved release");
const docs = openGitDocs(config, {
  id: "public-reader", kind: "agent", projectId: "orchard",
  audience: "public", spaces: ["project:orchard"]
}, artifact.content, pin, currentPin);
const guide = docs.get("publish");
const hits = docs.search("release checks", 3);
const check = docs.read("project:orchard/publish@2");
```

The server independently pins `artifact.digest` for the approved commit, project ID, space and complete manifest, including the file allowlist. Each document's `sha256` covers only its own bytes. The actor must match the project ID and its single project space, with no roles or `main` fallback. A mismatch raises `DENIED`. Protect the file itself and never accept a manifest or identity from a tool argument.

Open verifies every selected Git blob once. Each valid read then checks HEAD and the optional `currentPin` callback. Return `null` on revoked access, missing approvals or unresolved upstream conflicts. Rotate the trusted pin on replacement, invalidate readers when permissions change and scope caches by project ID, space, authorized subject and pin. Discard cached readers on replacement or verification error.

`get` returns the current text. Search returns snippets and scores. Each result carries the project, space, revision, citation and provenance with the document ID, path, commit and content digest. Keep the project ID with each citation. For revision 3, the example check reports `changed` and returns **current** text. This says only that 2 is lower than 3. Consult the authoritative history to prove revision 2 existed. An exact match reports `current`. Missing keys, malformed citations, future revisions and citations outside the bound space return `null`.

A mismatch between the artifact bytes and pinned digest raises `BAD_DIGEST`. A changed HEAD or a mismatched or unavailable current pin raises `STALE_BASE`. Report the failure and stop until the authorized source can be verified. The standalone in-memory benchmark excludes these Git checks.

### Read a reference without Git or SQLite

A host can compile approved sections directly. Here one UTF-8 source supplies one public section. When combining sources, bind the project, audience, ID mapping and every approved input into the source digest.

```js
import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { buildReference } from "@cleocode/akb-core/build-reference";
import { openReference } from "@cleocode/akb-core/reference";
import { referenceMcpServer } from "@cleocode/akb-core/mcp";

const readSource = () => readFileSync("publish.md");
const bytes = readSource();
const decode = bytes => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
const file = buildReference([{ id: "publish", text: decode(bytes) }], hash("sha256", bytes));
const reader = openReference(file.content, file.digest, () => hash("sha256", readSource()));
const procedure = reader.get("publish");
const matches = reader.search("release checks", 3);
const server = referenceMcpServer(reader);
```

The standalone builder exports `buildReference` and `writeReference` and loads only Node built-ins. The package root still exports both functions with identical output. The reader at `@cleocode/akb-core/reference` exports only `openReference`.

Installing the package still installs its dependencies. To isolate a build, copy `dist/build-reference.js` from the pinned tarball, retain the license notices, verify its SHA-256 against a trusted pin and load it as an ES module. The optional MCP server uses a separate package entry. Catch builder errors by `code` because the bundle has its own `AkbError` class.

The standalone reader checks the pinned artifact hash on open, then calls the source function on open and every access to `ids`, `get` or `search`. The source digest alone cannot prove that an extractor supplied the right text. During the build, compare each returned section byte-for-byte with the canonical input and reject missing or extra IDs.

Return `null` while the source is unavailable, damaged or in conflict, or when a sync operation is pending or refused. A cached digest is safe only while the host can guarantee the source is unchanged. The MCP server exposes only `akb_get` and `akb_search`.

For a required instruction, use its exact ID. In the single-section example below, the host's `approvedBytes()` returns current, verified source bytes or `null` when unavailable, unapproved or conflicted. The fallback reports even a missing file (`ENOENT`) and stops if it cannot obtain approved text.

```js
function publishProcedure(path, pinnedDigest, approvedBytes) {
  const current = () => {
    const bytes = approvedBytes();
    if (!bytes) throw new Error("No approved procedure available");
    return bytes;
  };
  try {
    const ref = openReference(readFileSync(path), pinnedDigest, () => hash("sha256", current()));
    return ref.get("publish").text;
  } catch (error) {
    console.warn("Reference failed, checking the approved source", error.code ?? "INVALID");
    const text = decode(current());
    if (!text.trim()) throw new Error("Empty procedure");
    return text;
  }
}
```

A search miss never lifts a stop or approval requirement. See [upgrade and recovery](docs/UPGRADE.md) for CLEO and Nexus Cloud precautions.

### Run the SQLite engine from one file

Use `@cleocode/akb-core/engine-file` when your host needs to write SQLite and its dependencies conflict with AKB's. It exports `Akb`, `sqlite`, `defineSchema`, `importRecords` and `AkbError`, bundles Zod and Ajv and imports only Node built-ins. The synthetic migration fixture is outside the shipped API.

For an isolated deployment, copy `dist/engine-file.js` from the `@cleocode/akb-core@0.16.0` tarball to `engine-file.mjs`. Keep the license notices intact and verify its SHA-256 against a trusted pin before loading it. Installing the package still installs its dependencies.

```js
import { Akb, sqlite } from "./engine-file.mjs";

// The host selects an existing store and authorizes the actor.
export async function lookup(path, actor) {
  const kb = await Akb.open(sqlite(path, { readOnly: true }));
  try {
    return await kb.get(actor, "returns.window");
  } finally {
    await kb.close();
  }
}
```

Keep an open store with the copy that opened it. Check errors by `code`. Use plain JSON Schema for custom kinds because the bundle omits `defineKind`. Strict TypeScript needs the [package declarations](docs/SPEC.md#the-engine-as-one-file). The install check compiled with host Zod 4.3.6 and a separate Zod 4.6.7 for AKB.

To [roll back to 0.15.0](docs/UPGRADE.md#from-0150-to-0151), close the store before switching versions and rebuild private search indexes afterward. For [0.14.0](docs/UPGRADE.md#from-014-to-015), also remove the optional search callback. For [0.13.0](docs/UPGRADE.md#from-013-to-014), also resolve pending changes, stop sending `read` and review access to history. That release can reveal more metadata and lacks the newer review checks.

### Short-lived SQLite readers

`@cleocode/akb-core/read` is one JavaScript file. It opens an existing SQLite database read-only, sees the live WAL and closes the connection after each call. Use `get` for one key and `read` to check a citation. Neither builds the search index. Servers doing repeated reads can keep one `Akb` open.

```ts
import { get, read, search } from "@cleocode/akb-core/read";
const entry = await get(path, support, "returns.window");
const status = await read(path, support, "returns.window@1");
const hits = await search(path, support, "return policy", index);
```

The last argument is optional. A trusted writer can run `const index = await kb.searchIndex(support)` during a quiet period. For a non-null index, `await writeSearchIndex(directory, index)` from the main package flushes a private temporary file and atomically publishes it under a content-specific name. Use a private directory. Keep the returned path and `index.digest` in trusted storage and switch to that pair only after success. An interrupted build leaves the previous file intact. Load the file as UTF-8 and pass `{ content, digest }` to search. If it is missing, omit the index. Never take either value from an agent. Indexes contain terms and keys. Remove superseded files after readers finish.

An open store retains one decoded search index and its serialized content. Repeated searches using the same authenticated strings avoid decoding the index and loading the WebAssembly search state again. The reader, roles, spaces, schema, release, event hash, content, trusted digest and validity window still have to match. AKB reranks every query and reads the visible rows from the database. A different caller can replace the slot. The store releases the slot on a failed validation or close. One-shot readers pay the initial load on every call. Keep the trusted digest separate from the file.

Store search tries word beginnings only when the question, alternate wordings, situation and meaning search produced no matches. It compares alphabetic stems of at least three letters with indexed stems. Up to eight completions per stem count at quarter weight. More readable postings win, then spelling breaks ties. A spelling correction takes precedence. Scheduled or recently ended terms can suppress the fallback even when no current result survives. A match is a suggestion. Verify the cited source before acting. `ask` retains its missing-word warning for an unmatched word even when a completion suggests an entry. Direct `search` hits carry no flag for completions. Passage selection and standalone reference search keep their existing rules.

When a reader loses access to a field, record or source, invalidate that reader’s derived search store immediately. Pruning can leave words in ranking statistics for 60 seconds to support reads already in progress. Successor links can retain them longer. A fresh index built from the same store can still reflect those words. Withhold search and context until a separate empty store has been populated from currently authorized fields and verified against the current permissions and source versions. Switch a trusted pointer to the new generation and recheck it before releasing buffered results. Never overwrite a live database. Resolve citations through the authoritative store.

For project and shared knowledge, assign the caller only its own spaces, such as `["project:shop", "main"]`. Use `kb.search(support, query, { spaceFirst: true, index })` or `search(path, support, query, index, { spaceFirst: true })` to put project hits first, before applying the limit. Each result includes its space. Context accepts `spaceFirst` too.

The shortcut covers current keyword search in non-erasable spaces. Corrections return current text and old phrases can find a successor. Read earlier versions with `kb.history(actor, key, { space })`. The builder can return `null`, for example with overlapping keys or an embedder.

When an ordinary edit ends the previous version's period, an index saved during the next minute can expire 60 seconds after that period ended, even without another write. Saving it halfway through that minute leaves at most 30 seconds. A scheduled start or end can invalidate it sooner. Rebuild in a quiet window once that minute has elapsed.

Keep the index and its timing private. AKB falls back to ordinary search if the index expires, its content is damaged or the reader, schema, event hash or library version changes. Results always come from live, permission-checked rows.

To measure that fallback, a trusted host can call `await kb.search(support, query, { index }, onIndex)`. After a successful search the callback receives just one word. `used` includes an empty result, `bypassed` means no index was supplied or the search was ineligible, and `rejected` means validation failed and ordinary search ran. A denied or failed search sends nothing. AKB waits for the callback and ignores failures, so keep it quick. Keep this signal private. Agent tools and standalone readers never receive it.

If the index file is missing, record that in your loader and pass `index: null` for `bypassed`. A placeholder like `{ digest: "", content: "" }` counts as a supplied index and gives `rejected` for an eligible search.

### Bound a prompt and refresh a reader

`kb.context(support, { query, maxBytes })` fits whole entries into the UTF-8 byte limit, including separators. Budget separately for the returned metadata. If the visible pins cannot all fit, catch `PINNED_OVERFLOW` and raise the budget or stop. The first 32 omitted citations are in `left_out`. Pass `next_omission` as `omissionOffset` to get the next page. Keep the reader, time, query and store fixed. `omitted_count` counts examined omissions and `more` flags unexamined matches.

Keep a successful publication's `seq` and `citations`. Use `kb.trace(actor, key, { known: receipt.seq })` for the source at that point, even after another writer publishes. Retrying the same submission with an idempotency key returns its original visible citations.

For a reader with a saved head, call `kb.changes(actor, { since })`. Apply the complete change set before saving the new head. If `more` is true, retry from the same head with a larger limit or refresh in full. Refresh at time boundaries and rebuild if access changes.

### Reconcile offline publications

Save a shared `kb.checkpoint()` before the copies diverge. Give a trusted host with full access an immutable incoming snapshot. Keep both histories until conflicts are resolved.

```ts
import { reconcile } from "@cleocode/akb-core";
const { plan } = await reconcile(target, incoming, host, checkpoint);
// Inspect plan.ready, plan.already and both sides of plan.conflicts before applying.
const { results } = await reconcile(target, incoming, host, checkpoint, { apply: plan.digest });
```

The dry run files nothing. The second call submits safe publications under local policy and can leave them pending. Keep the plan for incoming author, time and source information. Without a shared checkpoint every difference requires manual review and apply is refused. Pending proposals, reports and approvals stay on their device. Resolve schema changes, erasures or undos separately.

### Import source records once

`importRecords(kb, host, batch, records)` previews an ordered batch in one space. Supply a stable batch name and a record with `id`, `date`, `sources`, `entry` and optional `replaces` for each item. List predecessors first. Pass `{ apply: preview.digest }` as the last argument after checking the preview. Save the receipt. Exact retries return the earlier decisions, including reversals. To roll back, withdraw pending proposals and call `kb.undoRun(host, receipt.run, reason)` for publications. Check the returned `skipped` list.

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

To retire entries removed by a new package, use `importBundle(kb, actor, bundle, { prune: true })`. If you pruned a package that dropped a whole space before 0.15.2, [check for entries left in force or scheduled](docs/UPGRADE.md#check-earlier-pruning-imports).

### Is the history intact?

`npx akb verify` recomputes every hash and says what does not fit. In code, `kb.checkIntegrity()` does the same, and `kb.verifyChanges()` looks only at what changed since the last check that found nothing wrong. It rechecks everything whenever another connection has written, and always on Postgres. Damage on disk that SQLite has not read again shows only in a new process.

During verification AKB reads up to 64 events or revisions at a time in the same transaction. It skips a scan of the log for older erasures when the change set is intact. Large rows, change sets with their submitted operations and the metadata needed to check the full history can still require substantial memory.

## Security

The library enforces identity, audience, spaces and policy. The database does not: anyone who can open the SQLite file or holds the Postgres password can read everything. Give agents the library, the tools or the MCP server, never the database. Whoever runs the `akb` command is trusted to say who they are.

## More

- [Upgrading and rolling back](docs/UPGRADE.md)
- [docs/SPEC.md](docs/SPEC.md): the design, the reasons for it and the known limits
- [AGENTS.md](AGENTS.md): how to work on this code
- [schema/core.yaml](schema/core.yaml): every core kind, audience, space and rule

MIT licensed.
