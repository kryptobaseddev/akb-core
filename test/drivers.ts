import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import Database from "better-sqlite3";
import pg from "pg";
import { betterSqlite3, postgres, sqlite, type Driver } from "../src/driver.ts";

const made: string[] = [];
process.on("exit", () => { for (const d of made) try { rmSync(d, { recursive: true, force: true }); } catch { /* still open on Windows */ } });
export const tmp = () => { const d = mkdtempSync(join(tmpdir(), "akb-")); made.push(d); return d; };
/** PGlite is Postgres compiled to WebAssembly; wrapped here to look like a one-connection pool. */
async function pglite(): Promise<Driver> {
  const db = new PGlite();
  await db.waitReady;
  let busy: Promise<void> = Promise.resolve();
  return postgres({
    async connect() { const before = busy; let free!: () => void; busy = new Promise((r) => { free = r; }); await before; return { query: async (q, p) => p?.length ? db.query(q, [...p]) as any : ((await db.exec(q)).at(-1) ?? { rows: [] }) as any, release: free }; },
    end: () => db.close(),
  });
}
let n = 0;
async function server(url: string): Promise<Driver> {
  const admin = new pg.Client({ connectionString: url }), name = `akb_t${process.pid}_${n++}`;
  await admin.connect(); await admin.query(`CREATE DATABASE ${name}`); await admin.end();
  const u = new URL(url); u.pathname = `/${name}`;
  return postgres(new pg.Pool({ connectionString: u.href, max: 6 }) as any);
}
export const DRIVERS: Record<string, () => Promise<Driver>> = {
  sqlite: async () => sqlite(join(tmp(), "kb.db")),
  "better-sqlite3": async () => betterSqlite3(new Database(join(tmp(), "kb.db"))),
  "postgres-embedded": pglite,
  ...(process.env.TEST_POSTGRES ? { "postgres-server": () => server(process.env.TEST_POSTGRES!) } : {}),
};
