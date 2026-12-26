import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createFileSystemLayer } from "typescript/fs";
import { API } from "typescript/sync";
import { SyntaxKind, isAsExpression, isCallExpression, isConstructorDeclaration, isFunctionDeclaration, isMethodDeclaration, isPropertyDeclaration, isVariableDeclaration, type Node } from "typescript/ast";
import { NAMES, declared } from "../src/ddl.ts";
import { Akb } from "../src/index.ts";
import { DRIVERS } from "./drivers.ts";

/**
 * Where src says something about a type that the compiler does not prove, how often, and why. `unknown` is data nobody has checked
 * yet; `any` is what a library gives; a `claim` is a cast, a type guard, an overload,
 * a check of Zod's that only the types know of, or a comment that silences the compiler. The numbers are exact: one more or one less fails.
 * It finds mistakes. Someone who wants to get around it can.
 */
const ALLOWED: [file: string, what: Found["what"], code: string, times: number, why: string][] = [
  ["agent.ts", "unknown", "e: unknown", 3, "what is thrown can be anything; errorOf or instanceof looks at it"],
  ["agent.ts", "claim", "d is Json & Memory", 1, "it has the texts that tell the kinds of memory apart; the schema of that kind checks the rest"],
  ["cli.ts", "claim", "req as AsyncIterable<Buffer>", 1, "Node types a stream's parts as any; without setEncoding they are buffers"],
  ["cli.ts", "unknown", "e: unknown", 1, "what is thrown can be anything; errorOf or instanceof looks at it"],
  ["driver.ts", "unknown", "Row = Record<string, unknown>", 1, "a database may hold anything; sql.ts says what a query gives"],
  ["driver.ts", "unknown", "fail(e: unknown)", 1, "what is thrown can be anything; errorOf or instanceof looks at it"],
  ["driver.ts", "unknown", "unknown[]; run(", 1, "how better-sqlite3 types its rows, so that a connection of it fits"],
  ["driver.ts", "claim", "s.all(...p) as Row[]", 1, "better-sqlite3 gives objects unless told otherwise with raw or pluck, which nothing here does; looking at every row would cost each read"],
  ["engine.ts", "unknown", "Loose = { [field: string]: unknown }", 1, "data as a caller sends it; submit checks it against its schema"],
  ["engine.ts", "claim", "ops as ContentOp[]", 1, "the kinds of a program exist only in its types; what is stored was checked against the schema"],
  ["engine.ts", "claim", "ops as Op<K>[]", 1, "the same the other way: stored changes, as the kinds the program named when it opened the store"],
  ["engine.ts", "unknown", "assertActor(a: unknown)", 1, "the host's login code gives it, and this is its check"],
  ["engine.ts", "claim", "asserts a is Actor", 1, "the function reads every field of a caller before it says so"],
  ["engine.ts", "unknown", "[F in keyof Actor]?: unknown", 1, "the fields of a caller before they are checked, on the next lines"],
  ["engine.ts", "unknown", "(l: unknown)", 1, "the lists of a caller, checked right there"],
  ["engine.ts", "any", "Array.isArray(l)", 1, "every item is held as unknown and checked right there"],
  ["engine.ts", "unknown", "(s: unknown)", 1, "the items of those lists, checked right there"],
  ["engine.ts", "claim", "as Promise<Entry<K[N]> | null>", 1, "what a kind holds exists only in the program's types. Nothing compares those with the store, nor the kind asked for with the one that comes back, so this can be wrong"],
  ["engine.ts", "unknown", "cell = (v: unknown)", 1, "a dump can come from any file; this is its check"],
  ["eval.ts", "any", "Array.isArray(given)", 1, "the shape checks the list in the same line"],
  ["eval.ts", "unknown", "given: unknown", 1, "a file of test questions, checked in the same line"],
  ["kernel.ts", "claim", "x is WebAssembly.Exports & Exports", 1, "looks for each function before it says so; WebAssembly has no types to compare"],
  ["open.ts", "unknown", "e: unknown", 1, "what is thrown can be anything; errorOf or instanceof looks at it"],
  ["review.ts", "claim", "null as Evidence[] | null", 1, "only widens null, for the type of the object it is in"],
  ["review.ts", "claim", "e as Error", 2, "a caught error on its way to the host's onError"],
  ["review.ts", "unknown", "body: unknown", 2, "the body of a request, checked where it is used"],
  ["review.ts", "any", "body = raw === undefined ? undefined : JSON.parse(raw)", 1, "the body of a request, held as unknown"],
  ["schema.ts", "claim", "word is V", 1, "it compares the word with every item of the list"],
  ["schema.ts", "claim", "v is Json ", 1, "an object of JSON that is no list is what Json means"],
  ["schema.ts", "claim", "v is JsonValue", 1, "every value inside is looked at, and what JSON has no word for, such as NaN or a Map, is refused"],
  ["schema.ts", "unknown", "(v: unknown): v is JsonValue", 1, "the check of whatever claims to be JSON"],
  ["schema.ts", "unknown", "z.unknown().refine(isJsonValue", 1, "where that check begins"],
  ["schema.ts", "unknown", "given: unknown", 1, "the one check of what comes from outside, by its shape"],
  ["schema.ts", "unknown", "(text: string): unknown", 1, "a parsed file, for `checked`"],
  ["schema.ts", "any", "parse(text)", 1, "the YAML library gives any; held as unknown at once"],
  ["schema.ts", "any", "Object.create(null)", 1, "an empty object without a prototype, filled in the same line"],
  ["sql.ts", "claim", "db as Db", 1, "the same connection: Db reads the type of a row from the SQL, and the test below compares the names and types of the columns with every database"],
  ["sql.ts", "claim", "as Promise<R[]>", 1, "for computed columns, whose types SQL does not say; looking at every row would cost each read"],
  ["sql.ts", "claim", "text as JsonText<T>", 1, "text that JSON.stringify or canonical just made of a T"],
  ["sql.ts", "unknown", "held: unknown", 1, "JSON from a column, given its type in the same line"],
  ["sql.ts", "claim", "held as T", 1, "only `stored` writes such a column. What anyone else put there is not looked at when it is read: verifyIntegrity finds it, but not in the columns test/recheck.test.ts lists"],
  ["tools.ts", "unknown", "args: unknown", 2, "what a model sends, checked against the tool's shape"],
  ["tools.ts", "any", "Array.isArray(given)", 1, "the shape checks the list in the same line"],
  ["tools.ts", "unknown", "given: unknown", 1, "a file of changes, checked in the same line"],
  ["bundle.ts", "unknown", "(v: unknown) => unknown", 2, "what a person wrote in a file, read by its meaning and then checked by a shape"],
  ["bundle.ts", "unknown", "one: (v: unknown)", 1, "the same: which single values count as a tag"],
  ["view.ts", "claim", "export function mapStrings(v", 2, "an object comes back as an object, and anything else as JSON"],
  ["util.ts", "any", "JSON.parse(text)", 1, "JSON text can give nothing but JSON, which is what the function says"],
  ["util.ts", "unknown", "e: unknown", 1, "what is thrown can be anything; errorOf or instanceof looks at it"],
  ["util.ts", "claim", "as (keyof T & string)[]", 1, "used on objects written out in the code, whose types list every field"],
  ["util.ts", "unknown", "unknown[] | undefined", 1, "the items are given as unknown, so whoever takes them has to check them"],
  ["util.ts", "any", "Array.isArray(v)", 1, "the library types say any; given as unknown at once"],
  ["util.ts", "unknown", "[string, unknown][]", 1, "the fields are given as unknown, so whoever takes them has to check them"],
  ["util.ts", "any", "Object.entries(v)", 1, "the library types say any; given as unknown at once"],
  ["util.ts", "any", "Object.getPrototypeOf(", 2, "the library types say any; only compared with null"],
  ["util.ts", "unknown", "v: unknown", 2, "whatever a program passes, made into plain JSON"],
  ["util.ts", "unknown", "what: unknown", 1, "the value a refusal names; only its type and text are used"],
  ["util.ts", "unknown", "x: unknown", 1, "each value inside, made into plain JSON or refused"],
  ["util.ts", "any", "x.toJSON(at)", 1, "what an object says it is as JSON; made into plain JSON like the rest"],
  ["util.ts", "claim", "export function tidy(v", 2, "a text comes back as a text, and anything else as JSON"],
];

/** How often each file says with `!` that something is there. A number here may only go down: a check, `must` or a better type takes the place of one. */
const SURE: Record<string, number> = {
  "agent.ts": 17, "brief.ts": 2, "bundle.ts": 7, "cli.ts": 4, "driver.ts": 2, "engine.ts": 1, "eval.ts": 4, "kernel.ts": 2, "names.ts": 1,
  "public.ts": 2, "review.ts": 2, "schema.ts": 3, "sql.ts": 2, "tools.ts": 1, "triggers.ts": 7, "util.ts": 1,
};

const SRC = fileURLToPath(new URL("../src/", import.meta.url)), api = new API();
after(() => api.close());
type Found = { file: string; what: "any" | "unknown" | "claim" | "!"; line: string; at: number; place: string };
/** Asks the compiler what every expression in these files really is, so another name for `any`, or a library that gives it, counts too. */
function loose(names: string[], made: [name: string, code: string][] = []): Found[] {
  const snapshot = api.createSnapshot({ openFiles: [SRC + names[0]], ...(made.length ? { fileSystem: createFileSystemLayer(made.map(([n, code]) => [SRC + n, code] as const)) } : {}) });
  const { program, checker } = snapshot.getProjects()[0]!, out: Found[] = [], named = new Map<number, string>();
  for (const name of names) {
    const file = program.getSourceFile(SRC + name)!, code = file.text, nodes: Node[] = [], parents: number[] = [];
    const walk = (node: Node, parent: number): void => { const me = nodes.push(node) - 1; parents.push(parent); node.forEachChild((n) => { walk(n, me); }); };
    walk(file, -1);
    const types = checker.getTypeAtLocation(nodes);
    const nameOf = (i: number) => { const type = types[i]!; let name = named.get(type.id); if (name === undefined) named.set(type.id, name = checker.typeToString(type)); return name; };
    const isAny = (i: number) => i >= 0 && !!(types[i]!.flags & 1) && !types[i]!.isErrorType() && nodes[i]!.getText(file) !== "const";
    const add = (what: Found["what"], start: number) => { const from = code.lastIndexOf("\n", start - 1) + 1, end = code.indexOf("\n", start); out.push({ file: name, what, line: code.slice(from, end < 0 ? undefined : end), at: start - from, place: `${name}:${code.slice(0, start).split("\n").length}` }); };
    for (const [i, node] of nodes.entries()) {
      const start = node.getStart(file);
      if (isAny(i)) { if (!isAny(parents[i]!)) add("any", start); }
      else if (node.kind === SyntaxKind.CallExpression || node.kind === SyntaxKind.NewExpression) {
        const said = nameOf(i);
        if (/\bany\b|\bZodAny\b/.test(said)) add("any", start);
        else if (said === "ZodUnknown" || (node.kind === SyntaxKind.NewExpression && /\bunknown\b/.test(said))) add("unknown", start);
        else if (said.startsWith("ZodCustom<")) add("claim", start);
      }
      // Array.isArray makes a list of any out of a value nobody knows.
      if (isCallExpression(node) && node.expression.getText(file) === "Array.isArray" && node.arguments[0] && /\b(unknown|object)\b|\{\}/.test(checker.typeToString(checker.getTypeAtLocation(node.arguments[0])!))) add("any", start);
      if (node.kind === SyntaxKind.UnknownKeyword) add("unknown", start);
      if (isAsExpression(node) && node.type.getText(file) !== "const") add("claim", node.type.getStart(file));
      if ((isFunctionDeclaration(node) || isMethodDeclaration(node) || isConstructorDeclaration(node)) && !node.body) add("claim", start);
      if (node.kind === SyntaxKind.NonNullExpression || ((isPropertyDeclaration(node) || isVariableDeclaration(node)) && /^\S+!:/.test(code.slice(start)))) add("!", node.end - 1);
      if ([SyntaxKind.TypeAssertionExpression, SyntaxKind.TypePredicate, SyntaxKind.DeclareKeyword].includes(node.kind)) add("claim", start);
    }
    for (const m of code.matchAll(/@ts-(ignore|expect-error|nocheck)/g)) add("claim", m.index);
  }
  snapshot.dispose();
  return out;
}

test("the check of types sees through what a reader would miss", () => {
  const sees = (code: string) => loose(["guard-case.ts"], [["guard-case.ts", code]]).map((f) => f.what).sort();
  assert.deepEqual(sees('export const b = "any" + "unknown", e = /any/; // any, unknown, as T'), []);
  assert.deepEqual(sees("export let a: any;"), ["any"]);
  assert.deepEqual(sees("export const read = <T>(given: unknown) => given as T;"), ["claim", "unknown"]);
  assert.deepEqual(sees('import { any as loose } from "zod"; export const shape = loose();'), ["any"]);
  assert.deepEqual(sees('import { z } from "zod"; export const shape = z . unknown();'), ["unknown"]);
  assert.deepEqual(sees("export function read(s: string) { return JSON.parse(s).x; }"), ["any"]);
  assert.deepEqual(sees("export const list = {} as object as number[];"), ["claim", "claim"]);
  assert.deepEqual(sees("export const isText = (x: object): x is string[] => true;"), ["claim"]);
  assert.deepEqual(sees("export const later = (r: Response) => { const got = r.json(); return got; };"), ["any"]);
  for (const quiet of ["// @ts-ignore\nexport const n: number = 1;", "export const n: number = /* @ts-expect-error */ 1;", "export const n = 1; // @ts-ignore", "// @ts-nocheck\nexport const n = 1;"]) assert.deepEqual(sees(quiet), ["claim"], quiet);
  assert.deepEqual(sees('import { z } from "zod"; export const shape = z.custom<string>();'), ["claim"]);
  assert.deepEqual(sees("export const held = new Map();"), ["any"]);
  assert.deepEqual(sees("export const held = new Set();"), ["unknown"]);
  assert.deepEqual(sees('export const held = new Map<string, number>(), names: Set<string> = new Set(), more = new Set(["a"]);'), []);
  assert.deepEqual(sees("export const first = (v: object) => { if (!Array.isArray(v)) return 0; const list: number[] = v; return list.length; };"), ["any"]);
  assert.deepEqual(sees("export class A { b(x: string): string; b(x: number): number; b(x: string | number) { return x; } }"), ["claim", "claim"]);
  assert.deepEqual(sees("export class A { b!: string; c(x?: string) { return x!; } d(x: boolean) { return !x && x !== true; } }"), ["!", "!"]);
  for (const name of ["deep/er/guard-case.ts", "guard-case.mts", "guard-case.cts", "guard-case.d.ts"]) assert.deepEqual(loose([name], [[name, "export declare const a: any;"]]).map((f) => f.what).sort(), ["any", "claim"], name);
});

test("nothing in src is any, unchecked or claimed beyond the places listed here", () => {
  const seen = ALLOWED.map(() => 0), wrong: string[] = [];
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).map((n) => n.replaceAll("\\", "/")).filter((n) => /\.[mc]?ts$/.test(n)), sure = new Map<string, number>();
  for (const f of loose(files)) {
    if (f.what === "!") { sure.set(f.file, (sure.get(f.file) ?? 0) + 1); continue; }
    const i = ALLOWED.findIndex(([file, what, part]) => { for (let from = f.line.indexOf(part); from >= 0; from = f.line.indexOf(part, from + 1)) if (file === f.file && what === f.what && from <= f.at && f.at < from + part.length) return true; return false; });
    if (i < 0) wrong.push(`${f.place} ${f.what}: ${f.line.trim().slice(0, 60)} … ${f.line.slice(f.at - 50, f.at + 50)}`); else seen[i]!++;
  }
  assert.deepEqual(Object.fromEntries([...sure].sort()), SURE, "more of them: check that it is there instead. Fewer: write the lower number here");
  assert.deepEqual(wrong, [], "give it its type, or check it where it arrives; if neither can be done, list it with the reason");
  assert.deepEqual(ALLOWED.flatMap(([file, , code, times], i) => seen[i] === times ? [] : [`${file}: ${code} is there ${seen[i]} times, not ${times}`]), []);
  for (const [file, , code, , why] of ALLOWED) assert.ok(why.length > 20, `${file}: ${code} needs a reason`);
});

for (const [name, make] of Object.entries(DRIVERS)) describe(name, () => {
  test("the tables have exactly the columns ddl.ts declares, in that order and of those types", async () => {
    const driver = await make(), kb = await Akb.open(driver), real = new Map<string, string[]>();
    const rows = await driver.read((db) => db.all(driver.dialect === "sqlite"
      ? "SELECT m.name AS t, c.name AS c, c.type AS type, (c.\"notnull\"=1 OR c.pk>0) AS needed FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type='table' AND m.name LIKE 'akb%' ORDER BY m.name, c.cid"
      : "SELECT c.relname AS t, a.attname AS c, upper(format_type(a.atttypid, a.atttypmod)) AS type, a.attnotnull AS needed FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.relkind='r' AND c.relname LIKE 'akb%' AND pg_table_is_visible(c.oid) AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname, a.attnum"));
    for (const r of rows) real.set(String(r.t), [...real.get(String(r.t)) ?? [], `${r.c} ${r.type}${r.needed ? "" : " or null"}`]);
    assert.deepEqual(Object.fromEntries(real), Object.fromEntries(NAMES.map((t) => [t, declared(t).map(([name, sql]) => `${name} ${sql.split(" ")[0]!.replace("TIME", "TEXT")}${/NOT NULL|PRIMARY KEY/.test(sql) ? "" : " or null"}`)])));
    await kb.close();
  });
});
