# AKB Core: Agent Knowledge Base Spec

Version 0.2 · December 2026

## 1. What AKB is

AKB Core is a TypeScript library that gives any app a typed, versioned knowledge base its agents can read, correct and replace. It stores everything in one SQLite file by default, and in any Postgres, including Neon, when several servers need to write.

The model does the judgement; the library does the enforcement. An agent decides that a fact is out of date. The library decides whether that agent may change it, whether the evidence is good enough, and whether the change would break anything else.

### Ideas taken from other agent memory systems

| System | What it does well | What AKB does with it |
| --- | --- | --- |
| [Open Knowledge Format](https://cloud.google.com/blog/products/data-analytics/introducing-okf-v0-3) (Google, v0.3) | Knowledge as Markdown files with front matter; only `type` is required | Reads and writes that file style, and adds the strict typing it leaves out |
| [Graphiti](https://github.com/getzep/graphiti) (Zep) | Old facts are ended, not deleted | Same, without needing a graph database or a model call to write |
| [MemoryPatch](https://github.com/applelamps/memorypatch) | Version guards and safe retries on every agent write | `base` revision and `idempotency_key` on every change |
| [MemFabric](https://pypi.org/project/memfabric/) | Scoped memory and a prompt block with a token budget, in SQLite | Spaces and `akb_context`, with access actually enforced |
| [Letta](https://docs.letta.com/letta-agent/concepts/memfs) | Memory people can open and edit as files | Export to a folder, edit, import back |
| [Hindsight](https://arxiv.org/abs/2512.12818) | Separates facts from beliefs | Every entry shows whether a person or an agent stands behind it |
| [AIMEM draft](https://ftp.kaist.ac.kr/ietf/draft-vu-aimem-bundle-00.xml) | Checksummed bundles and real erasure | Sealed bundles, and `forget` for personal memory |

As far as we found, none of these combines typed schemas, enforced approval, dated versions and import/export in one embeddable package. That gap is what AKB fills.

## 2. How it fits together

```text
your app (library, akbTools)     MCP server (stdio, HTTP)     command line
                    \                    |                    /
                     engine: schema, policy, naming, time, undo
                      |                                    |
   copy in memory + Rust kernel (reads)        database (writes, history)
                                               SQLite or Postgres
```

- **Writes** run in one database transaction, under every rule, and end in a tamper-evident log.
- **Reads** come from a copy of the current state in memory. The log says which entries each change touched, so the copy refreshes only those. On SQLite a read notices another process's commit without a query. On Postgres it asks for the last change number, or skips that for `maxStaleMs` if you allow it.
- **The kernel** is Rust with no dependencies, compiled to WebAssembly and carried inside the package as text. It holds the search index, compares names and finds lookalikes. No binary per platform, no install script.

The rules sit in the engine, so an agent gets the same answer and the same limits through any of the three ways in.

## 3. The core schema

Every entry has the same outer envelope, and its `kind` decides which fields go inside. That lets the engine version, date, secure and search any kind without knowing what it means.

| Envelope field | Meaning |
| --- | --- |
| `key` | Stable name, such as `returns.window`. Cited as `returns.window@3` |
| `space` | Where it lives: `main`, or `type:id` such as `user:42` |
| `kind`, `title`, `tags` | What it is and how it is found |
| `audience` | Who may read it |
| `valid` | When it applies. Empty means always |
| `override` | A temporary version that wins while it lasts |
| `pinned` | Always included in agent context |
| `data` | The kind’s own fields, checked against its schema |

### Kinds that ship

| Kind | For | Main fields |
| --- | --- | --- |
| `fact` | One value, stored once | `value`, `unit`, `display`, `subject`, `attribute` |
| `qa` | An approved answer | `question`, `phrasings`, `answer`, `short_answer`, `use`, `notes` |
| `policy` | A rule the business commits to | `statement`, `applies_by`, `exceptions` |
| `procedure` | Steps in order | `goal`, `steps`, `escalate_when` |
| `decision` | What was decided and why | `decision`, `rationale`, `alternatives` |
| `term` | What a word means here | `term`, `definition`, `aliases` |
| `article` | Longer reference text | `summary`, `body` |
| `preference`, `observation`, `episode`, `lesson` | Memory about a user, session or agent | Short text, in private spaces |

`lesson`, `procedure`, `decision` and `policy` also take `triggers`; see [When an entry applies](#when-an-entry-applies). Those four, `fact` and `article` also take `phrasings`; see [Finding what was written in other words](#finding-what-was-written-in-other-words).

Knowledge and memory use the same engine. Memory lives in private spaces, needs less proof, and observations and episodes expire. When a memory deserves to become shared knowledge, an agent proposes it to `main`, where the stricter rules apply.

### Facts are embedded, not copied

Text refers to a fact by key, and the value is filled in when it is read:

```yaml
answer: "You have {{returns.window}} from delivery."   # reads: You have 30 days from delivery.
```

- Change the fact and every answer that uses it changes at once.
- A fact in use cannot be retired, even from a future date, until something replaces it.
- A public answer cannot embed an internal fact. The change is refused.
- Citations include the embedded facts, so a reply built on an old value is caught before it is sent.

### Finding what was written in other words

Search ranks by words, which is exact, fast and explainable, and misses an entry that says the same thing differently. Two things close that gap without a model in the package:

| Side | Field | Who writes it |
| --- | --- | --- |
| The question | `also` on `search`, `context` and `recall`: up to eight other wordings | The agent that asks. The tools tell it to |
| The entry | `phrasings`: how someone who has not seen the entry would ask | Whoever publishes the entry |

- The question leads. Each other wording counts for 0.4 of it, and an entry that several of them find rises. That weight was chosen on public data sets that people wrote, not on our own.
- Phrasings are searched like a headline. Prompt text leaves them out, so they cost no tokens. `learn` adds new ones to those already there.
- An embedding model remains optional. We measured six, from 1 MB to 1.1 GB. The two we tried beside other wordings on public data (MiniLM and BGE small) added 0.01 or less in ranking quality, so none ships.
- With an embedder, the other wordings are compared by meaning too. If the embedder fails, search goes on by words and warns once.

- An entry that replaced another is also found by the words of the one it replaced, at 0.8 of their weight. Whoever still asks in the old words gets the new answer, never the old one. This works only for callers who could read the old entry.

### When an entry applies

A good lesson is no use if nobody thinks to search for it. An entry can say when it applies, and a caller can say what it is doing.

```yaml
triggers:
  - commands: [gh pr merge]                      # any one trigger is enough
  - files: [".github/workflows/**"]              # inside one, every part must match
    labels: [release]
```

| Part | Matches |
| --- | --- |
| `files` | Paths inside the project. `*` stays within a folder, `**` crosses folders, and a name without a slash matches anywhere. Braces are refused: list two patterns |
| `commands` | Words that appear together in a command. `npm publish` is not found in `pnpm publish` |
| `errors` | An exact code |
| `labels` | An exact label. Counts for a quarter of the others. Use it for a stage or role too, as in `stage:release` |

`search`, `context` and `recall` take a `situation` with `task`, `files`, `commands`, `errors` and `labels`, with or without a question.

- The question leads. The words of a situation add at most 0.35 of the best answer's score and a trigger that fits at most 0.5, so a stale or unrelated situation hardly ever beats an exact answer. Without a question, the situation alone decides.
- A trigger that fires for one entry counts for more than one that fires for many.
- `matched` on a result says which patterns fitted. Prompt text leaves the patterns out.
- Audience, space and dates apply as in any search. A trigger the caller may not read never fires for them, and does not change how others count.
- A project adds this to its own kind with `applies: { x-akb-trigger: true }`.

### Names never carry a version

The engine counts revisions and `valid` holds dates, so a name says only what a thing is. Keys, titles, tags, subjects, terms, space ids, kinds, fields and package names are all checked, whoever writes them.

| Refused | Fine |
| --- | --- |
| `returns.window.v2`, `returns-2026`, `api.1.2`, `window-final`, "Return window (new)" | `net.ipv4`, `login.oauth2`, "Level 3 support" |

Notes that expire describe a moment, so their titles may hold a date. A project can list proper names that only look like versions: `names: { allow: ["V8"] }`.

### One topic, one home

| Check | Example | Result |
| --- | --- | --- |
| Same key, spelled another way | `returns.window` and `return-windows` | Refused for everyone |
| Same identity fields | Two facts about the subject "returns" and attribute "window" | Refused for everyone |
| Reads alike | "UPS pickup cutoff" and "UPS pickup cutoff time" | An agent must update the first, or name it in `distinct_from`. People are told |

`competing` sets what happens in the last case: `declare` (default), `review` (a person must agree too) or `refuse`. The worklist keeps listing close pairs. An agent is never shown a lookalike it may not read. The comparison is on words, so two entries that say the same thing in different words are not caught.

### Spaces and audiences

A caller lists its spaces from most to least specific, such as `market:eu` then `main`. The first match answers, so a market can override one entry and inherit the rest. Doing so needs whatever approval a change to the entry it hides would need. A field can be more private than its entry: `notes` on a public answer is stripped for public readers.

## 4. Schema as code

A project writes one small schema that extends the core, in YAML or TypeScript. Both compile to JSON Schema 2020-12, and one validator checks every write, whoever made it.

```yaml
# akb.schema.yaml
akb: "1.0"
name: lab
version: 1.0.0
extends: akb-core
audiences:
  affiliate: { includes: [public] }
kinds:
  assay:
    description: One assay result
    identity: [compound, lot]        # two entries for the same lot are refused
    review_days: 90
    required: [compound, lot, purity]
    fields:
      compound: { type: string }
      lot: { type: string }
      purity: { type: number, minimum: 0, maximum: 100 }
policy:
  - when: { kind: [assay], actor: [agent] }
    then: { review: 1, by: [owner], evidence: [document] }
```

```ts
import { z } from "zod";
import { Akb, defineKind, defineSchema, sqlite, type CoreKinds } from "@cleocode/akb-core";

const Assay = z.strictObject({ compound: z.string(), lot: z.string(), purity: z.number().min(0).max(100) });
const schema = defineSchema({
  name: "lab", version: "1.0.0", extends: "akb-core",
  kinds: { assay: defineKind(Assay, { identity: ["compound", "lot"], review_days: 90 }) },
});

const kb = await Akb.open<CoreKinds & { assay: z.infer<typeof Assay> }>(sqlite("akb.db"), { schema });
const a = await kb.get(actor, "assay.b157", { kind: "assay" });   // a.data.purity is a number
```

Projects that prefer YAML run `akb types` to generate the same TypeScript types.

### How a schema grows safely

- An extension can add kinds, fields, spaces and audiences. It cannot change a core field’s type or who may read it. A core audience may include new audiences, but never another core audience the core does not already give it, directly or through a new one: to let some readers see more, define a new audience for them. A store whose schema was adopted before this rule and breaks it still opens, is read as the core allows, and warns what to correct.
- The active schema is stored in the database. If the code expects a different one, startup stops instead of guessing.
- A new schema is checked against everything in force. If any entry would stop being valid, repeat another, or expose a fact it embeds, it is refused with the list.
- To add a required field: add it as optional, fill it in, then make it required.

## 5. How agents update and supersede knowledge

Every change is a change set: one or more operations with a reason and evidence, which succeed or fail together. Agents, people and imports all use this one path.

| Operation | Use it when |
| --- | --- |
| `create` | Nothing covers this yet |
| `update` | Same subject, new content. Applies from now, or from a given date |
| `update` with `correct` | The old text was wrong all along |
| `supersede` | A new entry takes over one or more old ones. Old keys lead to the new entry |
| `retire` | It no longer applies and nothing replaces it |
| `verify` | Still true. Resets the review clock |

### What happens to a change set

1. **Read guard.** Each change names the revision it was based on. That must be the newest one, or the only one the change replaces. Otherwise it is refused and the agent reads again.
2. **Policy.** The first matching rule says publish now, wait for reviewers, or refuse. The strictest answer across the set wins, and a stricter `approval` also applies to changes already waiting. Every version a change replaces or hides must meet the rule for that version, scheduled and temporary ones included. A fact that a policy or decision embeds is judged as part of it.
3. **Rehearsal.** A change that needs review is fully tried and rolled back first, so a broken one fails for its author and not the reviewer.
4. **Consistency.** Before anything commits: fields are valid, no name carries a version, no duplicate exists, every embedded fact has a value for the whole period, and nothing leaks to a wider audience.
5. **Publish.** The versions, search index and log entry commit in one transaction. Changes that wait for each other share a commit, each in a savepoint of its own: one that fails takes nothing else down, and none is reported done before the commit that holds it.

### Trying changes against test questions

The rehearsal in step 3 proves that a change is valid, not that it is good. `evaluate(kb, actor, cases, { changes })`, or `akb eval`, asks a project's own questions and compares the answers before and after.

- A case has a question (`ask`, `also`, `situation`, `at`) and what must hold: `expect` (these entries are in the first `top` results, 5 unless set), `says` (these phrases are in the prompt block) and `never` (these entries are not among the results). An expected entry that was replaced counts as its successor.
- The changes are those waiting for review that the caller may see, then any passed in: change sets, or knowledge sets. They are applied one at a time, in order, and the report names the one after which each case broke or was fixed. A change that cannot be published is listed with the reason.
- It works on `kb.rehearse()`, a full copy in memory. That copy alone can publish without reviewers. The store is only read.
- Cases run with the caller's rights. `audience` may lower them, never raise them.
- With an embedder, the text of entries that have no vector yet is sent to it, as `embedPending` would.

### How many people must agree

`approval` in the schema is a floor. It adds reviewers to what the policy asks for and never removes any.

| Setting | Policies, decisions and the schema itself | Everything else |
| --- | --- | --- |
| `solo` (default) | One owner may act alone | As the policy says |
| `team` | Two owners besides the author | As the policy says |

```yaml
approval:
  policy:    { approvers: 1, by: [owner] }           # governed kinds, and this file itself
  knowledge: { approvers: 1, by: [owner, editor] }   # every other shared entry
  memory:    { approvers: 0 }                        # user, session and agent spaces
```

A schema change is a change set like any other, judged by the setting already in force. So nobody can switch `team` off alone, by editing the file, importing a package or starting the app with a looser one.

### Policy that ships

| Who and what | Result |
| --- | --- |
| Owner | Publishes |
| Agent, internal facts, answers, terms, articles, procedures | Publishes, with a document, human or system source |
| Agent, anything public | One reviewer |
| Agent or editor, policies and decisions | One owner |
| Agent, its own or a user’s memory | Publishes |
| Editor, everything else | Publishes |

A customer conversation alone is never enough evidence to change shared knowledge on the agent’s own authority. This limits [memory poisoning](https://arxiv.org/abs/2606.04329), where text planted in one conversation steers later ones.

### Limits no policy file can loosen

- Only people approve, and never their own change. An agent cannot hold an approval right.
- An agent widening an audience always needs a person.
- Agents cannot undo or erase. They may propose a schema; only owners can put it in force.
- The caller’s identity comes from the host app, never from a tool argument.

## 6. Time, history and undo

Any read can answer two separate questions: what applies on this date, and what did we say at that moment.

```ts
await kb.get(actor, "returns.window", { at: "2026-12-10" });               // the rule for a Dec 10 order
await kb.get(actor, "returns.window", { at: "2026-12-10", known: 412 });   // as the KB stood after change 412
```

- **Scheduled changes need no timer.** A holiday policy is published early and takes effect by its dates.
- **An edit without dates changes what applies now.** It leaves scheduled versions alone. `correct` changes every period the wrong text covered.
- **Undo is exact.** `undo` puts back what one change set replaced. If changing that entry needs approval, so does going back: submit the earlier text as a change. `undoRun` reverses a whole night’s agent work, newest first, and reports anything it skipped because later work depends on it.
- **History cannot be edited.** Database triggers refuse updates and deletes on versions and the log.
- **Tampering shows.** Each log row includes the hash of the row before it, and `akb verify` recomputes them all, along with each entry's name, dates and successor. A running program can call `verifyChanges` instead: it starts from the last check that found nothing wrong and looks only at entries changed since. That is sound only while nobody else writes, so if another connection has, or on Postgres, where the database cannot tell, it checks everything. Damage on disk that the database has not read again shows only in a new process. A restored copy that fails is refused. Someone who controls the file could rebuild the whole chain, so keep a checkpoint somewhere else if that matters.
- **An old copy shows too.** `await kb.checkpoint()` gives the last event as `{ seq, hash, at }`. Keep it outside the database, and `await kb.compare(mark)` says later whether a file is `held` (the same store, at that point or further), `older` (a backup from before) or `forked` (it went another way). It costs one lookup and writes nothing, and trusts the hashes stored in the file; `akb verify` recomputes them. Opening a file can still change it, so to judge a strange one untouched, copy it to an empty folder together with its `-wal` file and open the copy. Do not use `shipped` for this: it skips the `-wal`, where the newest changes are after a crash.

### Erasing personal memory

`forget` is the one exception to permanent history, and it works only in `user` and `session` spaces. It removes the text from versions, proposals, evidence, signals and the search index, and keeps a salted hash as proof that something existed. On SQLite, a test confirms that the text is gone from the files on disk. If another connection still holds old pages open, `forget` says so and asks to be called again. Backups and earlier exports are outside its reach.

## 7. Packages: importing and exporting knowledge

Knowledge moves between projects as a package: a manifest plus entries, either as one JSON file or as a folder of Markdown and YAML that people can edit in Git.

```
returns-pack/
  akb.yaml                  # name, version, optional schema
  entries/
    returns/window.yaml     # key: returns.window
    returns/how-long.md     # front matter plus the answer as the body
```

```yaml
---
type: qa
title: How long to return
audience: public
data:
  question: How long do I have to return an item?
---

You have {{returns.window}} from delivery.
```

An import is an ordinary change set, so it passes the same policy and checks. `--dry-run` shows the plan first.

| Entry since the last import | What an import does |
| --- | --- |
| Changed only in the package | Updates it |
| Changed only here | Keeps the local version |
| Changed in both | Stops and lists it, until you pick `ours` or `theirs` |
| Gone from the package | Reports it, or retires it with `--prune` |

- **Sealed.** JSON exports carry a digest, and an altered file is refused. The same content always gives the same digest.
- **Kept installed.** `openAkb({ sets: [...] })` installs folders, files or npm packages at startup and updates them when they change. Kinds a set brings join the schema. Policy, approval and naming come only from the project.
- **Locked packages** give data one home. A script can export the product catalog as facts, and only the next import, run by a person or the app, can change them.
- **Prefixes** let two packages share a database. References inside the package are renamed to match.
- **Exports respect the reader.** A public export holds no internal entries or fields, so importing it into a second SQLite file gives the website a copy that never contained private content.
- **Imported entries are not marked human-checked** just because a person ran the import.
- **Open Knowledge Format** folders import directly. Types the schema does not know become articles tagged with the original type. Links between files stay as plain links.

## 8. Storage: SQLite first

Start with SQLite, and move to Postgres only when more than one server must write. `akb dump` and `akb restore` carry everything across, history and hashes included. A store made by an older release is refused by name; dump it with that release and restore it with this one.

|  | SQLite | Postgres, including Neon |
| --- | --- | --- |
| Best for | One server, desktop apps, local agents, a read-only website copy | Several servers, or serverless hosting |
| Setup | None with `sqlite(path)`, or `betterSqlite3(db)` for a connection you have | `npm install pg` and a connection string. No extensions |
| Writers | One at a time, in line | One at a time, by a lock |
| Search | The same kernel, in memory | The same |
| Meaning search | Optional: `apiEmbedder` for a service, or your own function | Same |
| Who is trusted | Anyone who can open the file | Anyone with the database password |

That follows [SQLite’s own advice](https://www.sqlite.org/whentouse.html): use a client/server database when many computers share the data over a network.

Serverless hosts such as Vercel do not keep local files between requests. Use Neon there, or ship a read-only SQLite copy with the build and open it with `sqlite(path, { shipped: true })`, which works from a read-only folder.

Both databases use the same tables, stored as plain text, integers and JSON. A driver needs only `read`, `write` and `close`, so others can be added.

**Agents must never open the database directly.** They go through the library or the MCP server, because that is where identity and audience are enforced. Neither database applies those limits by itself in this version.

## 9. Agent tools and self-maintenance

The same engine is reachable three ways: as a library, a command line and an MCP server. The app creates one MCP server per caller, with that caller’s identity fixed inside it.

| Tool | What it does |
| --- | --- |
| `akb_context` | Must-know entries plus the best matches for a question and for what the agent is doing, sized to a token budget |
| `akb_search` | Finds entries by word, other wordings, misspelling, meaning or situation |
| `akb_get` | Reads one entry, for any date |
| `akb_list` | Browses keys by prefix, kind or tag |
| `akb_history` | Shows every version, with who and why |
| `akb_describe` | Lists the kinds and fields an agent may write |
| `akb_learn` | Records one fact or answer: creates, updates or confirms it, and returns what it said before |
| `akb_remember` | Keeps a note, episode, lesson or preference in private memory |
| `akb_recall` | Searches private memory only |
| `akb_submit` | Several changes at once: create, update, supersede, retire or verify |
| `akb_signal` | Reports a gap or problem |
| `akb_check` | Confirms citations are current, and records what a reply relied on |
| `akb_worklist` | Lists what needs attention |

Errors come back with a stable code and the way to fix them, such as `STALE_BASE` with the current revision. An agent can correct itself without a person.

### The maintenance loop

1. Agents call `akb_signal` when an answer is missing or looks wrong.
2. `akb_worklist` finds the rest by rule, not by model: overdue reviews, entries ending within 30 days, public entries no person has checked, and entries nobody has cited in 90 days.
3. A curator agent works through the list and submits small change sets under one `run` name.
4. Policy publishes the safe ones, and the others wait for a person.
5. If the night went badly, one call undoes the run.

How often it runs is up to the app. The library has no scheduler and never calls a language model.

### Dropping it into an app

The README shows it in full. In short: `openAkb` opens the store, `kb.as(actor)` is one agent's view of it, `akbTools` hands the tools to any model API, and `akbHttp` serves them as MCP to callers your `authenticate` recognises.

`akbPublic` serves entries, search and browsing to a website, with nobody signed in:

- **Always public.** The audience is fixed in the code and is not an option. Unknown parameters are refused, not ignored. Personal memory spaces cannot be served.
- **Nothing an export would not hold.** An answer has the key, kind, title, tags, dates and content. It leaves out trust, authors, revision numbers and the fields that only help search.
- **Missing and forbidden look the same.** An old name leads to its successor only if the public could once read the old entry.
- **Cached no longer than it is true.** The cache time ends at the next moment something public starts or stops applying, and never exceeds `maxAge`. A correction, or a private version that hides a public one, can take up to `maxAge` to show.
- With an embedder, visitors' searches are sent to it, like any other search.

Memory becomes shared knowledge through `promote(note, { key, value, source })`. It needs a source beyond the note itself, because a note is only what one agent heard.

## 10. What is tested, and what is next

Every rule runs on Node's SQLite, better-sqlite3, Postgres compiled to WebAssembly and a real Postgres server. The harder tests include:

- A test for each way around the rules that an outside review of this version found.
- 140 random edits, dated changes and undos, after which every past state reads back exactly.
- 60 random changes at random dates, after which the worklist equals a plain look at every entry.
- 40 writers at once, with twins, broken references and proposals among them, sharing commits. A commit that fails leaves nothing behind, in memory either.
- An entry, a date and the log edited behind the library's back. The quick check finds what the full one finds.
- 250 random changes, after which the copy in memory equals one loaded fresh.
- Three processes updating one SQLite file at once, with no lost change.
- Reads during writes, where no reader sees half a change.
- A whole knowledge base moved from SQLite to Postgres with its history intact.

The README has timings. `AGENTS.md` lists what to build next.

### Known limits

- Evidence is only as honest as the agent citing it, until the app supplies the `checkEvidence` hook that confirms a source exists.
- A new process loads everything before its first search: about 0.3 s for 20,000 entries.
- The current state must fit in memory. 20,000 entries took about 370 MB in all, Node included.
- Search returns what is in force on the date asked. Past versions are read by key.
- Search does not look inside embedded fact values, so "30 days" may miss an answer that says `{{returns.window}}`.
- An export of an entry whose replacement is scheduled but not yet in force cannot be imported if something embeds it. Export again once the replacement has taken over.
- Undoing or correcting a period that is over can leave two entries that said the same thing in the past. Only what is in force or scheduled is checked.
- Word endings are understood in English only.
- It runs on Node 22.18 or later, not in browsers or edge runtimes. Not yet tried on Neon.
