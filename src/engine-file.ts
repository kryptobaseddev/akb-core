// Published as one bundled file, for a host whose own dependencies conflict with the package's. The library never imports it:
// the bundle has its own AkbError and Akb, so check errors by code and keep a store with the copy that opened it.
export { Akb, type Actor, type Entry, type Evidence, type Op, type OpenOptions, type SearchHit, type Submission, type SubmitResult } from "./engine.ts";
export { sqlite, type Driver } from "./driver.ts";
export { defineSchema, type SchemaFile } from "./schema.ts";
export { importRecords, type MigrationReceipt, type MigrationRecord } from "./migration.ts";
export { AkbError, type ErrorCode } from "./util.ts";
export type { Kinds as CoreKinds } from "./core-types.ts";
