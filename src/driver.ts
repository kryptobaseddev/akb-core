import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { DRIVER } from "./limits.ts";
import { AkbError, errorOf } from "./util.ts";

/** What a column can hold. JSON and times are text, flags are 0 or 1. */
export type SqlValue = string | number | null;
/** A row as a database gives it. Inside the library `typed` in sql.ts says what it holds. */
export type Row = Record<string, unknown>;
export interface Sql {
  all(sql: string, params?: SqlValue[]): Promise<Row[]>;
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
  /** A number that changes only when someone else commits. */
  others?(): number;
}

/** A write in the queue. `run` gives back how to tell its caller, once the commit that holds it is done. */
type Work = { run(s: Sql): Promise<() => void>; fail(e: unknown): void };
/**
 * Writes that wait for each other share one commit, and with it one trip to the disk. Each runs in a savepoint, so one that fails
 * takes nothing else down, and none is reported done before the commit that holds it.
 */
function together(run: (work: (s: Sql) => Promise<void>) => Promise<void>, alive: () => boolean) {
  const queue: Work[] = [];
  let busy = false;
  const drain = async () => {
    while (queue.length) {
      const tell: (() => void)[] = [];
      let taken: Work[] = [];
      try {
        await run(async (s) => {
          const start = Date.now();
          taken = queue.splice(0, DRIVER.together);
          const alone = taken.length === 1;
          for (const [i, w] of taken.entries()) {
            // Nobody waits long for the ones behind them.
            if (i && Date.now() - start > DRIVER.gather) { queue.unshift(...taken.splice(i)); break; }
            if (alone) { tell.push(await w.run(s)); break; }
            await s.all("SAVEPOINT akb_one");
            try { tell.push(await w.run(s)); }
            catch (e) {
              // Some failures, such as a full disk, end the whole transaction.
              if (!alive()) throw e;
              await s.all("ROLLBACK TO SAVEPOINT akb_one");
              tell.push(() => w.fail(e));
            }
            await s.all("RELEASE SAVEPOINT akb_one");
          }
        });
        for (const done of tell) done();
      } catch (e) {
        // Never got its turn: the first in line hears why, and the next one tries again.
        for (const w of taken.length ? taken : queue.splice(0, 1)) w.fail(e);
      }
    }
    busy = false;
  };
  return <T>(fn: (s: Sql) => Promise<T>): Promise<T> => new Promise((done, fail) => {
    queue.push({ run: async (s) => { const v = await fn(s); return () => done(v); }, fail });
    if (!busy) { busy = true; void drain(); }
  });
}

/** One connection shared by async callers, so whole transactions take turns. */
function turnstile() {
  let last: Promise<void> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = last.then(fn, fn);
    last = run.then(() => {}, () => {});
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
 * `readOnly` opens an existing store and sees other writers' commits, including the WAL.
 * `shipped` opens a finished copy that nobody writes, such as one deployed with a website, even from a read-only folder.
 */
export function sqlite(path: string, opts: { shipped?: boolean; readOnly?: boolean } = {}): Driver {
  // Immutable SQLite ignores recovery files. Only a closed, self-contained copy is safe here.
  if (opts.shipped) {
    const file = realpathSync(path);
    if (["-wal", "-shm", "-journal"].some(s => existsSync(file + s)))
      throw new AkbError("BUSY", "unfinished SQLite copy, use readOnly for a live store");
  }
  // Loaded on use, so the package also works where only another driver is available.
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const at = opts.shipped ? new URL(`${pathToFileURL(path).href}?immutable=1`) : path;
  const readOnly = !!(opts.shipped || opts.readOnly);
  const db: DatabaseSync = new DatabaseSync(at, { readOnly });
  return onSqlite({ path, readonly: readOnly,
    exec: (q) => db.exec(q), close: () => db.close(), busy: () => db.isTransaction,
    prepare: (q) => { const s = db.prepare(q); return (p) => s.all(...p); },
  });
}
type BetterSqlite3 = { readonly name: string; readonly readonly: boolean; exec(q: string): void; close(): void; readonly inTransaction: boolean; prepare(q: string): { reader: boolean; all(...p: SqlValue[]): unknown[]; run(...p: SqlValue[]): void } };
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
/** Room for our own commits beside the count of others', both in one number. */
const COUNTED = 2 ** 32;
type Run = (params: readonly SqlValue[]) => Row[];
function onSqlite(db: { path: string; readonly: boolean; exec(q: string): void; close(): void; busy(): boolean; prepare(q: string): Run }): Driver {
  // SQLite's own wait would hold up the whole program. Ours does not.
  db.exec("PRAGMA busy_timeout=0;");
  const turn = turnstile(), writer = writerOf(db.path), ready = new Map<string, Run>();
  let commits = 0;
  // Compiling a statement costs more than running most of ours, so each text is compiled once.
  const prepare = (q: string) => {
    let s = ready.get(q);
    if (!s) { if (ready.size >= DRIVER.statements) ready.clear(); ready.set(q, s = db.prepare(q)); }
    return s;
  };
  const sql: Sql = { all: async (q, p = []) => prepare(q)(p), script: async (q) => { db.exec(q); } };
  let set = db.readonly;
  const setup = () => { if (!set) { db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA cache_size=-16384;"); set = true; } };
  const commitsElsewhere = db.prepare("PRAGMA data_version"), others = () => Number(commitsElsewhere([])[0]!.data_version);
  /** Another program may hold the lock. The wait for it falls between turns, so reads and the rest of this program carry on. */
  const tx = async <T>(begin: string, fn: (s: Sql) => Promise<T>, wrote = 0): Promise<T> => {
    for (let i = 0, start = Date.now(); ; i++) {
      const done = await turn(async () => {
        try { setup(); db.exec(begin); }
        catch (e) { if (db.busy()) db.exec("ROLLBACK"); if (/locked|busy/i.test(errorOf(e).message)) return; throw e; }
        try { const value = await fn(sql); db.exec("COMMIT"); commits += wrote; return { value }; }
        catch (e) { if (db.busy()) db.exec("ROLLBACK"); throw e; }
      });
      if (done) return done.value;
      if (Date.now() - start > DRIVER.patience) throw new AkbError("BUSY", "another process kept the database locked; try again");
      await pause(Math.min((i + 1) * DRIVER.pause, DRIVER.longestPause));
    }
  };
  const write = together((work) => writer(() => tx("BEGIN IMMEDIATE", work, 1)), db.busy);
  return {
    dialect: "sqlite", readonly: db.readonly,
    write: async (fn) => { if (db.readonly) throw new AkbError("DENIED", "this copy is read-only"); return write(fn); },
    // A transaction takes its place at its first read, so that belongs to what is tried again.
    read: (fn) => tx("BEGIN; SELECT 1 FROM sqlite_master LIMIT 1;", fn),
    scrub: async () => {
      const once = () => turn(async () => { try { return db.prepare("PRAGMA wal_checkpoint(TRUNCATE)")([])[0]?.busy === 0; } catch { return false; } });
      for (let i = 0; i < DRIVER.scrubs; i++) { if (await writer(once)) return true; await pause(DRIVER.scrubPause); }
      return false;
    },
    close: () => turn(async () => { ready.clear(); db.close(); }),
    // SQLite counts commits by other connections; ours are counted here.
    version: () => others() * COUNTED + commits,
    others,
  };
}

const numbers = new Map<string, string>();
const numbered = (q: string) => { let s = numbers.get(q); if (!s) { let i = 0; if (numbers.size >= DRIVER.statements) numbers.clear(); numbers.set(q, s = q.replace(/\?/g, () => `$${++i}`)); } return s; };
type PgClient = { query(q: string, p?: SqlValue[]): Promise<{ rows: Row[] }>; release(): void };
type PgPool = { connect(): Promise<PgClient>; end(): Promise<void> };

/** Any Postgres through a node-postgres Pool: Neon, RDS, Supabase or self-hosted. */
export function postgres(pool: PgPool): Driver {
  const tx = async <T>(begin: string, lock: boolean, fn: (s: Sql) => Promise<T>) => {
    const c = await pool.connect();
    try {
      await c.query(begin);
      // One writer at a time, the same rule SQLite has. Works behind transaction poolers.
      if (lock) await c.query("SELECT pg_advisory_xact_lock($1)", [DRIVER.lock]);
      const r = await fn({ all: async (q, p = []) => (await c.query(numbered(q), p)).rows, script: async (q) => { await c.query(q); } });
      await c.query("COMMIT");
      return r;
    } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
    finally { c.release(); }
  };
  return {
    dialect: "postgres",
    write: together((work) => tx("BEGIN", true, work), () => true),
    read: (fn) => tx("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", false, fn),
    close: () => pool.end(),
  };
}
