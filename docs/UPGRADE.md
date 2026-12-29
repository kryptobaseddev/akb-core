# From 0.15.2 to 0.16.0

Close active stores, pin `npm install --save-exact @cleocode/akb-core@0.16.0` or replace the corresponding standalone files with verified copies, then reopen and rebuild saved private search indexes. Their digest includes the package version. The public API, agent tools, database format 2 and reference format 1 are unchanged. No data conversion is needed.

An open store retains one decoded search index and its serialized content. Repeated searches using the same authenticated strings avoid decoding the index and loading the WebAssembly search state again. The reader, roles, spaces, schema, release, event hash, content, trusted digest and validity window still have to match. AKB reranks every query and reads the visible rows from the database. A different caller can replace the slot. The store releases the slot on a failed validation or close. One-shot readers pay the initial load on every call. Keep the trusted digest separate from the file.

Store search tries word beginnings only when the question, alternate wordings, situation and meaning search produced no matches. It compares alphabetic stems of at least three letters with indexed stems. Up to eight completions per stem count at quarter weight. More readable postings win, then spelling breaks ties. A spelling correction takes precedence. Scheduled or recently ended terms can suppress the fallback even when no current result survives. A match is a suggestion. Verify the cited source before acting. `ask` retains its missing-word warning for an unmatched word even when a completion suggests an entry. Direct `search` hits carry no flag for completions. Passage selection and standalone reference search keep their existing rules.

When a reader loses access to a field, record or source, invalidate that reader’s derived search store immediately. Pruning can leave words in ranking statistics for 60 seconds to support reads already in progress. Successor links can retain them longer. A fresh index built from the same store can still reflect those words. Withhold search and context until a separate empty store has been populated from currently authorized fields and verified against the current permissions and source versions. Switch a trusted pointer to the new generation and recheck it before releasing buffered results. Never overwrite a live database. Resolve citations through the authoritative store.

## Roll back to 0.15.2

Close the store, restore the previous verified package or standalone files, reopen and rebuild any saved indexes. Short queries that relied on the fallback can return no results again. Keep the database and its history.

## Measurements for 0.16.0

[Linux CI at `f102028`](https://github.com/kryptobaseddev/akb-core/actions/runs/52528993153/job/162517465619) passed 1,344 checks with zero skips on Node 24.24.0 before the version change. With 20,000 active SQLite entries, the median first search including startup and loading the index took 132.22 ms through the standalone file and 193.93 ms through the package root. After warming the store, a second saved-index search took 0.974 ms through the standalone file and 0.982 ms through the package root. The [0.15.2 run](https://github.com/kryptobaseddev/akb-core/actions/runs/52492856019/job/162395104364) measured 10.494 and 9.419 ms respectively. These medians come from separate CI runs with three samples each. They include a warm in-memory view and do not estimate end-to-end agent speed.

[The public comparison](https://github.com/kryptobaseddev/akb-core/actions/runs/52525023287/job/162503805143) checked 150 questions each from SciFact, NFCorpus and FiQA against 0.15.2, first as written and again with alternate wordings. All 900 ordered top-ten lists were identical. No relevant hit was lost or gained on these questions. The [short-prefix cases](../test/wordings.test.ts) exercise the fallback separately.

# From 0.15.1 to 0.15.2

Close the store, pin `npm install --save-exact @cleocode/akb-core@0.15.2` and rebuild any saved private search indexes after reopening. Their digest includes the package version. The public API, agent tools, database format 2 and reference format 1 are unchanged.

A pruning import now retires current and scheduled entries removed from the package even when the replacement omits an entire space. An empty replacement no longer requires access to `main` just to prune a project. Import planning uses the store’s configured clock. An import without `prune` still leaves removed entries in place.

## Check earlier pruning imports

An earlier import could list an entry in `plan.dropped` and leave it readable or scheduled. The next package record may already omit the key, so upgrading and repeating the latest import can miss it.

1. Compare the trusted package before the change with the approved replacement. Check each removed space and key under its installed name, including any prefix or space mapping. Use a caller authorized to inspect every affected space and audience. If that coverage is incomplete, leave the check open.
2. Call `kb.history(actor, key, { space })` for each removed key. A revision with `live: true` is still in force or scheduled. Check the source, later edits and intended removals before changing anything. Keep an independent backup and withhold any unconfirmed entry from use.
3. For an ordinary entry, submit a reviewed `retire` change against the newest live revision. For a locked entry, a person or the host must correct it through the managing package. Rehearse the correction in an isolated copy first. Never reinstall a stale package over later writes. If the store is a disposable copy, rebuild it separately from trusted sources and retain the history needed to resolve existing citations.
4. Complete any required approvals. If an import waited for approval, repeat that same import after approval to record it as installed. Recheck the exact keys and their schedules, confirm that unrelated entries remain available and verify that prior revisions are still in history.

## Roll back to 0.15.1

Close the store, pin `npm install --save-exact @cleocode/akb-core@0.15.1` or restore the matching standalone files from a verified package, then reopen and rebuild saved private search indexes. Switching versions leaves committed retirements in place. Earlier pruning behavior returns.

## Measurements for 0.15.2

[Linux CI at `e67b453`](https://github.com/kryptobaseddev/akb-core/actions/runs/52484613202/job/162367496886) passed all 1,340 checks on Node 24.24.0 before the package version changed from 0.15.1. The [pruning checks](../test/relations.test.ts) ran on SQLite, better-sqlite3, embedded Postgres and a PostgreSQL 17 server. They confirmed the results of reads after pruning, including a scheduled entry, and checked that the revisions remained in history.

On the same runner, with 20,000 active SQLite entries and three fresh processes per operation, median time from process launch through the first `get` was 104.391 ms for the standalone file and 165.931 ms for the package root. The first search took 524.686 ms and 600.861 ms respectively, or 126.155 ms and 190.031 ms with a saved index. The [workloads and commands](../README.md#sqlite-engine-in-0152) describe startup and exclude index construction.

# From 0.15.0 to 0.15.1

Pin `npm install --save-exact @cleocode/akb-core@0.15.1`. The public API, agent tools, database format 2 and reference format 1 are unchanged. Close the store before switching versions and rebuild saved private search indexes afterward. Their digest includes the package version.

`checkIntegrity`, `verifyIntegrity` and `verifyChanges` read event and revision history in pages of up to 64 rows within one transaction. The verifier flags gaps in event sequence numbers and skips a scan of the entire log for each intact change set. It still checks the records needed to handle erasures from earlier releases.

Allow room for large individual rows and for metadata that grows with history. The verifier retains event metadata, entries, publication history, change sets with their submitted operations and reviews. It also sorts what remains of one erased entry at a time. A restore still needs the input dump and can read additional revisions to rebuild identities. A failed integrity check still rolls back the restore.

## Roll back to 0.15.0

Close the store, pin `npm install --save-exact @cleocode/akb-core@0.15.0` or restore the matching standalone engine and declarations, and verify copied files against trusted digests. Reopen the store and rebuild saved private search indexes. No data conversion is required. Allow extra memory for the older verifier to read the full event and revision history.

## Measurements for 0.15.1

The [paired Linux benchmark](https://github.com/kryptobaseddev/akb-core/actions/runs/52407038269/job/162109496952) used the standalone engine on Node 24.24.0. It compared 0.15.0 with the 0.15.1 engine before the version bump. Each of four pairs ran in fresh processes on the same read-only SQLite file, alternating which engine ran first. The only source change between the measured candidate and `9d72561` was an explicit TypeScript annotation on the revision iterator.

| Median | 0.15.0 at `59e6120` | 0.15.1 engine at `3fc48a6` |
| --- | ---: | ---: |
| `verifyIntegrity()` after open | 9,562.789 ms | 1,909.477 ms |
| Peak resident memory through verification | 477.43 MiB | 399.19 MiB |
| Peak resident memory for the whole process | 477.62 MiB | 399.52 MiB |

Both engines matched all 29,999 synthetic articles and passed the access checks. All eight verification runs returned no problems. The [benchmark workflow](https://github.com/kryptobaseddev/akb-core/blob/73f2aeafd6776e1c4aeb1f9cefb9011cd71fbd69/.github/workflows/bench-t083.yml) checked the file and receipt hashes between runs. These results cover a flat store of short articles. They do not measure a live migration, replication, PostgreSQL performance or model accuracy.

[Linux CI at `9d72561`](https://github.com/kryptobaseddev/akb-core/actions/runs/52409770713/job/162118845271) measured the 0.15.1 engine while the package still carried the 0.15.0 version number. On Node 24.24.0, the standalone engine file was 1.18 MiB and the whole installed tree was 22.43 MiB. With 20,000 active SQLite entries, a warm filesystem cache and three fresh processes per operation, median import took 63.062 ms for the file and 107.059 ms for the package root. Median time from launch through the first `get` was 95.992 ms and 138.914 ms respectively.

For the standalone file, median time from launch through the first search was 413.315 ms without a saved index and 112.779 ms with one. The package root took 482.949 ms and 159.553 ms respectively. Indexed search includes loading an existing index and excludes building it.

For 15 synthetic reference sections and 10 fresh processes per mode, median time to first answer was 16.0968 ms for direct extraction and 21.8571 ms for verified lookup. See the [workloads and commands](https://github.com/kryptobaseddev/akb-core/blob/v0.15.1/README.md#sqlite-engine-in-0151). The agent token comparison is historical and covers 0.8.0 and a 0.10.0 candidate.

# From 0.14 to 0.15

Pin `npm install --save-exact @cleocode/akb-core@0.15.0`. Existing calls keep working. There are no schema or agent tool changes. Database format 2 and reference format 1 need no migration. Close the store before switching versions. Rebuild saved private search indexes afterward because each digest includes the package version.

A trusted host can now count how often a saved index serves a search. Pass an optional fourth argument to `kb.search`. Keep the counters private and separate from agent input and output.

```ts
const counts = { used: 0, bypassed: 0, rejected: 0 };
const hits = await kb.search(actor, query, { index }, status => {
  counts[status]++;
});
```

- `used` means AKB used the index, even when there were no hits.
- `bypassed` means no index was supplied or the search was ineligible. If the file is missing, record that separately and pass `index: null`.
- `rejected` means the supplied index failed validation and AKB ran an ordinary search. A stale index or a placeholder like `{ digest: "", content: "" }` gives this status on an eligible search.

AKB calls the observer once after a successful search and skips it on a denied or failed search. It waits for the observer and ignores callback failures, so keep the work short. The return value is still the list of hits. Neither the agent tools nor the standalone reader expose this signal.

## Roll back to 0.14.0

Remove the fourth argument and stop relying on the counters. Close the store, pin `npm install --save-exact @cleocode/akb-core@0.14.0` or restore the matching standalone engine and declarations, and verify any copied file against its trusted digest. Reopen the store and rebuild saved private search indexes.

## Measurements for 0.15.0

[Linux CI at `98765da`](https://github.com/kryptobaseddev/akb-core/actions/runs/52384168522/job/162032043017) measured the 0.15.0 engine while the package still carried the 0.14.0 version number. On Node 24.24.0, the standalone engine file was 1.18 MiB and the whole installed tree was 22.42 MiB. With 20,000 active SQLite entries, a warm filesystem cache and three fresh processes per operation, median import took 53.866 ms for the file and 94.916 ms for the package root. Median time from launch through the first `get` was 84.823 ms and 129.247 ms respectively.

For the standalone file, median time from launch through the first search was 409.405 ms without a saved index and 99.693 ms with one. The package root took 459.543 ms and 138.565 ms respectively. Indexed search includes loading an existing index and excludes building it.

For 15 synthetic reference sections and 10 fresh processes per mode, median time to first answer was 15.7867 ms for direct extraction and 21.5634 ms for verified lookup. See the [workloads and commands](https://github.com/kryptobaseddev/akb-core/blob/v0.15.0/README.md#sqlite-engine-in-0150). The agent token comparison is historical and covers 0.8.0 and a 0.10.0 candidate.

# From 0.13 to 0.14

Pin `npm install --save-exact @cleocode/akb-core@0.14.0`. Existing programs can keep their imports and calls. Database format 2 and reference format 1 need no migration. Rebuild saved private search indexes when changing versions. The digest includes the package version.

- A change that waited for review now goes stale when it would put back time that was taken from an entry while it waited, for example because someone ended the entry. Before, approving it made the ended entry apply again. `review` answers `stale` with the reason. This also covers a waiting `supersede` when an entry it replaces was ended, now or for a later day. An edit without dates also goes stale when the entry has run out while it waited, or when an end it had was taken back: before, approving it after the end made the entry apply again without one. An edit with dates, or of an entry that had already ended when the edit was sent, can still bring the entry back. To go ahead on purpose, submit a new change.
- `update` takes an optional `read`, the entry's `valid` as it was read: `{ op: "update", key, base: entry.rev, read: entry.valid, valid: { to: "2027-07-01" }, set }`. If that period has changed, the edit is refused with `STALE_BASE`. A host that plans an edit with dates from an earlier read should always give it. To extend an ended entry on purpose, pass the ended period, or leave `read` out. Leave it out as well for an entry that was ended before it ever applied, because no period is left to read.
- Without `read`, an edit that publishes at once behaves as before: with or without dates it can bring back an entry that someone ended after the author read it, and with dates it can also undo an end still to come. `read` catches both.
- `submit`, the command line, the review screen and dumps carry `read`. `published`, `pending` and the review screen leave it out for a reader who may see the change but not the `base` revision. The agent tools do not: `akb_submit` refuses it as `INVALID`, so a host that needs the check calls `submit`. `reconcile` leaves `read` out of what it replays, because it compares both histories itself.
- `read` is part of the change. Adding it to a change that is sent again under the same `idempotency_key` gives `IDEMPOTENCY_CONFLICT`.
- `published`, `pending`, `review`, `undo`, `undoRun`, `trace`, `history` and the review screen show each part of a change set to those who may read the versions it is about. A published edit is for those who may read the version it wrote; an end, a confirmation or a replacement for those who may read the versions it touched; and a change that has not been published for those who may also read its `base`. An edit that opened an entry stays visible to those it was opened to, without the names of fields it took out. `trace`, `history` and `read` with `why` name the reason, run, sources, author, approvers and confirming person of a change set only to staff who may see all of it. For anyone else those fields are `null` or empty, as they are for public readers, and the version itself stays. A caller without every audience may see fewer changes, and some versions without author or reason. Give reviewers access to the base of what they judge. For a caller who may read every audience nothing changes, and neither does anything stored. See [the rule](SPEC.md#6-time-history-and-undo).
- `STALE_BASE` gives, in its text and in `detail.current`, the newest revision that both the caller and the author of the change may read. Where the change already names that one, the text says that it no longer applies for the time it was based on. What the guard refuses is the same as before. Read the entry again and redo the change, as always, or limit it to the time of one version with `from` and `to`.
- A confirmation that waited goes stale when the entry got another version meanwhile and the number it names did not exist when it was sent. `learn` and `write` are refused with `STALE_BASE` when the edit would build on another version than the one their text came from; `learn` reads again by itself, three times at most.
- A change with dates that covers several versions and waits until its start has passed builds on the version that applies when it is approved, which may be another than its author read. Look at the dates before approving such a change late, or submit it again.
- A temporary version outside the caller's visibility can cause `learn` or `write` to decline an overlapping edit. Check the intended dates against the versions the caller may read.

## Roll back to 0.13.0

1. Pause writers and resolve waiting changes under 0.14.0. The older reviewer can publish them without checking what happened to their periods. Withdraw any proposal that needs a fresh decision and revisit it before resuming writes.
2. Check access to previous revisions and change metadata. The older release can expose more information. Keep affected readers offline if their access cannot be preserved.
3. Stop sending `read` before switching. Version 0.13.0 rejects it as `INVALID`. Close the store, pin `@cleocode/akb-core@0.13.0` and reopen with the same schema. Replace any copied JavaScript bundles with the corresponding verified files. Rebuild private search indexes and check permissions before resuming service.

## Measurements for 0.14.0

[Linux CI at `b493318`](https://github.com/kryptobaseddev/akb-core/actions/runs/52279858749/job/161677191318) measured 1.18 MiB for the standalone engine file and 22.41 MiB for the whole installed tree. On Node 24.24.0 with 20,000 active SQLite entries, a warm filesystem cache and three fresh processes per operation, median import took 72.197 ms for the file and 133.182 ms for the package root. Median time from launch through the first `get` was 109.034 ms and 171.412 ms respectively.

For 15 synthetic reference sections, median time to first answer across 10 fresh processes per mode was 20.3999 ms for direct extraction and 26.5441 ms for verified lookup. See the [workloads and commands](https://github.com/kryptobaseddev/akb-core/blob/v0.15.0/README.md#sqlite-engine-in-0150). The agent token comparison in the README covers 0.8.0 and a 0.10.0 candidate.

### SQLite recovery on 0.14.0

In a separate [synthetic recovery experiment](https://github.com/kryptobaseddev/akb-core/tree/42be90c7d4d00779fe511d8cb679b7449d99cc82/bench) on macOS with Node 26.12.1, all 10 runs passed after the writer received `SIGKILL` following a commit. The fixture checks competing edits, project isolation, revocation, decision history, source citations and retry after a lost receipt. Median time was 179.785 ms from launch through the first write, 2.416 ms for the next write and 155.973 ms from relaunch through reading the decision, its trace and its reference. These runs cover a process crash. Power loss and replication were outside the experiment.

To reproduce it, copy `bench/continuity.mjs` and `bench/continuity.json` from the linked commit into an empty directory. Install `@cleocode/akb-core@0.14.0` there and run `node --no-warnings continuity.mjs 10`.

# From 0.12 to 0.13

Existing programs can keep their imports. Pin `npm install --save-exact @cleocode/akb-core@0.13.0`. Database format 2 and reference format 1 need no migration.

## Deploy the SQLite engine

The optional `@cleocode/akb-core/engine-file` entry exports `Akb`, `sqlite`, `defineSchema`, `importRecords` and `AkbError`. It bundles Zod and Ajv and loads only Node built-ins. The synthetic migration fixture is outside the shipped API.

1. To isolate the runtime, copy `dist/engine-file.js` from the pinned tarball to `engine-file.mjs`. Keep its license notices intact. Verify the file's SHA-256 against a trusted pin before loading it. Installing the package still installs its dependencies.
2. Import from `./engine-file.mjs`. The bundle omits `defineKind`. Keep the existing schema as plain data or [generate it once with your own Zod](SPEC.md#the-engine-as-one-file). Check the schema digest before changing implementations.
3. For strict TypeScript, install `@cleocode/akb-core@0.13.0` as a development dependency and put `export * from "@cleocode/akb-core/engine-file"` in an adjacent `engine-file.d.mts`. The JavaScript file alone has no declarations. The install check compiled with the host's Zod 4.3.6 and AKB's separately installed Zod 4.6.7.
4. Close the store before switching copies. Both can open the same store. Keep each open instance with the copy that opened it and check errors by `code`.

To roll back, close the store, switch imports to the package root and pin `0.12.0`. Reopen with the same schema. On upgrade and rollback, rebuild saved private search indexes because the package version is part of their digest.

## Measurements for 0.13.0

[Linux CI at `c8f5672`](https://github.com/kryptobaseddev/akb-core/actions/runs/52231805364/job/161521123985) measured 1.17 MiB for the standalone file and 22.37 MiB for the full installed dependency tree. On Node 24.24.0 with 20,000 active SQLite entries, a warm filesystem cache and three fresh processes per operation, median import took 53.966 ms for the file and 101.372 ms for the package root. Median time from launch through the first `get` was 86.690 ms and 135.864 ms respectively. These samples measure startup only.

On 15 synthetic reference sections in the same job, median time to first answer across 10 fresh processes per mode was 16.2200 ms for direct extraction and 21.7245 ms for verified lookup. See [the commands and workload limits](https://github.com/kryptobaseddev/akb-core/blob/v0.13.0/README.md#sqlite-engine-in-0130).

# From 0.11 to 0.12

Pin `npm install --save-exact @cleocode/akb-core@0.12.0`. Existing programs can keep their imports. Database format 2 and reference format 1 need no migration. Rebuild saved private search indexes on upgrade and rollback because the package version is part of their digest.

- `@cleocode/akb-core/build-reference` exports `buildReference` and `writeReference` in one file that loads only Node built-ins. The main package still exports both, with identical output. Check `error.code` across the bundle boundary because the standalone builder has its own `AkbError` class. The reader at `@cleocode/akb-core/reference` still exports only `openReference`.
- Installing the package still installs its dependencies. To avoid a conflict, copy `dist/build-reference.js` from the pinned tarball, verify its SHA-256 against a trusted pin and keep the license notices at the end of the file. Give it an `.mjs` extension or place it under a `package.json` with `"type": "module"`.
- A retry that wrote one entry uses the entry name to find its original revisions. For a change with many entries, AKB checks visibility in batches within the caller's transaction. The caller must still be allowed to see the entire change to receive its citations.

To roll back, import the builder functions from `@cleocode/akb-core` and pin `0.11.0`. If the host cannot install the dependencies, build in a separate environment. Verify the approved source, section IDs, text and artifact digest before switching readers.

## Reference measurements for 0.12.0

After a build, run `node --no-warnings bench/reference.ts 10`. In the [Linux CI run at `25c5b91`](https://github.com/kryptobaseddev/akb-core/actions/runs/52215420005/job/161468800812), all 15 synthetic sections matched direct extraction, and reversing their order produced identical bytes. With 10 fresh Node 24.24.0 processes per mode, median startup through first answer was 16.0176 ms for a direct scan and 22.7140 ms for verified lookup including source hashing. In a running process, a scan took 3.6574 µs and exact lookup with a verified digest took 0.0273 µs, measured as medians of batch averages. See [the full measurements](https://github.com/kryptobaseddev/akb-core/blob/v0.12.0/README.md#read-only-references-in-0120) for peak memory, p95 and workload limits. These timings exclude database operations.

# From 0.10 to 0.11

Pin `npm install --save-exact @cleocode/akb-core@0.11.0`. AKB keeps database format 2. The optional reference file has its own format 1. It needs no SQLite connection or migration. Build and read with the same pinned package. See the [Git and standalone examples](../README.md#ship-approved-text-from-git).

## Shipping a reference

- Compile approved sections with `buildReference` from the main package, or read an explicit list of committed files with `buildGitReference` from `@cleocode/akb-core/git`. Use one artifact per project and audience. Treat it as plaintext. The host grants access before calling `openReference` from `@cleocode/akb-core/reference` or passing the reader to `referenceMcpServer` from `@cleocode/akb-core/mcp`.
- Verify the sorted ID set, text and source against the approved input. A matching hash cannot prove the extractor included the right sections. Publish the artifact path and SHA-256 digest together via trusted release metadata separate from the file. Recompute the source digest after every change, including rollback and retirement. A host reading a checkout can pass `() => gitSource(config)`.
- Catch errors by `code` across the standalone bundle boundary. Handle missing files (`ENOENT`), absent sections (`NOT_FOUND`), damaged or unsupported inputs (`BAD_DIGEST`, `INVALID`, `DUPLICATE`, `STORE_FORMAT`) and unavailable or changed sources (`STALE_BASE`). Announce the fallback and read the current approved source directly. Stop if its authority or contents cannot be established.
- Retain the Git commit and the source digest with a decision citation. The reference exposes a single approved state. Use Git history for older text, or `kb.history` for decisions managed by the database.

## SQLite recovery and rollback

Keep live stores and their side files outside Git. Ignore `*.db`, `*.sqlite`, `*.sqlite3` and their `-*` variants. Run `checkGitIndex` from the Git entry point before committing and in CI. Ignore patterns cannot untrack earlier commits. If a database is already tracked, stop writers and verify a separate backup before any branch switch or index cleanup. Review earlier disclosures separately.

A shipped SQLite copy now fails with `BUSY` if a `-wal`, `-shm` or `-journal` file exists. Never delete these files to force an open. For live data, use `sqlite(path, { readOnly: true })`. Copying the main file alone can silently omit committed changes even when the copy opens. Keep a portable `akb dump` and a separate trusted `kb.checkpoint()`. Restore to a separate destination. Verify integrity and compare the checkpoint before accepting the restore. A result of `older` or `forked` requires reconciliation.

To roll back the reference, load current verified source text directly or select a previously verified artifact that still matches it. To roll back the package, remove imports of the new APIs and pin 0.10.0. Keep using the live reader on active databases. The earlier release lacks the new side-file guard.

## CLEO and Nexus Cloud

CLEO owns its live task and memory stores. Use approved CLI exports or `cleo docs fetch <slug> --full` for a managed document and check its version and digest. Keep the Git mirror and the canonical document in agreement. A reference build never needs direct access to `cleo.db`. Keep generated files outside `.cleo/`, which may be included in cloud checkpoints.

For machine-only data, use local retrieval and local model processing. Private Git remotes, hosted prompts and cloud synchronization all send data off-device. The AKB package signs in to no service.

For CLEO 2026.12.19, inspect `cleo login --help`, `cleo project link --help` and `cleo sync enable --help` locally first. Signing in inside a project can link it, back it up and enable both project and global sync. After obtaining authorization for the transfer, verify the account, devices, project identity and sharing settings. `cleo cloud status` contacts Nexus. A project link sends the ID and plaintext label. Checkpoints may carry project memory, managed documents and ordinary files in `.cleo/`. Keys are escrowed by Nexus. Confirm that the recipients, backup model and scope are acceptable before enabling uploads.

On an approved, linked project with a verified local backup, `cleo sync enable push --scope project` can upload immediately. `cleo cloud sync --scope project` can also apply incoming changes. Inspect held rows, refusals, conflicts and attachment warnings before rebuilding. Project scope on that command leaves other sessions and existing global sync settings in place. A zero lag count cannot prove every change applied. If freshness is uncertain, have the host return `null` and block decisions that require the missing knowledge. Synchronizing a CLEO project does not mirror the Git repositories beneath it.

## Measuring the upgrade

Run `node --no-warnings bench/reference.ts 20` after building. Fresh-process results include Node startup and source hashing on the verified path. Repeated exact reads reuse a verified digest. The 0.11.0 run on the 15-section public CLEO reference at `c04cc16a7c` reproduced all IDs and text and produced identical bytes in reverse input order. With 20 fresh Node 26.12.1 processes per mode and a warm filesystem, median time was 89.04 ms for bare Node, 90.85 ms for a direct text read and 96.26 ms for verified lookup. Median peak memory was 37.17, 37.58 and 44.22 MiB respectively.

Repeated in-memory scans took 2.4554 µs per call and exact lookup with the verified digest took 0.0225 µs. The 109× ratio applies only to those warm operations. Offline search took 2.2558 µs and an in-memory build took 203.6 µs. These medians of batch averages exclude comparison to a cached map, Git calls, network access and SQLite writes. See [the full measurements](https://github.com/kryptobaseddev/akb-core/blob/v0.11.0/README.md#read-only-references-in-0110) for the cold p95 values. Earlier results follow under their release headings.

# From 0.9 to 0.10

The store stays at format 2. Keep a verified backup before the first open, including any live SQLite WAL. A stopped writer and a consistent snapshot are the safest way to copy a file. Run `akb dump before.json` for a portable copy. Check your schema and restore procedure on a separate database.

## Compatibility and rollback

These paths passed opening, reading, writing and verifying integrity on SQLite with the default schemas in the published older packages and the 0.10.0 candidate.

| Original file | Versions checked in order | Result |
| --- | --- | --- |
| 0.9.0 | 0.9.0 → 0.10.0 → 0.9.0 → 0.10.0 | Passed |
| 0.10.0 | 0.10.0 → 0.9.0 → 0.10.0 | Passed |
| 0.8.1 | 0.8.1 → 0.10.0 → 0.8.1 → 0.10.0 | Passed with the original stored schema |
| 0.10.0 | 0.10.0 → 0.8.1 | Refused with `INVALID_SCHEMA` on `x-akb-relation`. Reopening on 0.10.0 passed. |

**To go back to 0.9**, remove calls to the new APIs and use the default four tools or `--tools full`. Stop 0.10 writers before switching binaries. Discard saved search indexes. A project schema can have its own compatibility limits. Test a copy before changing the live writer. For 0.8.1, retain the earlier schema or restore the pre-upgrade backup. A restore loses changes made since the backup unless you carry them forward separately. The older 0.8.0 restrictions below still apply.

## What changes for hosts

- Four tools remain the default. Select `{ tools: "compact" }` or `--tools compact` for one dispatcher. `editContext` supplies current revisions and visible field names. Hosts can also supply a direct answer from `ask` without attaching tools.
- A repeated published submission can now return its original visible citations. A retry that has lost access returns no citations for that change. Use `receipt.seq` with `trace` to verify an earlier commit. Rebuild a reader if its scope changes.
- With `maxBytes`, context may throw `PINNED_OVERFLOW`. Handle that error before sending a prompt. Pages of `left_out` carry up to 32 omitted citations. Without a byte limit the existing token-budget behavior remains.
- The new `/read` export reads a live SQLite file through Node. Build optional indexes with `searchIndex`, write them into a private directory with `writeSearchIndex` and retain the expected digest and returned path in trusted host state separate from the file. Never accept a digest supplied with an untrusted file. After a killed build, exclude all builders from that directory before removing leftover files named `.<32 lowercase hex digits>.tmp`. Keep published `.json` files until readers release them. `spaceFirst` prioritizes a project over shared results. A changed log, reader or schema requires a fresh index for the shortcut.
- `reconcile` and `importRecords` preview changes first. Keep the plan or receipt. A lost common checkpoint requires manual reconciliation. Reserve the `migration-` run prefix for imports. The older release can read the published entries but lacks these planning and retry APIs.

## Measurements

With 20,000 entries, the median of three SQLite runs on Node 26 took 0.006 ms for a warm `get`, 0.158 ms for a prefix list, 0.376 ms to build context, 403 ms to check all history and 0.821 ms to recheck after one change. See the README for fresh-process timings, agent comparisons and commands to repeat them.

# From 0.8 to 0.9

For most programs: raise the version, run your type check, and look at the first two points. The tables are the same (format 2), so an existing store opens as it is. Make a copy first all the same: `akb dump before.json`.

What changes, the most likely to matter first.

## Tools and prompts

**Agents get four tools instead of thirteen.** `akbTools`, `akbMcpServer`, `akbHttp` and `akb mcp` now serve `akb_ask`, `akb_read`, `akb_write` and `akb_more`, which answer in short text.
→ If your prompts name the old tools, or your code reads their JSON, pass `{ tools: "full" }`, or run `akb mcp --tools full`. Otherwise change nothing but the tool names in your prompts and in `AGENTS.md`: `akb init --agents` does not rewrite a note that is already there.

**An answer cut at a limit says so.** The JSON tools add `more` beside `result`.
→ Nothing, unless your code refuses fields it does not know.

**A refusal names every problem at once,** up to 20. The first gives the error its code, and `detail.problems` has each with its own code and detail. With one problem there is no such list. The texts of many refusals changed.
→ Go by `code`, not by the text. If one call can fail for several reasons, read `detail.problems`, since the code you look for may not be the first.

**`learn` says more.** Its result also has `audience`, `from`, `until`, `temporary`, `replaced`, the title in `previous`, and a `note` when it replaced other text, with where to see it. It still replaces what an entry says, read or not. The new `write` does not: it replaces only what the caller was shown in full or names by revision. `submit` checks `base`, as before.
→ Nothing. Show `note` to the agent if you build the answer yourself.

## Your schema

**The core schema is 1.4.0.** Most core kinds gain `depends_on` and `part_of`, so the digest of every schema that extends the core changes once.
→ Nothing for a store: it opens without a migration or an approval, under `team` as well. If you keep a digest elsewhere, take the new one.

**A field of your own may have one of those names.** If your schema adds `depends_on` or `part_of` to a core kind that now has it, or to a kind that extends such a kind, it is refused with `INVALID_SCHEMA`, and a store that uses it does not open. The one exception is a list of keys with `x-akb-audience: internal`. In a kind of your own that extends none of these the names are free.
→ Rename the field while you still run 0.8.

**Some schemas are no longer accepted:** one with a space that no kind may live in or whose name is not lower-case letters only, such as `team2`, and one that lets entries rest on something that is gone. As in 0.8.1, a core audience cannot be made to read another one.
→ Follow the message, which names the place. A store that already has such a space opens with its old schema, but a later schema change is refused until that space is taken out. One that has such an audience opens too, is read as the core allows, and warns.

## Values and types

**What JSON cannot hold is refused.** `NaN`, a `Map`, a `Set` or `undefined` inside a list now gives `INVALID`. 0.8 stored `null` or `{}`. A date becomes text, and a field set to `undefined` is left out.
→ Convert such values before you write them. Entries that 0.8 stored that way stay as they are: look for empty values where you expected one.

**Types are narrower.** These may stop a type check:

| Where | Now |
| --- | --- |
| `status` in the result of `submit` | Any of `pending`, `published`, `rejected`, `stale`, `withdrawn`. A repeated call always could give them |
| Data of an entry whose kind is not known | `unknown` per field, no longer `any` |
| `BundleEntry.data` | JSON. A `Record<string, unknown>` needs a check first |
| Cells of a dump | Text, number or `null` |
| `unresolved` on an entry | `true`, no longer a list of names, since those may be hidden |
| `execute` of a tool | `result` is text or an object, and `detail` is JSON |
| `AkbError` | `detail` is JSON, in the constructor as well. A `Record<string, unknown>` needs a check first |

## Erasing and reports

**`forget` answers with an object.** `{ erased, still_in }` instead of a number. `still_in` names entries that still hold the erased name.
→ Read `.erased`.

**`forget(actor, space, undefined)` is refused.** It used to erase the whole space.
→ To erase the space, leave the third argument out.

**Only a person settles what a person reported.** That includes every report made by 0.8, whose log does not say who made it. An agent gets `DENIED`.
→ Close those on the review screen, or with `closeSignal` as a person.

**Ids of reports are longer and hold a dot,** and events about reports have no `object_id`.
→ Take ids from `worklist`, and do not read them from the log.

## What readers see

- **Who may read the past is decided today.** Once an entry is restricted, its earlier versions are too, in `at`, `known` and history.
- **An old name leads to its successor only for those who could once read the old entry.** For others it does not exist.
- **Names of hidden entries never show.** A fact with a hidden name reads `[unavailable …]` in raw text. When you edit such text, leave the mark where it is.
- **`main/key` always means the shared space** in the tools, on the command line, and in `check`, `read` and `write`. The library's `get` and `history` take the key alone and the space as an option, as before. `key` alone means the first of the caller's spaces that has it. A name and a `space` field that disagree are refused.
- **Entries carry `marks`,** such as `overdue` or `reported wrong`, also in lists and search results.
- **Search scores shift a little** in a store with history, since versions that ended no longer count.

→ If you compare whole answers in tests, expect to update them.

## Writing and importing

- **More waits for review.** A new entry in a nearer space that would cover one in `main` its author may not read waits for a person, and the answer does not say why.
- **An import that depends on something found nowhere is refused.** → Add the entry, or list the key under `package.needs`.
- **A package whose schema has the wrong shape is refused,** naming the file and the field. 0.8 imported its entries anyway.
- **`distinct_from` with a space in it** counts only for a change in that space.

## The log

The log now covers every field of a change, review, report and package. `akb verify` therefore finds more, and says under `written_with_less_in_the_log` how much 0.8 wrote with less. That is no damage. `verifyIntegrity()` still gives the list of problems, and `checkIntegrity()` gives all of it. The reason of an undo is no longer in the log, only its hash.

Some calls are slower than in 0.8.1, because reads carry warnings and the log covers more. Measured with 20,000 entries: `get` 0.006 ms (was 0.004), `list` 0.159 ms (0.084), `context` 0.322 ms (0.258), `verifyIntegrity` 342 ms (215), `verifyChanges` 0.77 ms (0.32), and 441 MB of memory (378). The worklist became faster: 38.7 ms the first time (496) and 0.56 ms after a change (5.69). The [README](../README.md#speed) has the whole table.

## Going back to 0.8

Checked with the npm packages 0.8.0 and 0.8.1 on SQLite. **Copy the store first,** the file together with its `-wal` file, or with `akb dump`, before 0.9 opens it.

| Store | Opens again in 0.8 |
| --- | --- |
| Made by 0.8, then used by 0.9 | Yes, unless its schema now uses `x-akb-relation` |
| Made by 0.9 with a schema of its own | Yes, unless that schema uses `x-akb-relation` |
| Made by 0.9 with the core schema alone | No: `INVALID_SCHEMA`. Its dump cannot be restored there either |

- 0.8 reads entries that use `depends_on` or `part_of`, but refuses to change one until the field is taken out. While such entries exist, it cannot change the schema either.
- When you return to 0.9, `checkIntegrity()` lists under `unvouched` what 0.8 did meanwhile and the log cannot tell from a change by hand, such as a report. That is no damage. It is no proof that there is none either: if in doubt, compare with your copy.
- If 0.9 was the first to write in a store that 0.8 created with the core schema alone, `verifyIntegrity` of 0.8 reports `schema 1` and 0.8 refuses its dump, until 0.8 publishes something there.
- 0.8 writes the reason of an undo into the log, where `forget` does not reach it.

## Known limits

- The words of an entry that was retired or hidden can still affect the scores of others for up to 60 seconds. The entry itself is gone from results at once.
- `forget` does not reach what reviewers wrote. A hash of the idempotency key stays too, or the key itself if its call also wrote something that stays. Put no personal data in either.
- Whoever may write in a space can find out that an exact name they guess is taken, even if they may not read the entry.
- The search for entries that read alike stops at 100,000 pairs of candidates. The worklist then says `may_compete_at_least`.
