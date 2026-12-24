import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { AkbError } from "./util.ts";

export type Row = Record<string, any>;
export interface Sql {
  all(sql: string, params?: unknown[]): Promise<Row[]>;
  /** Several statements at once, inside the same transaction. */
  script(sql: string): Promise<void>;
}
/** A storage driver. `write` must be exclusive and atomic; `read` must see one consistent snapshot. */
export interface Driver {
  dialect: "sqlite" | "postgres";
  write<T>(fn: (db: Sql) => Promise<T>): Promise<T>;
  read<T>(fn: (db: Sql) => Promise<T>): Promise<T>;
  /** Pushes erased text out of side files. False when another reader still holds them. */
  scrub?(): Promise<boolean>;
  readonly?: boolean;
  close(): Promise<void>;
  /** A number that changes whenever anyone commits, if the database can tell without a query. Lets reads skip the database. */
  version?(): number;
}

/** One connection shared by async callers, so whole transactions take turns. */
function turnstile() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = last.then(fn, fn);
    last = run.catch(() => {});
    return run;
  };
}

// A write holds its lock across awaits. A second connection in this process that waited for that lock would block
// the very thread that must release it, so writers of one file take turns here first.
const writers = new Map<string, ReturnType<typeof turnstile>>();
const writerOf = (path: string) => {
  if (!path || path === ":memory:" || path.startsWith("file:")) return turnstile();
  // The file may not exist yet, but its folder does.
  const dir = dirname(resolve(path)), p = existsSync(path) ? realpathSync(path) : join(existsSync(dir) ? realpathSync(dir) : dir, basename(path));
  if (!writers.has(p)) writers.set(p, turnstile());
  return writers.get(p)!;
};
const pause = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });

/**
 * SQLite through Node's built-in module: one file, nothing to install.
 * `shipped` opens a finished copy that nobody writes, such as one deployed with a website, even from a read-only folder.
 */
export function sqlite(path: string, opts: { shipped?: boolean } = {}): Driver {
  // Loaded on use, so the package also works where only another driver is available.
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const at = opts.shipped ? new URL(`${pathToFileURL(path).href}?immutable=1`) : path;
  const db: DatabaseSync = opts.shipped ? new DatabaseSync(at, { readOnly: true }) : new DatabaseSync(at);
  return onSqlite({ path, readonly: opts.shipped ?? false,
    exec: (q) => db.exec(q), close: () => db.close(), busy: () => db.isTransaction,
    prepare: (q) => { const s = db.prepare(q); return (p) => s.all(...(p as any[])) as Row[]; },
  });
}
type BetterSqlite3 = { readonly name: string; readonly readonly: boolean; exec(q: string): unknown; close(): unknown; readonly inTransaction: boolean; prepare(q: string): { reader: boolean; all(...p: any[]): unknown[]; run(...p: any[]): unknown } };
/**
 * A better-sqlite3 connection. Give AKB one of its own: its transactions span awaits, so other queries on it would land inside them.
 * Give it its own file as well if this process writes to SQLite elsewhere. Such a write blocks the thread while it waits for the lock,
 * and the AKB transaction that holds the lock then cannot finish.
 */
export function betterSqlite3(db: BetterSqlite3): Driver {
  return onSqlite({ path: db.name, readonly: db.readonly,
    exec: (q) => db.exec(q), close: () => db.close(), busy: () => db.inTransaction,
    prepare: (q) => { const s = db.prepare(q); return s.reader ? (p) => s.all(...p) as Row[] : (p) => { s.run(...p); return []; }; },
  });
}
type Run = (params: unknown[]) => Row[];
function onSqlite(db: { path: string; readonly: boolean; exec(q: string): unknown; close(): unknown; busy(): boolean; prepare(q: string): Run }): Driver {
  db.exec("PRAGMA busy_timeout=200;");
  const turn = turnstile(), writer = writerOf(db.path), ready = new Map<string, Run>();
  let commits = 0;
  // Compiling a statement costs more than running most of ours, so each text is compiled once.
  const prepare = (q: string) => {
    let s = ready.get(q);
    if (!s) { if (ready.size >= 500) ready.clear(); ready.set(q, s = db.prepare(q)); }
    return s;
  };
  const sql: Sql = { all: async (q, p = []) => prepare(q)(p), script: async (q) => { db.exec(q); } };
  /** Another process may hold the lock. Waiting here leaves this process free to do other work. */
  const patient = async (q: string) => {
    for (let i = 0; ; i++) {
      try { return db.exec(q); }
      catch (e) { if (!/locked|busy/i.test((e as Error).message)) throw e; if (i >= 60) throw new AkbError("BUSY", "another process kept the database locked; try again"); await pause(20 + i); }
    }
  };
  let set = db.readonly;
  const setup = async () => { if (!set) { await patient("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA cache_size=-16384;"); set = true; } };
  const others = db.prepare("PRAGMA data_version");
  const tx = <T>(begin: string, fn: (s: Sql) => Promise<T>, wrote = 0) => turn(async () => {
    await setup();
    await patient(begin);
    try { const r = await fn(sql); db.exec("COMMIT"); commits += wrote; return r; }
    catch (e) { if (db.busy()) db.exec("ROLLBACK"); throw e; }
  });
  return {
    dialect: "sqlite", readonly: db.readonly,
    write: async (fn) => { if (db.readonly) throw new AkbError("DENIED", "this copy is read-only"); return writer(() => tx("BEGIN IMMEDIATE", fn, 1)); },
    read: (fn) => tx("BEGIN", fn),
    scrub: async () => {
      const once = () => turn(async () => { try { return db.prepare("PRAGMA wal_checkpoint(TRUNCATE)")([])[0]?.busy === 0; } catch { return false; } });
      for (let i = 0; i < 20; i++) { if (await writer(once)) return true; await pause(50); }
      return false;
    },
    close: () => turn(async () => { ready.clear(); db.close(); }),
    // SQLite counts commits by other connections; ours are counted here.
    version: () => others([])[0]!.data_version * 2 ** 32 + commits,
  };
}

const numbers = new Map<string, string>();
const numbered = (q: string) => { let s = numbers.get(q); if (!s) { let i = 0; if (numbers.size >= 500) numbers.clear(); numbers.set(q, s = q.replace(/\?/g, () => `$${++i}`)); } return s; };
type PgClient = { query(q: string, p?: unknown[]): Promise<{ rows: Row[] }>; release(): void };
type PgPool = { connect(): Promise<PgClient>; end(): Promise<void> };

/** Any Postgres through a node-postgres Pool: Neon, RDS, Supabase or self-hosted. */
export function postgres(pool: PgPool): Driver {
  const tx = async <T>(begin: string, lock: boolean, fn: (s: Sql) => Promise<T>) => {
    const c = await pool.connect();
    try {
      await c.query(begin);
      // One writer at a time, the same rule SQLite has. Works behind transaction poolers.
      if (lock) await c.query("SELECT pg_advisory_xact_lock(4150322)");
      const r = await fn({ all: async (q, p = []) => (await c.query(numbered(q), p)).rows, script: async (q) => { await c.query(q); } });
      await c.query("COMMIT");
      return r;
    } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
    finally { c.release(); }
  };
  return {
    dialect: "postgres",
    write: (fn) => tx("BEGIN", true, fn),
    read: (fn) => tx("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", false, fn),
    close: () => pool.end(),
  };
}
