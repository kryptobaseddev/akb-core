# AKB Core: Agent Knowledge Base Spec

Describes release 0.16.0 · December 29, 2026

## 1. What AKB is

AKB Core is a TypeScript library that gives any app a typed, versioned knowledge base its agents can read, correct and replace. It stores everything in one SQLite file by default, and in any Postgres, including Neon, when several servers need to write.

The model does the judgement; the library does the enforcement. An agent decides that a fact is out of date. The library decides whether that agent may change it, whether the evidence is good enough, and whether the change would break anything else.

### Ideas taken from other agent memory systems

| System | What it does well | What AKB does with it |
| --- | --- | --- |
| [Open Knowledge Format](https://cloud.google.com/blog/products/data-analytics/introducing-okf-v0-3) (Google, v0.3) | Knowledge as Markdown files with front matter; only `type` is required | Reads and writes that file style, and adds the strict typing it leaves out |
| [Graphiti](https://github.com/getzep/graphiti) (Zep) | Old facts are ended, not deleted | Same, without needing a graph database or a model call to write |
| [MemoryPatch](https://github.com/applelamps/memorypatch) | Version guards and safe retries on every agent write | `base` revision and `idempotency_key` on every change |
| [MemFabric](https://pypi.org/project/memfabric/) | Scoped memory and a prompt block with a token budget, in SQLite | Spaces and short answers within a token budget (`ask`, `context`), with access actually enforced |
| [Letta](https://docs.letta.com/letta-agent/concepts/memfs) | Memory people can open and edit as files | Export to a folder, edit, import back |
| [Hindsight](https://arxiv.org/abs/2512.12818) | Separates facts from beliefs | Every entry shows whether a person or an agent stands behind it |
| [AIMEM draft](https://ftp.kaist.ac.kr/ietf/draft-vu-aimem-bundle-00.xml) | Checksummed bundles and real erasure | Sealed bundles, and `forget` for personal memory |

As far as we found, none of these combines typed schemas, enforced approval, dated versions and import/export in one embeddable package. That gap is what AKB fills.

## 2. How it fits together

```text
your app (library, akbTools)   review screen   MCP server (stdio, HTTP)   command line
                    \                \            /                    /
                     engine: schema, policy, naming, time, undo
                      |                                    |
   copy in memory + Rust kernel (reads)        database (writes, history)
                                               SQLite or Postgres
```

- **Writes** run in one database transaction, under every rule, and end in a tamper-evident log.
- **Reads** come from a copy of the current state in memory. The log says which entries each change touched, so the copy refreshes only those. On SQLite a read notices another process's commit without a query. On Postgres it asks for the last change number, or skips that for `maxStaleMs` if you allow it. Versions that are over stay in the database, so a long history does not slow reads down. The first search or list of the past loads a second copy that has them.
- **The kernel** is Rust with no dependencies, compiled to WebAssembly and carried inside the package as text. It holds the search index, compares names and finds lookalikes. No binary per platform, no install script.

The rules sit in the engine, so an agent gets the same answer and the same limits through any way in.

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
- Citations include the embedded facts, so a reply built on an old value is caught before it is sent. An answer cited without them counts as current only if no fact in it has read differently since it was written; otherwise `read` shows it anew with what changed, and `check` names the fact under `moved`.

### Relations between entries

An embedded fact is one tie. A field that names other entries is another, and the kind says what it means:

| Relation | Core field | What follows from it |
| --- | --- | --- |
| `requires` | `depends_on` | This entry rests on those. When one says something else to the reader than it did when this was last written or confirmed, this is marked `basis_changed` and listed on the worklist, until someone changes or confirms it. A new tag or other wordings for search do not count |
| `link` | `part_of` | They belong together. Nothing is marked |

A project gives its own kinds such fields with `x-akb-relation`:

```yaml
kinds:
  recipe:
    required: [text]
    fields:
      text: { type: string }
      needs: { x-akb-relation: requires }
```

- A field holds up to 100 keys, looked up in the entry's own space and then in `main`. A key that names nothing is refused, and so is one that names the entry itself.
- An entry others rest on cannot be ended while they stand. Replace it, change them first, or end them in the same change set.
- The core fields are for `internal` readers, so public readers never see them. A name the entry's readers may not know is refused with `AUDIENCE_LEAK`. If it is hidden or gone later, it drops out of the answer and the entry says `basis_missing`, the same in both cases.
- Packages carry relations, and a prefix renames them. A package may leave out what an entry rests on; the entry says so when it is read.

### Finding what was written in other words

Search ranks by words, which is exact, fast and explainable, and misses an entry that says the same thing differently. Two things close that gap without a model in the package:

| Side | Field | Who writes it |
| --- | --- | --- |
| The question | `also` on `search`, `context` and `recall`: up to eight other wordings | The agent that asks. The tools tell it to |
| The entry | `phrasings`: how someone who has not seen the entry would ask | Whoever publishes the entry |

- The question leads. Each other wording counts for 0.4 of it, and an entry that several of them find rises. That weight was chosen on public data sets that people wrote, not on our own.
- Phrasings are searched like a headline. Prompt text leaves them out, so they cost no tokens. `learn` adds new ones to those of the version it edits, and starts again from what the entry says by then when someone else changes or ends it at the same moment.
- An embedding model remains optional. We measured six, from 1 MB to 1.1 GB. The two we tried beside other wordings on public data (MiniLM and BGE small) added 0.01 or less in ranking quality, so none ships.
- With an embedder, the other wordings are compared by meaning too. If the embedder fails, search goes on by words and warns once.

- An entry that replaced another is also found by the words of the one it replaced, at 0.8 of their weight. Whoever still asks in the old words gets the new answer, never the old one. This works only for callers who could read the old entry.
- `ask` says when a word of the question is in no entry in force that its caller may read: `Nothing in force mentions: drone.` Where nothing at all is found, it says only `Nothing found.` Other forms and slips of a word count as that word, common English words are never named, and neither is one that all the other wordings do without. What is hidden makes no difference to the line.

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

`competing` sets what happens in the last case: `declare` (default), `review` (a person must agree too) or `refuse`. Naming the first few that a refusal shows is not enough when there are more: the next answer names the rest. The worklist keeps listing close pairs, closest first, up to 200, and `may_compete_total` says how many there are. With 100,000 pairs, or too many names made of the same few words, the search stops, and `may_compete_at_least` says that there may be more. Only what the caller may read counts, in versions that are in force or still to come, also when telling a rare word from a common one: two callers may see different scores for one pair, and neither score tells of entries hidden from them. An agent is never shown a lookalike it may not read. The comparison is on words, so two entries that say the same thing in different words are not caught.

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

- An extension can add kinds, fields, spaces and audiences. It cannot change a core field’s type, or the audience of a field the core restricts, such as `notes`. It can restrict a field the core leaves open: `answer` with `x-akb-audience: internal` is hidden from public readers.
- A core audience may include new audiences, but never another core audience the core does not already give it, directly or through a new one: to let some readers see more, define a new audience for them. A store whose schema was adopted before this rule and breaks it still opens, is read as the core allows, and warns what to correct.
- A new space needs a name of lower-case letters only and at least one kind that may live in it. Otherwise the schema is refused, since no entry could use the space.
- The active schema is stored in the database. `Akb.open` with a different one stops with `SCHEMA_DRIFT` instead of guessing. `openAkb`, which reads `akb.schema.yaml`, submits the changed file on the app's behalf: see [How many people must agree](#how-many-people-must-agree).
- A new schema is checked against everything in force. If any entry would stop being valid, repeat another, expose a fact it embeds, or rest on something that is gone, it is refused with the list.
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

1. **Read guard.** Each change names the revision it was based on. That must be the newest one, or the only one the change replaces. Otherwise it is refused and the agent reads again. Every version counts for this, whoever may read it, so none is replaced unnoticed. Whether a change is refused can therefore depend on a version its author may not read. The refusal gives the newest that both the caller and the author may read. A change limited to the time of one version needs only that one as its base. An entry that has ended comes back with the text that is named: the newest, scheduled and temporary ones included, or what it said last. Where the change leaves the choice between the two open, `write` and `learn` show both with their dates and ask. To take the older one, name it in `write` and put the newer in `replaces`. A text that was undone does not come back.

   Ending an entry makes no revision, so the revision alone does not show that someone ended it. An edit without dates keeps an end still to come, but brings an entry that has already ended back from now on. An edit with dates sets the period anew, so it can also undo an end still to come. To have both refused when they publish at once, give `read` in the `update`: the entry's `valid` as it was read, both `from` and `to`. If no period of the `base` revision that the author may read is still exactly that, the answer is `STALE_BASE`. An entry that was ended before it ever applied has no period left: any `read` is refused, and an edit that means to bring it back leaves `read` out. Whoever may see the change but not the `base` revision is not shown its `read`.

   A change that waited for review needs no `read` for what happened while it waited. If it would put back time that was taken from the entry since it was sent, it goes stale, with or without dates. The same holds for each entry a waiting `supersede` replaces, or its old name would answer again after someone ended it. A `verify` that names the version its own change set makes goes stale too if the entry got another version since it was sent. Only time the author may read counts. An edit without dates that waited also never applies for time the entry did not have when the edit was sent. If the entry has run out by the approval, or an end it had was taken back, the edit goes stale. If it had already ended when the edit was sent, the edit brings it back from the approval on, without an end unless its kind expires. Dates in the edit say what is meant and are not held to this. An end set before the change was sent is only checked against `read`, and `supersede` has no `read`: replacing an entry that has already ended is allowed.
2. **Policy.** The first matching rule says publish now, wait for reviewers, or refuse. The strictest answer across the set wins, and a stricter `approval` also applies to changes already waiting. Every version a change replaces or hides must meet the rule for that version, scheduled and temporary ones included. One that would hide an entry in `main` its author may not read always waits, for whoever could judge any entry there, and the answer does not say why. A fact that a policy or decision embeds is judged as part of it.
3. **Rehearsal.** A change that needs review is fully tried and rolled back first, so a broken one fails for its author and not the reviewer.
4. **Consistency.** Before anything commits: fields are valid, no name carries a version, no duplicate exists, every embedded fact has a value for the whole period, everything an entry rests on (`depends_on`) is there for as long as the entry is, and nothing leaks to a wider audience. A tie that was already broken, as an erasure can leave it, or a package that says it needs something from elsewhere, does not stop an unrelated edit.
5. **Publish.** The versions, search index and log entry commit in one transaction. Changes that wait for each other share a commit, each in a savepoint of its own: one that fails takes nothing else down, and none is reported done before the commit that holds it.

A refusal names every problem of the call, up to 20, so that one corrected try can be the last. The first gives the error its code; `detail.problems` has each with its own code and detail. `write` also looks at what the caller would send next, as the refusal tells them to. A change to something the caller may not read or write is refused for that alone, and nothing more is said of it.

### When two agents change one entry

The read guard refuses a change set built on a revision that has been overtaken. `kb.as(actor).write` works out the change set for the caller, and settles what can be settled without a decision:

| Since the revision the caller read | What `write` does |
| --- | --- |
| Nothing changed | Publishes, or files it for review |
| Someone changed other parts | Keeps both, and says what the other change was |
| Someone changed the same part | Refuses with `CONFLICT`, and shows what it says now and what the caller's text would make of it |
| The caller names no revision and was not shown the entry in full in this session | Refuses to change what an entry says without the caller knowing. It shows the text, who wrote it and from what source |

- A session is one `kb.as(actor)`, one `akbTools` or one MCP server over stdio. With `akbHttp` and on the command line every call starts fresh, so name the revision: `key@rev`.
- A list, a passage, one part or a text cut short does not count as shown. A caller that keeps no session names what it takes over in `replaces`, as the refusal says.
- An edit that starts today or earlier builds on the text of now. Two changes in one call for overlapping dates are refused.
- `add` appends to a list, and needs nothing read. Additions from several callers are all kept.
- The value, unit and wording of a fact are one part, so half of one is never joined to half of another.
- A value written back in words where the entry embeds a fact keeps the tie to that fact. An edit that would lose the tie is refused, unless `distinct_from` names the fact.
- Repeating a submission under its `idempotency_key` returns the original change and its current status. A published change returns its original revision citations only if it has not been erased and the caller may still see the whole change. AKB uses the name index when the submission wrote a single entry. It reads permissions in batches within the transaction and discards them after each check.
- This holds for `write`, `akb_write` and `akb write`: they replace only what the caller was shown in full or names by revision, and naming a revision counts as having read it. `learn` replaces what the entry says, read or not, and says so. `submit` checks that `base` is the current revision, not that anyone read it.
- After a change, `write` names the entries that show the new value, those that rest on it, and those whose text still says the old one.
- `restore` writes what an earlier revision said as a new one. It is judged like any change.
- If the caller's own older proposal for the same entries still waits, the newer one takes its place.

### What a caller may not know

- No read, history, change list, export or review names an entry that is hidden from the reader. One that is gone counts by who could read it last. An old name leads to what replaced it only for someone who could read something under it once; if that is closed to them now, the replacement appears under its own name. For anyone else the old name reads like any hidden one.
- An embedded fact whose name is hidden reads `[unavailable eu.note@3 #1]` in raw text and history: the version it was read in, and its place there. In the data of an edit of that same entry the mark stands for the fact of exactly that version, and leaving it out drops the fact; `write` refuses that until the mark is named in `distinct_from`. Anywhere else a mark is refused, also one typed by hand, though old text that only looks like one stays editable. When two edits meet, versions are compared by what is stored, and someone who cannot see the difference is only told that there is one.
- The plan of an import leaves out entries of the package that its caller may not read. They stay the package's, and an import that would retire one with `prune` is refused.
- An edit never drops a hidden name from `depends_on` or another relation, not even `null` does. It is not reported, since saying so would give the name's existence away.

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

A schema change is a change set like any other, judged by the `approval.policy` already in force. What happens when the app starts with a changed `akb.schema.yaml` depends on it:

| In force | `openAkb` with a changed file |
| --- | --- |
| `solo`, or no `approval.policy` | Adopts it at once, as the app and not as a person. **Whoever can edit the file is trusted with it.** An agent that can write to `akb.schema.yaml` can loosen the policy, and then publish what used to wait |
| `team`, or an `approval.policy` of one or more | The change waits for those people. The app does not start with the new file until they agree, and the old rules stay in force |

So nobody can switch `team` off alone, by editing the file, importing a package or starting the app with a looser one: lowering the setting waits like any other change. Where agents can write to the project's files, use `team` or keep the schema file out of their reach.

### The review screen

`akbReview(kb, { authenticate, base })` is one `(Request) => Response` function: a page at `base`, and the JSON it reads under `base/api`. The page is one custom element, `<akb-review>`, which any page of the same site can hold, with a React component around it. `akb review` serves it on one machine, at an address with a secret that only the person who started it has.

| View | Shows |
| --- | --- |
| Waiting | Each change field by field, its sources, what else it affects, and other waiting changes to the same entries. Approve, reject with a reason, or take back your own |
| Published | What was published, by whom and who approved. Owners and editors can undo |
| Needs attention | Reports, entries whose basis changed, overdue ones and the rest of the worklist. A report can be settled |
| Look up | One entry with its sources, reports and every version compared with the one before |

- **It adds no rules.** `pending` says why this caller cannot review a change (`barred`), and `review` refuses for the same reason. An author sees no approve button on their own change, and a request sent past the screen is refused too.
- **Only the page can act.** A change needs a JSON request from the same origin, so another site cannot make a signed-in browser send one. The page runs no script but its own, cannot be framed, and shows stored text as text, never as markup.
- **A rejection reaches its author.** `worklist` and `todo` show it with the reviewer's reason for 30 days.

### Looking back and taking back

| Call | What it gives |
| --- | --- |
| `changes(actor, { since })` | What is new, changed, ended or scheduled since a change number or a time, with each entry before and after. Versions that started or ended by their dates count too. The cost follows what changed, not what was read |
| `trace(actor, key)` | Where the version in force comes from: sources, author, approvals, confirmations, open reports, and what embeds it or rests on it. Who and why are for staff who may see the whole change set |
| `published(actor, { before })` | Published change sets, newest first, page by page. Only those whose every part the caller may see ([how that is decided](#6-time-history-and-undo)). Agents see only their own |
| `withdraw(actor, id)` | Takes back a change of the caller's own that still waits |

### Policy that ships

| Who and what | Result |
| --- | --- |
| Owner | Publishes |
| Agent, internal facts, answers, terms, articles, procedures | Publishes, with a document, human or system source |
| Agent, anything public | One reviewer |
| Agent, confirming that an entry still holds | Publishes, with such a source, for public entries too: it changes no content |
| Agent or editor, policies and decisions, confirming included | One owner |
| Agent, its own or a user’s memory | Publishes |
| Editor, everything else | Publishes |

Under these rules a customer conversation alone is never enough evidence for an agent to change shared knowledge on its own. A project's own rule decides that for itself: one without `evidence` takes any source, a conversation included. This limits [memory poisoning](https://arxiv.org/abs/2606.04329), where text planted in one conversation steers later ones.

### Limits no policy file can loosen

- Only people approve, and never their own change. An agent cannot hold an approval right.
- An agent widening an audience always needs a person.
- An agent's change to shared knowledge always names a source.
- Agents cannot undo or erase. An agent may propose a schema, and an owner has to agree. The schema file is another way in: see [How many people must agree](#how-many-people-must-agree).
- The caller’s identity comes from the host app, never from a tool argument.

## 6. Time, history and undo

Any read can answer two separate questions: what applies on this date, and what did we say at that moment.

```ts
await kb.get(actor, "returns.window", { at: "2026-12-10" });               // the rule for a Dec 10 order
await kb.get(actor, "returns.window", { at: "2026-12-10", known: 412 });   // as the KB stood after change 412
```

- **Who may read the past is decided today.** Once an entry is restricted, its earlier versions are too, in `at`, `known`, history and `changes`.
- **A change is for those who may read what it is about.** `published`, `pending`, `review`, `undo` and the review screen judge each part of a change set twice: by what the entry says today, and by the versions of the part itself. For a published edit those are the versions it wrote, so one that opens an entry is shown to those it was opened to, without the `read` period and without the names of fields it took out. For an end, a confirmation or a replacement they are the versions it touched. A change that has not been published also counts by the `base` it names. Of what was erased, every version counts. If one part is not for the caller, the whole change set is as good as not there. A version it wrote still shows to those who may read that version, but `trace`, `history`, `read` with `why` and the review screen then leave out its reason, run, sources, author and approvers, and the name of who confirmed something in it. `ask`, `changes` and the public pages never give any of these for a change. A reviewer therefore needs access to the base as well as to the new text. There is one exception: authors still hear about their own rejected and overtaken changes in the worklist. An author who loses access to an entry can still withdraw a waiting change to it by its id through the host.
- **A past version speaks for its own time.** With `known`, its source, author, confirmations, reports and marks, and what rests on it, are those of that moment. `trace` and `history` take `known` too.
- **Scheduled changes need no timer.** A holiday policy is published early and takes effect by its dates.
- **What is to come is told.** `ask` and `read` add a line to an entry with a scheduled change, `From 2027-03-01 fee.cod@2: 1 eur → 2 eur`, and nothing to any other. One too long for a line is cut, has no revision number and says how to read it. A version the reader may not see is not mentioned.
- **Only what was not shown is protected.** `write` refuses to replace a version that its caller was neither shown in full nor names by revision. `learn` and `submit` do not ask. What the caller wrote themselves, by `write` or `learn`, counts as shown, and a scheduled version that says the same as the new one loses nothing. To confirm a version after only its tags or phrasings changed goes through, and the reply tells of the change.
- **An edit without dates changes what applies now.** It leaves scheduled versions alone. `correct` changes every period the wrong text covered.
- **A warning shows wherever the entry does.** An entry that is temporary, not yet or not for long in force, overdue, reported, or resting on something that changed carries the same `marks` in every read, listing, search and prompt block. Text also carries those of the facts it shows, such as `returns.window reported wrong`.
- **Catching up covers every date.** `changes` tells what differs now, what is planned or no longer planned, and which part of the past was rewritten. It also tells which reports were made or settled, to those who may know of them.
- **Nothing is left out in silence.** An answer cut to a budget or a limit says so, and how to get the rest. Token counts are estimates that allow for the script, so that a budget holds in Chinese or Arabic as well.
- **Every name in an answer can be used.** `market:eu/returns.window@3` and `market:eu/returns.*` are taken back by the tools and the command line as they are. Reading a name that no longer applies says when it ended, to those who could read it.
- **Undo is exact.** `undo` puts back what one change set replaced. If changing that entry needs approval, so does going back: submit the earlier text as a change. A report that was open when the change was made and has been settled since counts again, because the text it was about is back. `undoRun` goes back on an agent run, newest change first, and reports what it skipped because later work depends on it. Undoes the changes in this run that you may see in full. Others are neither undone nor listed, so this cannot confirm that the whole run is undone. To be sure, use access to every audience and space.
- **History cannot be edited.** Database triggers refuse updates and deletes on versions and the log.
- **Tampering shows.** Each log row includes the hash of the row before it, and `akb verify` recomputes them all, along with each entry's name, dates and successor. The log also holds a salted hash of every change set as filed, review, report and package, so a field changed, a row added or a row taken out is found. Not covered: the notes of what was asked and cited (`akb_use`, `akb_cited`), stored vectors, and the internal id of a publication. Releases up to 0.8.0 logged less; `await kb.checkIntegrity()` gives the problems and, in `older`, how much of the history has that narrower cover, and `akb verify` prints it. Release 0.8 can go on in a store that a newer one has used. What it does then is no problem, but where the log cannot tell it from a change by hand, such as a report it filed or a change set it erased, `checkIntegrity` lists it under `unvouched`. That does not prove damage, nor that there is none: compare with a backup, or ask who ran the older release. Releases up to 0.8.1 cannot open a store whose schema gives a field of its own `x-akb-relation`. A store with only the core schema has two limits on the way back to 0.8.0: it cannot open one that a newer release created, and it refuses the dump of one of its own after a newer release published there, until 0.8.0 publishes in that store again. A running program can call `verifyChanges` instead: it starts from the last check that found nothing wrong and looks only at entries changed since. That is sound only while nobody else writes, so if another connection has, or on Postgres, where the database cannot tell, it checks everything. Damage on disk that the database has not read again shows only in a new process. A restored copy that fails is refused. Whoever can write to the database and also recompute the log can forge a consistent history, which no check of the file itself can find: only a checkpoint kept elsewhere shows it.
- **An old copy shows too.** `await kb.checkpoint()` gives the last event as `{ seq, hash, at }`. Keep it outside the database, and `await kb.compare(mark)` says later whether a file is `held` (the same store, at that point or further), `older` (a backup from before) or `forked` (it went another way, or something was erased from a space where nothing can be). It costs one lookup, or a read of the log if something was erased since, writes nothing, and trusts the hashes stored in the file; `akb verify` recomputes them. Opening a file can still change it, so to judge a strange one untouched, copy it to an empty folder together with its `-wal` file and open the copy. Do not use `shipped` for this: it skips the `-wal`, where the newest changes are after a crash.

### Erasing personal memory

`forget` is the one exception to permanent history, and it works only in `user` and `session` spaces. Called without a key it erases the whole space; a key that is empty or `undefined` is refused. It removes the text from versions, proposals, evidence, signals and the search index, along with the plain hashes a package kept of it. A salted hash stays as proof that something existed, and its salt is erased. A plain hash of the `idempotency_key` it was sent under stays too, so that a late retry does not store the text again: do not put personal data in such a key. On SQLite, a test confirms that the text is gone from the files on disk. If another connection still holds old pages open, `forget` says so and asks to be called again. Backups and earlier exports are outside its reach. So is what reviewers wrote: their comments and reasons stay as they are, so do not write personal data there. The reason of an undo is kept with the change set and goes with it, but release 0.8.0 and earlier wrote it in the log, where it stays. If 0.8.0 closes a report that a newer release filed, it writes the report's salt in the log, so a guess of that report can still be confirmed after it is erased. The digest of a package that 0.8.0 imported stays in its log too, and can confirm a guess of the whole package. It is never refused because something rests on what is erased: those entries stay, and read as `basis missing`. A key can itself name a person, and other entries may hold it in their text or history. So `forget` returns `still_in`, the keys of the entries and proposals in that space that still hold the erased name, as far as the caller may read them, and to anyone who does not see everything the same `note` that there may be more. A call that finds nothing to erase lists them only for someone who sees everything, or it would confirm a guess at a hidden name. An edit leaves the name in their history: erase them too, or choose keys that say nothing personal.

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

With `importBundle(kb, actor, bundle, { prune: true })`, the importer checks spaces in the previous package record even if the replacement omits them all. It retires the current and scheduled versions of removed keys through the usual approval process. Import planning uses the store’s clock. `plan.dropped` lists differences between packages. [Check the stored history](UPGRADE.md#check-earlier-pruning-imports) to confirm an earlier retirement.

- **Sealed.** JSON exports carry a digest, and an altered file is refused. The same content always gives the same digest.
- **Kept installed.** `openAkb({ sets: [...] })` installs folders, files or npm packages at startup and updates them when they change. Kinds a set brings join the schema. Policy, approval and naming come only from the project.
- **Nothing goes missing unsaid.** An import whose entries depend on or link to something that is neither in the package nor in the store is refused, in a dry run too. A package that means to rest on something from elsewhere lists those keys under `package.needs`: then it is let in, those entries read as `basis missing`, and the plan of every import lists under `missing` what is still absent. An export fills in `needs` itself. An embedded fact can never be missing.
- **Locked packages** give data one home. A script can export the product catalog as facts, and only the next import, run by a person or the app, can change them.
- **Prefixes** let two packages share a database. References inside the package are renamed to match.
- **Exports respect the reader.** A public export holds no internal entries or fields, so importing it into a second SQLite file gives the website a copy that never contained private content.
- **Imported entries are not marked human-checked** just because a person ran the import.
- **Open Knowledge Format** folders import directly. Types the schema does not know become articles tagged with the original type. Links between files stay as plain links.

### Offline copies and source imports

`reconcile(target, incoming, actor, checkpoint)` compares published changes since a shared checkpoint. It requires a trusted human or host with full history access, an immutable incoming copy, matching schemas and verified histories. It groups edits by publication, preserves both sides and their sources on conflict, and holds back dependent changes and confirmations. Passing the reviewed plan digest in `{ apply }` submits eligible changes to the target under its current policy. A changed target invalidates the plan inside the write transaction. Keep the plan and both histories for manual resolution. Without a shared checkpoint all differences require review and applying is disabled. Undo, erasure and schema changes in the range require separate handling. Pending proposals, reports and approval history stay on their device.

`importRecords` previews one ordered batch per space and checks its digest before applying. Source ids, dates and predecessor ids are in the change reason. Source documents travel as evidence. The source date sets the default start date. Replacements refer to earlier records in the same batch. Retrying unchanged input returns the original decisions. Reserve the `migration-` run prefix, save the receipt and check pending proposals separately from publications when reversing a run.

### Shipped text references

A reference is a replaceable, read-only view of approved text for **one audience**. Its standalone reader opens no database. The host controls who receives the file and verifies every section against the authoritative source before shipping. Anyone with the JSON can read all its contents.

1. The host chooses the project, scope, audience and set of IDs. `buildReference(sections, source)` accepts a nonempty list of `{ id, text, title? }` and a lowercase SHA-256 hex digest of the authoritative input. For a single fixed public template this can be the digest of its original UTF-8 bytes. For multiple sources, bind each record's project, scope, table, stable ID and content to the digest. Keep global and project knowledge separate.
2. Format 1 is canonical UTF-8 JSON with `format`, `source` and `sections` sorted by ID. Section text preserves whitespace and line endings. IDs use the same syntax as AKB keys. Duplicates, blank text and malformed Unicode fail the build. The limits are 2,000 sections, 16,000,000 bytes for the encoded file, 200 characters per ID, 500 per title and 1,000,000 per text in JavaScript string lengths.
3. `writeReference` uses the same temporary file, flush and rename path as the saved search index. Only switch trusted release metadata to the new path and digest after verification. Retain the old file for existing readers. A killed writer may leave a temporary file. Exclude builders before removing such files from a dedicated directory.
4. `openReference(bytes, digest, currentSource)` verifies the artifact bytes against the host's independently pinned digest. On open and on every `ids`, `get` and `search`, it compares the embedded source digest against the host's current value. An unavailable, throwing or mismatched source fails with `STALE_BASE`. The host must return `null` on a damaged store, conflicting change or refused apply. A zero lag count alone cannot establish freshness.
5. Before releasing, compare the frozen, sorted `ids` with an independently enumerated set of required IDs. Check every `get(id).text` against the canonical source. A correct source digest cannot catch a faulty extractor. A reference citation combines the ID, `@` and the lowercase SHA-256 of the canonical section including any title. Retain the source digest alongside it for provenance. The citation identifies content and is distinct from a database revision number.
6. Exact lookup returns a section or raises `NOT_FOUND`. Offline keyword search builds the kernel index on first use. The dedicated `referenceMcpServer` exposes only `akb_get` and `akb_search`. The host must select the permitted reference before opening the server. For required instructions, use exact lookup and visibly fall back to the current approved text on any failure. Stop if that text is unavailable. Search cannot waive an approval or a stop.

`@cleocode/akb-core/build-reference` exports the same `buildReference` and `writeReference` as one file that imports only Node built-ins and loads by `import` or a synchronous `require`. Its output is byte-identical to the main package's. Its `AkbError` is a separate class, so check `error.code` and not `instanceof`. `@cleocode/akb-core/reference` stays read-only and exports only `openReference`. Importing this subpath does not stop a package manager from installing the package's dependencies. A host that must avoid them should vendor this one file, `dist/build-reference.js`, pin its SHA-256 and keep the licence notices at its end.

The optional Git adapter checks out no files. `buildGitReference` checks HEAD against a trusted commit, reads the selected regular Markdown or text blobs outside `.cleo/` and checks the source again. `gitSource` binds the commit, scope and ordered file mapping. Changes to the working copy enter only after review, commit and rebuild. `checkGitIndex` rejects tracked database names and side files. The build checks the selected commit's tree too. These filename checks cannot remove earlier commits or detect every renamed database.

Keep live SQLite files out of Git. A `shipped: true` open refuses a copy with a WAL, shared-memory file or rollback journal beside it. A stripped copy can still be incomplete. Compare an independently saved checkpoint, verify integrity and use a consistent backup or AKB dump for recovery. For a live store use `readOnly: true`, which follows the WAL.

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

### The engine as one file

`@cleocode/akb-core/engine-file` exports `Akb`, `sqlite`, `defineSchema`, `importRecords`, `AkbError` and their types. The SQLite engine bundles Zod and Ajv and imports only Node built-ins. The synthetic migration fixture is outside the shipped API. A successful synthetic import cannot establish that a live migration preserves every source record or permission.

For runtime isolation, copy `dist/engine-file.js` from the `@cleocode/akb-core@0.16.0` tarball to `engine-file.mjs`. Preserve its license notices and verify its SHA-256 against a trusted pin before loading it. Installing the package still installs its dependencies. Keep an open store with the copy that opened it, check errors by `code` and never pass the bundle's `Akb` to a function of the main package.

The file alone has no declarations. Strict TypeScript reports TS7016. Install the matching package as a development dependency and put `export * from "@cleocode/akb-core/engine-file"` in `engine-file.d.mts` beside the file. The declarations refer to Zod and Ajv. In the [install check](https://github.com/kryptobaseddev/akb-core/actions/runs/52409770713/job/162118845271), the host used Zod 4.3.6, npm installed Zod 4.6.7 separately for AKB, and the host compiled with `skipLibCheck` off. Ajv compiles kinds with `new Function`. As with the main package, a host that forbids code generation from strings cannot open a store with custom kinds or create or change entries.

To [roll back to 0.15.0](UPGRADE.md#from-0150-to-0151), close the store before switching versions. Database format 2 requires no conversion. Rebuild saved private search indexes because their digests include the package version. For [0.14.0](UPGRADE.md#from-014-to-015), also remove the optional search callback.

Before [rolling back to 0.13.0](UPGRADE.md#from-013-to-014), also resolve pending changes and stop sending `read`. That release rejects the field, lacks the newer review checks and may reveal more historical metadata. Check the intended access rules before restoring service.

The bundle leaves out `defineKind`, which would read your Zod objects with another copy of Zod. A kind is plain data, with each field as JSON Schema. Write it by hand, or generate it once with your own Zod 4 and commit the result as plain data. Another Zod version may write different JSON Schema, which changes the schema's digest and stops `Akb.open` with `SCHEMA_DRIFT`. The digest is tested to equal that of `defineKind` only with the Zod version in this package's lockfile.

```ts
// Run once and commit what it gives. Zod leaves out an empty `required`, and defineKind writes [].
const { properties: fields, required = [] } = JSON.parse(JSON.stringify(z.toJSONSchema(Assay, { io: "input" })));

const schema = defineSchema({ name: "lab", version: "1.0.0", extends: "akb-core", kinds: { assay: { identity: ["compound", "lot"], review_days: 90, fields, required } } });
```

### Short-lived readers

The single-file `@cleocode/akb-core/read` entry point opens an existing SQLite file read-only and follows the live WAL. `get` and citation checks fetch only the relevant rows. `search` can take an optional index produced by `kb.searchIndex(actor)`. The host stores the private contents and protects the digest separately. The digest binds the contents to the reader, schema, release and event hash. A mismatch or backwards clock means a normal search. A hit loads the live rows in the same read transaction that checked the event hash and applies the ordinary visibility rules. The saved index is disposable. It covers current keyword search in the caller's non-erasable spaces. The index holds terms and postings. Only current documents have result keys. A superseded phrase can score its active successor. Historical revisions stay available to `history`.

An open store retains one decoded search index and its serialized content. Repeated searches using the same authenticated strings avoid decoding the index and loading the WebAssembly search state again. The reader, roles, spaces, schema, release, event hash, content, trusted digest and validity window still have to match. AKB reranks every query and reads the visible rows from the database. A different caller can replace the slot. The store releases the slot on a failed validation or close. One-shot readers pay the initial load on every call. Keep the trusted digest separate from the file.

Store search tries word beginnings only when the question, alternate wordings, situation and meaning search produced no matches. It compares alphabetic stems of at least three letters with indexed stems. Up to eight completions per stem count at quarter weight. More readable postings win, then spelling breaks ties. A spelling correction takes precedence. Scheduled or recently ended terms can suppress the fallback even when no current result survives. A match is a suggestion. Verify the cited source before acting. `ask` retains its missing-word warning for an unmatched word even when a completion suggests an entry. Direct `search` hits carry no flag for completions. Passage selection and standalone reference search keep their existing rules.

When a reader loses access to a field, record or source, invalidate that reader’s derived search store immediately. Pruning can leave words in ranking statistics for 60 seconds to support reads already in progress. Successor links can retain them longer. A fresh index built from the same store can still reflect those words. Withhold search and context until a separate empty store has been populated from currently authorized fields and verified against the current permissions and source versions. Switch a trusted pointer to the new generation and recheck it before releasing buffered results. Never overwrite a live database. Resolve citations through the authoritative store.

A trusted host can pass a fourth argument to `kb.search(actor, query, { index }, onIndex)`. After a successful search AKB calls `onIndex` once with `used` if it used the index, including for zero hits, `bypassed` if the index was absent or the search was ineligible, or `rejected` if validation failed and AKB ran an ordinary search. For a missing file, pass `index: null`. A placeholder such as `{ digest: "", content: "" }` fails validation on an eligible search. A denied or failed search sends no status. AKB waits for the callback and ignores errors it throws or returns as rejected promises. Keep the callback quick and the status private. Agent tools and the standalone reader expose no status. The schema and search results are unchanged.

A saved index can expire at a scheduled start or end, or when a recent period leaves the search statistics. The earliest of these boundaries applies. For an ordinary edit that ends the previous period, that point is 60 seconds after the period ended. An index built during that minute can therefore expire in less than 60 seconds, even without another event. At the boundary AKB falls back to ordinary search. Rebuilding the index during that minute cannot extend the deadline. Keep expiry times private and rebuild in a quiet window once the minute has elapsed.

The builder returns `null` for an embedder, overlapping visible keys in different spaces or unsupported scopes. With `spaceFirst`, live and indexed searches prioritize the caller's ordered spaces, with shared `main` last. Grouping precedes the limit and preserves relevance within each space. Results name the resolved space. The host assigns an exact project space and `main` to a project reader.

`writeSearchIndex` flushes a private temporary file in the host's directory and renames it to a content-specific path. Concurrent builders can publish without destroying the old contents. Only after success should the host change the trusted path and digest it gives to readers. The host schedules builds and removes obsolete files.

After a successful submission, its sequence and visible citations identify the publication even if a second writer has already committed. An idempotent retry returns those citations subject to current permissions. A host can refresh from `kb.changes(actor, { since })` and advance to the returned head once it has all the changes. When `more` is true it must use a higher limit from the same starting point or reload.

## 9. Agent tools and self-maintenance

The same engine is reachable as a library, a command line and an MCP server. The app creates one MCP server per caller, with that caller’s identity fixed inside it.

The default four tools answer in plain text to keep the prompt short.

| Tool | What it does | In code |
| --- | --- | --- |
| `akb_ask` | Must-know entries, the few that match a question or what the agent is doing, and what the best one rests on. Of a long text, only the parts that answer. Says when nothing in force mentions a word of the question. `doing` takes a text or a list | `ask` |
| `akb_read` | Reads by name. `key`: all it says. `key@3`: whether 3 still stands, or what changed since. `prefix.*`: what is under a name. `*`: a map. Also history, past dates, sources (of a past version, as they stood then), and the check of citations before a reply | `read` |
| `akb_write` | Creates, changes, confirms, adds to, replaces, restores or ends entries, and keeps private notes. All changes in a call succeed or fail together | `write` |
| `akb_more` | `changes`, `report`, `todo`, `close`, `withdraw` and `kinds` | `changes`, `signal`, `todo`, `kinds` |

Each result starts with its citation and, only where something is unusual, a mark: `checked` (a person wrote or confirmed it), an audience other than `internal`, `verbatim`, `temporary`, `until` a date, `overdue`, `reported`, `basis changed`, `basis missing` or `replaces`. An answer ends with the number of the last change, such as `#412`, which `changes` takes.

For a known lookup, a host may send the caller's `ask` result in the prompt without any tools. For changes, `editContext` includes visible field names and their current citations. Selecting `{ tools: "compact" }` exposes one tool called `akb`. The caller chooses `ask`, `read`, `write` or `more` in `op` and omits `args` for the operation's schema. The four operations use the same validation and caller as the default tools.

With `maxBytes`, context counts UTF-8 bytes of whole entries and separators. If visible pins exceed this or a supplied token budget, the call fails with `PINNED_OVERFLOW`. Omission metadata has an independent limit of 32 citations per page. The response gives `omitted_count` for examined results and `next_omission` for the next `omissionOffset`. Keep the reader, query, time and store fixed while paging. A true `more` means weaker matches were not examined.

`{ tools: "full" }`, or `akb mcp --tools full`, serves thirteen tools that answer in JSON instead, for hosts whose code reads the answers and for prompts written for these names:

| Tool | What it does |
| --- | --- |
| `akb_context` | Must-know entries plus the best matches for a question and for what the agent is doing, sized to a token budget |
| `akb_search` | Finds entries by word, other wordings, misspelling, meaning or situation |
| `akb_get` | Reads one entry, for any date |
| `akb_list` | Browses keys by prefix, kind or tag, page by page with `after` |
| `akb_history` | Shows every version, with who and why where the caller may see the whole change set |
| `akb_describe` | Lists the kinds and fields an agent may write |
| `akb_learn` | Records one fact or answer: creates, updates or confirms it, and returns what it said before and who can read it. `note` says when it replaced other text that the session had not shown, and where to see it |
| `akb_remember` | Keeps a note, episode, lesson or preference in private memory |
| `akb_recall` | Searches private memory only |
| `akb_submit` | Several changes at once. Create, update, supersede, retire or verify. The tool rejects `read`. For the optional period check, call `kb.submit` with `base: entry.rev, read: entry.valid` on the update. |
| `akb_signal` | Reports a gap or problem |
| `akb_check` | Confirms citations are current, and records what a reply relied on |
| `akb_worklist` | Lists what needs attention |

Errors come back with a stable code and the way to fix them, such as `CONFLICT` with both texts, or `STALE_BASE` with the newest revision that the caller may read. An agent can correct itself without a person.

### The maintenance loop

1. Agents report an entry that is wrong, outdated, unclear or in conflict, or a gap where nothing answers (`akb_more` with `report`).
2. The report shows at once as a mark on the entry, for every reader who may read what the reporter could. What it says is a claim, so `ask` leaves the words out. `why`, `todo` and the refusal of an unread change show them, with who said it. Changing or confirming the entry takes the mark off, and a change through `write` also closes the report. One that a person made stays open until a person settles it.
3. The worklist (`todo`) finds the rest by rule, not by model: entries whose basis changed, pairs that read alike, overdue reviews, entries ending within 30 days, public entries no person has checked, and entries nobody has cited in 90 days. It also shows a caller its own changes that were rejected or overtaken.
4. A curator agent works through the list and submits small change sets under one `run` name.
5. Policy publishes the safe ones, and the others wait for a person.
6. If the night went badly, `undoRun` goes back on it. Undoes the changes in this run that you may see in full. Others are neither undone nor listed, so this cannot confirm that the whole run is undone. To be sure, use access to every audience and space.

How often it runs is up to the app. The library has no scheduler and never calls a language model.

### Dropping it into an app

The README shows it in full. In short: `openAkb` opens the store, `kb.as(actor)` is one agent's view of it, `akbTools` hands the tools to any model API, and `akbHttp` serves them as MCP to callers your `authenticate` recognises.

`akbPublic` serves entries, search and browsing to a website, with nobody signed in:

- **Always public.** The audience is fixed in the code and is not an option. Unknown parameters are refused, not ignored. Personal memory spaces cannot be served.
- **Nothing an export would not hold.** An answer has the key, kind, title, tags, dates and content. It leaves out trust, authors, revision numbers and the fields that only help search.
- **Missing and forbidden look the same.** An old name leads to its successor only for those who could once read the old entry.
- **Cached no longer than it is true.** The cache time ends at the next moment something public starts or stops applying, and never exceeds `maxAge`. A correction, or a private version that hides a public one, can take up to `maxAge` to show.
- With an embedder, visitors' searches are sent to it, like any other search.

Memory becomes shared knowledge through `promote(note, { key, value, source })`. It needs a source beyond the note itself, because a note is only what one agent heard.

## 10. What is tested, and what is next

The test matrix includes Node’s SQLite, better-sqlite3, Postgres compiled to WebAssembly and a real Postgres server. The suite also exercises these cases.

- Forced exits inside and just after SQLite commits for one write, a batch and a schema change. Prior acknowledgements survive and the next commit is all present or absent.
- Two concurrent index publishers and one killed before rename, plus invalidation at a scheduled start and end with no write.
- A 5,000-entry SQLite reader after one change compared with a full read, and a retry that must name the original publication even after a newer one.
- Offline changes with conflicting evidence and a dependency that the original editor could not see. Missing a shared checkpoint prevents automatic changes.

- A test for each way around the rules that an outside review of this version found.
- 140 random edits, dated changes and undos, after which every past state reads back exactly.
- 60 random changes at random dates, after which the worklist equals a plain look at every entry.
- 40 writers at once, with twins, broken references and proposals among them, sharing commits. A commit that fails leaves nothing behind, in memory either.
- An entry, a date and the log edited behind the library's back. The quick check finds what the full one finds.
- 250 random changes, after which the copy in memory equals one loaded fresh. The same with relations and reports among them.
- Two agents that change one entry: other parts are merged, the same part is shown side by side, and an unread value is never replaced.
- The four tools doing every job over MCP, with a limit on what their definitions and answers may cost.
- The review screen's requests: nobody approves their own change, on the screen or past it, and a request from another site changes nothing.
- Three processes updating one SQLite file at once, with no lost change.
- Reads during writes, where no reader sees half a change.
- A whole knowledge base moved from SQLite to Postgres with its history intact.

The README has timings. `AGENTS.md` lists what to build next.

### Checking history in batches

`checkIntegrity`, `verifyIntegrity` and `verifyChanges` use one database snapshot per check. The verifier reads at most 64 events or revisions per page. It orders events by sequence and revisions by the unique pair of entry ID and revision number. It checks that sequence numbers start at one and advance by one. It hashes each event with its original details and carries the previous hash across pages. It checks each revision's hash, references and identity before releasing its page. A restore runs the proof inside its write transaction, so a late failure still rolls back the restore.

The verifier only searches the log again for a change set's erasure record when the change set was erased, its salt is absent and the log includes an erasure that omitted what remained. The page limit counts rows. Individual rows vary in size. The verifier retains event metadata, entries, publication history, change sets with their submitted operations and reviews. An erasure check sorts the fields left for one entry across its revisions. Dumping and restoring a store can require more memory.

In a [paired Linux run](https://github.com/kryptobaseddev/akb-core/actions/runs/52407038269/job/162109496952), four pairs of fresh Node 24.24.0 processes alternated between `59e6120` and `3fc48a6` on the same 99,356,672-byte SQLite file. Both engines matched all 29,999 synthetic articles and passed the access checks. All eight full integrity checks passed. Median verification time after opening was 9,562.789 ms and 1,909.477 ms respectively. Median peak resident memory from startup through verification was 477.43 MiB and 399.19 MiB. This [fixture](https://github.com/kryptobaseddev/akb-core/blob/73f2aeafd6776e1c4aeb1f9cefb9011cd71fbd69/.github/workflows/bench-t083.yml) measures a flat, read-only store and excludes migration and replication.

### Measuring the SQLite engine

After a build, run `node --no-warnings bench/cold.ts dist/engine-file.js 3` and `node --no-warnings bench/cold.ts dist/index.js 3`. [Linux CI at `f102028`](https://github.com/kryptobaseddev/akb-core/actions/runs/52528993153/job/162517465619) measured the combined search changes before the package version changed from 0.15.2 to 0.16.0. On Node 24.24.0, each operation ran in three fresh processes with 20,000 active SQLite entries and a warm filesystem cache. The standalone file took 71.287 ms to import and 108.302 ms from process launch through the first `get`. The package root took 131.878 ms and 172.307 ms respectively. From launch through the first search, the standalone file took 533.095 ms without a saved index and 132.22 ms with one. The package root took 604.389 ms and 193.93 ms respectively. These medians include loading any saved index and exclude building it. The install check measured 1.19 MiB for the JavaScript file and 22.50 MiB for the complete installed `node_modules` tree.

After warming the store, a second saved-index search took 0.974 ms through the standalone file and 0.982 ms through the package root. The [0.15.2 run](https://github.com/kryptobaseddev/akb-core/actions/runs/52492856019/job/162395104364) measured 10.494 and 9.419 ms respectively. These medians come from separate CI runs with three samples each. They include a warm in-memory view and do not estimate end-to-end agent speed.

### Measuring a shipped reference

After a build, `node --no-warnings bench/reference.ts 10` compares fresh Node startup, direct text extraction and verified lookup. Append a template path to use your own sections. The same Linux CI job ran this workload on Node 24.24.0. All 15 synthetic IDs and texts matched direct extraction. Reversing input order produced the same 67,356-byte JSON artifact from 66,914 bytes of source.

With 10 fresh processes per mode, median and p95 times were 18.6041 and 22.9571 ms for bare Node, 18.9827 and 21.8256 ms for direct extraction and 27 and 29.7873 ms for verified lookup including source hashing. Median peak memory was 40.8398, 40.8906 and 46.3633 MiB respectively.

Warm medians of batch averages were 3.6178 µs for a text scan, 0.0658 µs for exact lookup with a verified digest in memory, 8.0041 µs for offline search and 152.8759 µs for an in-memory build through the package root. The experiment excludes a cached map baseline, Git calls, network access and database operations. The [0.11.0 measurements](UPGRADE.md#measuring-the-upgrade) used a different source and runtime.

### Known limits

- If a dated change spans several versions and its start passes while it waits, approval can use the version then in force. Review the dates and text together before approving or submit a new change.
- A `learn` or `write` request can be declined when the requested dates overlap a temporary version the caller cannot read. The refusal does not identify the hidden period.
- Evidence is only as honest as the agent citing it, until the app supplies the `checkEvidence` hook that confirms a source exists.
- Without a matching saved index, a new process builds the full search index on demand.
- The current state must fit in memory. The median memory use at the end of three 0.10.0 SQLite benchmark runs with 20,000 entries was 438 MB, Node included.
- The words of an entry that was retired or hidden can affect the scores of others for up to 60 seconds. The entry itself is gone from results at once.
- `forget` does not reach reviewers' comments, and a hash of the idempotency key stays, or the key itself if its call also wrote something that stays. Keep personal data out of both.
- The search for pairs that read alike stops at 100,000 candidates and says so.
- Search returns what is in force on the date asked. Past versions are read by key.
- Search does not look inside embedded fact values, so "30 days" may miss an answer that says `{{returns.window}}`.
- An export of an entry whose replacement is scheduled but not yet in force cannot be imported if something embeds it. Export again once the replacement has taken over.
- Names are unique, so someone who may write in a space can learn that an exact name they guess is taken, there or in `main`: the new entry waits for review or is refused.
- Undoing or correcting a period that is over can leave two entries that said the same thing in the past. Only what is in force or scheduled is checked.
- Word endings are understood in English only.
- Common words of languages other than English may be named as not mentioned.
- With `known` as a change number and an earlier `at`, "overdue" is judged at the next change.
- It runs on Node 22.18 or later, not in browsers or edge runtimes. Not yet tried on Neon.
