// Typed queries. The type of a row is read from the SQL itself and the tables declared in ddl.ts, so a query that names a column
// that does not exist, or code that takes a number for a text, does not compile.
import type { JsonText, TableName, Tables } from "./ddl.ts";
import type { Row, Sql, SqlValue } from "./driver.ts";
import { readJson } from "./util.ts";

type Flat<T> = { [K in keyof T]: T[K] };
/** What a query that cannot be read gives: nothing can be done with it, and the editor shows why. */
export type SqlError<Why extends string> = { readonly [why in Why]: never };
type Word<S extends string> = S extends `${infer W} ${string}` ? W : S;
type Next<S extends string> = S extends `${string} ${infer R}` ? Word<R> : "";
type Keyword = "" | "WHERE" | "ORDER" | "LIMIT" | "ON" | "LEFT" | "CROSS" | "JOIN" | "GROUP";
type Nullable<T> = { [K in keyof T]: T[K] | null };

/** The tables of a FROM clause, by the name the query gives them. */
type Sources<S extends string, Maybe extends boolean = false> = S extends `${infer One} JOIN ${infer Rest}`
  ? Source<One, Maybe> & Sources<Rest, One extends `${string} LEFT` ? true : false> : Source<S, Maybe>;
type Source<S extends string, Maybe extends boolean> = Word<S> extends infer T extends TableName
  ? { [A in Next<S> extends Keyword ? T : Next<S>]: Maybe extends true ? Nullable<Tables[T]> : Tables[T] } : SqlError<`no table ${Word<S>}`>;

type Pick1<From, C extends string, As extends string> = C extends `${infer A}.${infer Name}`
  ? A extends keyof From ? Name extends keyof From[A] ? { [K in As]: From[A][Name] } : SqlError<`no column ${C}`> : SqlError<`no table called ${A}`>
  : { [A in keyof From]: [From[A]] extends [never] ? SqlError<A & string> : C extends keyof From[A] ? { [K in As]: From[A][C] } : SqlError<`no column ${C}`> }[keyof From];
type Last<C extends string> = C extends `${string}.${infer Name}` ? Name : C;
type Item<From, C extends string> = C extends "1" ? {} : C extends "*" ? [From[keyof From]] extends [never] ? From : From[keyof From] : C extends `${infer A}.*` ? A extends keyof From ? From[A] : SqlError<`no table called ${A}`>
  : C extends `${infer Name} AS ${infer As}` ? Pick1<From, Name, As> : Pick1<From, C, Last<C>>;
type Items<From, S extends string> = S extends `${infer C}, ${infer Rest}` ? Item<From, C> & Items<From, Rest> : Item<From, S>;
type Before<S extends string, Mark extends string> = S extends `${infer A}${Mark}${string}` ? A : S;
/** The rows a statement gives. Handles columns, aliases and joins; for anything computed, use `rows` and say what comes back. */
export type RowOf<Q extends string> = string extends Q ? Row
  : Q extends `SELECT DISTINCT ${infer C} FROM ${infer F}` ? Flat<Items<Sources<Before<F, " WHERE ">>, C>>
  : Q extends `SELECT ${infer C} FROM ${infer F}` ? Flat<Items<Sources<Before<F, " WHERE ">>, C>> : SqlError<"this gives no rows that can be typed; use rows">;

/** A database connection that knows the tables. The same object as the driver's, seen through types. */
export interface Db {
  all<const Q extends string>(sql: Q, params?: readonly SqlValue[]): Promise<RowOf<Q>[]>;
  script(sql: string): Promise<void>;
}
export const typed = (db: Sql) => db as Db;
/** For a query whose columns are computed. The caller says what each row holds. */
export const rows = <R extends Row>(db: Db, sql: string, params?: readonly SqlValue[]) => db.all(sql, params) as Promise<R[]>;

/** A row to insert: columns that may be null can be left out. */
export type NewRow<T extends TableName> = Flat<{ [C in keyof Tables[T] as null extends Tables[T][C] ? never : C]: Tables[T][C] } & { [C in keyof Tables[T] as null extends Tables[T][C] ? C : never]?: Tables[T][C] }>;
type Defaults = { akb_changeset: "erased"; akb_signal: "status" };
type Given<T extends TableName> = T extends keyof Defaults ? Omit<NewRow<T>, Defaults[T]> : NewRow<T>;
/** Inserts one row, every value beside the name of its column. */
export async function insert<T extends TableName>(db: Db, table: T, row: Given<T>, then = ""): Promise<void> {
  const given = Object.entries(row).filter(([, v]) => v !== undefined);
  await db.all<string>(`INSERT INTO ${table} (${given.map(([c]) => c).join(",")}) VALUES (${marks(given.length)})${then && ` ${then}`}`, given.map(([, v]) => v));
}
/** The highest number in a column, or 0 when there is none. */
export async function highest<T extends TableName>(db: Db, table: T, column: keyof Tables[T] & string, where = "1=1", params: readonly SqlValue[] = []): Promise<number> {
  return (await rows<{ n: number }>(db, `SELECT COALESCE(MAX(${column}),0) AS n FROM ${table} WHERE ${where}`, params))[0]!.n;
}
/** How many rows there are. Postgres sends counts as text. */
export async function tally<T extends TableName>(db: Db, table: T, where: string, params: readonly SqlValue[] = []): Promise<number> {
  return Number((await rows<{ n: number | string }>(db, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, params))[0]!.n);
}

export const marks = (n: number) => "?,".repeat(n).slice(0, -1);
/** A value as the JSON a column keeps. `text` is that JSON, when it has to be written in one certain way. */
export const stored = <T>(v: T, text: string = JSON.stringify(v)) => text as JsonText<T>;
export function parsed<T>(v: JsonText<T>): T { const held: unknown = readJson(v); return held as T; }
