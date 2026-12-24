# Working on akb-core

Read `docs/SPEC.md` first. This is a working library with tests: extend it, do not rewrite it. The repository is public, so keep private names and data out of code, tests and docs.

## Commands
Building needs Rust (`rustup target add wasm32-unknown-unknown`). Using the package does not.
- `npm run build:kernel` compiles `kernel/` into `src/kernel-wasm.ts`, which is not in Git. Run it once after cloning and after any Rust edit.
- `npm test` runs everything on SQLite, better-sqlite3 and Postgres compiled to WebAssembly. Set `TEST_POSTGRES=postgres://...` to add a real server. `npm run test:kernel` runs the Rust tests.
- `npm run check` type-checks the source and the compile-time tests in `test/types.ts`.
- `npm run generate` after any edit to `schema/core.yaml`. `npm run bench` times the common operations. `npm run bench:recall` measures search on public data sets; run it after any change to ranking, and tune on it rather than on examples of your own. `npm pack` builds the installable file, and `npm run try` installs it into an empty project and times the first answer.
- To release: raise the version with `npm version X.Y.Z --no-git-tag-version`, push, wait for CI, then push the tag `vX.Y.Z`. The Release workflow publishes to npm as `@cleocode/akb-core`.

## Map
| File | Holds |
| --- | --- |
| `schema/core.yaml` | Core kinds, audiences, spaces, policy, approval, naming. The source of truth |
| `src/schema.ts` | Checks and merges schemas, validates data, generates types |
| `src/engine.ts` | Change sets, policy, approval, publishing, consistency, undo, erasure |
| `src/view.ts` | The copy in memory that answers reads, and how it follows the log |
| `kernel/`, `src/kernel.ts` | Rust: search index, names, lookalikes. And its TypeScript side |
| `src/triggers.ts` | When an entry applies: files, commands, error codes, labels |
| `src/embedder.ts` | Meaning search through an outside service. The only file that uses the network, and only when a host passes it in |
| `src/agent.ts` | `learn`, `remember`, `recall`, `promote` |
| `src/tools.ts`, `src/mcp.ts` | Every agent tool, once, then served over MCP |
| `src/open.ts` | `openAkb` and knowledge sets |
| `src/bundle.ts` | Import, export, file formats |
| `src/ddl.ts`, `src/driver.ts` | Tables and the triggers that protect history; database drivers |
| `src/cli.ts` | A thin wrapper. No rules live here |

## Rules that must stay true
1. All content changes go through `#publish`. Nothing else inserts a revision.
2. Every write ends with `#consistent`, inside the same transaction.
3. Revisions, events and reviews are never updated or deleted. Erasure is the only exception, and only in erasable spaces.
4. Identity comes from the host. No tool argument may name the caller, their audience or their role.
5. Agents cannot approve, undo or erase, whatever the policy file says. They may propose a schema, never adopt one.
6. Approval settings only add reviewers, and a change to them is judged by the setting in force.
7. No name carries a version or a date. One topic has one entry.
8. Missing and forbidden look the same to the caller, in every message.
9. The event of a change lists every entry it touched, with a hash of where each one stands. The copy in memory depends on it, and must always equal one loaded fresh.
10. One SQL text for both databases wherever possible. A new query needs a test that runs on both.
11. The library never calls a model or the network by itself. `src/embedder.ts` does when the host passes it to `openAkb`, and nothing else in `src` imports it.
12. Source uses only erasable TypeScript (no enums, no parameter properties), so Node runs it directly.
13. No native binaries and no install script. The kernel has no dependencies.
14. A change to the tables raises `FORMAT` in `src/ddl.ts`, and dumps from older formats still restore.

15. `#reach` alone says which version an edit builds on and which it replaces. Policy, the read guard and publishing all use its answer.
16. Writes may share a commit. What a write reads is not committed yet, so readers never use a copy synced inside one without looking again, and a copy is trusted by the hash of its last change, not its number.
17. A refusal names an entry only if both the caller and the author may read it. Use `see`.
18. A change to `schema/core.yaml` raises its version and adds the digest of the old core to `PAST_CORES`, so stores without a schema of their own follow. A core only gains.

## What to build next, in order
Each item is done when its test exists and passes on both databases.

1. **Public read API.** `GET /entries/:key`, `/search`, `/browse` over a public-only database, with cache headers taken from `context().expires_at` and `head()`. Test: no route returns a field that a public export would not contain.
2. **Review screen.** React components for pending changes, field-by-field diff, evidence, approve and reject, history, undo. Uses only public methods. Test: an author sees no approve button on their own change, and the server refuses it anyway.
3. **Rehearse a batch against test questions.** `akb eval cases.yaml` runs questions against a copy of the database with pending change sets applied, and checks the expected key and phrases. Test: a change set that breaks a case is reported with that case.
4. **Typed relations between entries.** For example `depends_on` and `part_of`, stored like references and listed by `get`. Test: retiring an entry others depend on is refused or warned, as the relation declares.
5. **Competing topics by meaning.** Use the host's `Embedder` to find entries that say the same thing in different words. Test: "cutoff for UPS" and "last courier collection" are paired.

## Known limits
- One writer at a time on both databases, by design.
- Search covers what is in force or scheduled, not history. Use `get` with `known` for the past.
- Text search finds words in the stored text, not inside embedded fact values.
- An import that waited for review is recorded as installed only when the same import is run again.
- `checkEvidence` is off unless the host supplies it, so an agent could cite a document that does not exist. Supply it in production.
- English stemming only. Other languages match on whole words and typos.
