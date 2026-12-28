# Working on akb-core

Read `docs/SPEC.md` first. This is a working library with tests: extend it, do not rewrite it. The repository is public, so keep private names and data out of code, tests and docs.

## Commands
Building needs Rust (`rustup target add wasm32-unknown-unknown`). Using the package does not.
- `npm run build:kernel` compiles `kernel/` into `src/kernel-wasm.ts`, which is not in Git. Run it once after cloning and after any Rust edit.
- `npm test` runs everything on SQLite, better-sqlite3 and Postgres compiled to WebAssembly. Set `TEST_POSTGRES=postgres://...` to add a real server. `npm run test:kernel` runs the Rust tests.
- `npm run check` type-checks the source and the compile-time tests in `test/types.ts`.
- `npm run generate` after any edit to `schema/core.yaml` or `ui/review.js`, and after a change of version. It writes `src/core-schema.ts`, `src/core-types.ts`, `src/review-ui.ts` and `src/version.ts`; never edit those. `npm run bench` times the common operations. `npm run bench:recall` measures search on public data sets; run it after any change to ranking, and tune on it rather than on examples of your own. `npm run bench:agents` gives 18 jobs to a real agent and counts calls and tokens; run it after a change to `src/tools.ts`, `src/brief.ts` or `src/agent.ts`. It needs the `claude` command, signed in, and spends that account's usage. `--old path/to/node_modules/@cleocode/akb-core` compares with a released version. `npm pack` builds the installable file, and `npm run try` installs it into an empty project and times the first answer.
- To release: raise the version with `npm version X.Y.Z --no-git-tag-version`, run `npm run generate`, replace the numbers under "What was measured" in `README.md`, and those in `docs/SPEC.md` and `docs/UPGRADE.md`, with ones from this code, commit, push, wait for CI, then push the tag `vX.Y.Z`. The Release workflow publishes to npm as `@cleocode/akb-core`.

## Map
| File | Holds |
| --- | --- |
| `schema/core.yaml` | Core kinds, audiences, spaces, policy, approval, naming. The source of truth |
| `src/schema.ts` | Checks and merges schemas, validates data, generates types |
| `src/engine.ts` | Change sets, policy, approval, publishing, consistency, undo, erasure |
| `src/recheck.ts` | Compares the columns no hash covers with what the log says |
| `src/view.ts` | The copy in memory that answers reads, and how it follows the log |
| `kernel/`, `src/kernel.ts` | Rust: search index, names, lookalikes. And its TypeScript side |
| `src/triggers.ts` | When an entry applies: files, commands, error codes, labels |
| `src/embedder.ts` | Meaning search through an outside service. The only file that uses the network, and only when a host passes it in |
| `src/agent.ts` | One caller's view: `ask`, `read`, `write` with its merge, `changes`, `todo`, `kinds`, and `learn`, `remember`, `recall`, `promote` |
| `src/brief.ts` | Entries, changes and history in as few words as an agent needs |
| `src/tools.ts`, `src/mcp.ts` | The four default tools, compact dispatcher and thirteen full tools, shared with MCP |
| `src/read.ts`, `scripts/build-read.ts` | Single-file reader for live SQLite stores, and the script that bundles each standalone file |
| `src/reference-file.ts`, `src/build-reference.ts` | Builds and publishes reference files, and its standalone entry. Library code imports the first, never the entry |
| `src/engine-file.ts` | Entry of the one-file engine that hosts vendor. The library never imports it |
| `src/search-index.ts`, `src/write-index.ts` | Private index publication and validation against the store and schedule |
| `src/reconcile.ts`, `src/migration.ts` | Offline publication plans and repeatable source imports |
| `src/public.ts` | Public knowledge over plain HTTP: read only, nobody signed in |
| `src/review.ts`, `ui/` | The review screen: its page and JSON over HTTP, and the custom element with its React wrapper |
| `src/review-ui.ts`, `src/version.ts` | Generated: `ui/review.js` and the version as code |
| `src/open.ts` | `openAkb` and knowledge sets |
| `src/eval.ts` | Test questions asked before and after changes, in a copy in memory |
| `src/bundle.ts` | Import, export, file formats |
| `src/ddl.ts`, `src/driver.ts` | Tables, the type of every column, and the triggers that protect history; database drivers |
| `src/sql.ts` | Queries whose rows are typed from the SQL text and `ddl.ts` |
| `src/limits.ts` | Every number that is a choice, with its reason |
| `docs/UPGRADE.md` | What a release changes for programs, and how to go back |
| `src/names.ts` | Shared words and shapes: keys, citations, spaces, fixed lists |
| `src/cli.ts` | A thin wrapper. No rules live here |
| `bench/cold.ts` | Fresh processes paired with empty Node. Run after building against `dist/index.js`, `dist/engine-file.js` or `dist/read.js` |
| `bench/agents.ts` | Paired agent jobs. Use `--compact` to exercise prompt-first routing and the single tool |

## Rules that must stay true
1. All content changes go through `#publish`. Nothing else inserts a revision.
2. Every write ends with `#consistent`, inside the same transaction.
3. Revisions, events and reviews are never updated or deleted. Erasure is the only exception, and only in erasable spaces.
4. Identity comes from the host. No tool argument may name the caller, their audience or their role.
5. Agents cannot approve, undo or erase, whatever the policy file says. They may propose a schema, never adopt one. Publishing without reviewers works only in a copy made by `rehearse`.
6. Approval settings only add reviewers, and a change to them is judged by the setting in force.
7. No name carries a version or a date. One topic has one entry.
8. Missing and forbidden look the same to the caller, in every message. `View.seen` decides what a name leads to for a reader: use it, and not `resolve` alone, for whatever a reader is told.
9. The event of a change lists every entry it touched, with a hash of where each one stands. The copy in memory depends on it, and must always equal one loaded fresh.
10. One SQL text for both databases wherever possible. A new query needs a test that runs on both.
11. The library never calls a model or the network by itself. `src/embedder.ts` does when the host passes it to `openAkb`, and nothing else in `src` imports it.
12. Source uses only erasable TypeScript (no enums, no parameter properties), so Node runs it directly.
13. No native binaries and no install script. The kernel has no dependencies.
14. A change to the tables raises `FORMAT` in `src/ddl.ts`, and dumps from older formats still restore.

15. `#reach` alone says which version an edit builds on and which it replaces. Policy, the read guard and publishing all use its answer.
16. Writes may share a commit. What a write reads is not committed yet, so readers never use a copy synced inside one without looking again, and a copy is trusted by the hash of its last change, not its number.
17. A refusal names an entry only if both the caller and the author may read it. Use `see`.
18. A change to `schema/core.yaml` raises its version and adds the digest of the old core to `PAST_CORES`, so stores without a schema of their own follow. A core only gains. It also changes the digest of every schema that extends it, so the release notes say so.
19. A number that is a choice stands once, in `src/limits.ts`. Names, patterns and fixed lists stand in `src/names.ts`, and columns in `src/ddl.ts`. Nothing else spells them out. Two kinds of number live elsewhere: what a schema may tune, in `schema/core.yaml`, and how words are matched, in `kernel/src/index.rs`.
20. No `any` in `src`. `unknown` only where data arrives unchecked: a caught error, a request body, a tool's arguments, a parsed file. It is checked right there, with `checked` or a schema.
21. The review screen adds no rules. The engine says who may do what, and the screen shows its answer. Text from the store only ever becomes text, never markup.
22. Every word of the four tools costs an agent context. `test/agent.test.ts` limits their size; raise the limit only for something worth it.

## What to build next, in order
Each item is done when its test exists and passes on both databases.

1. **Competing topics by meaning.** Use the host's `Embedder` to find entries that say the same thing in different words. Test: "cutoff for UPS" and "last courier collection" are paired.

## Known limits
- One writer at a time on both databases, by design.
- Search covers what is in force or scheduled, not history. Use `get` with `known` for the past.
- Names are unique, so someone who may write in a space can learn that an exact name they guess is taken, there or in `main`: the new entry waits for review or is refused.
- Text search finds words in the stored text, not inside embedded fact values.
- An import that waited for review is recorded as installed only when the same import is run again.
- `checkEvidence` is off unless the host supplies it, so an agent could cite a document that does not exist. Supply it in production.
- English stemming only. Other languages match on whole words and typos.
