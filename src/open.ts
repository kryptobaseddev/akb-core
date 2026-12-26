import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { importBundle, readBundle, type Bundle, type ImportPlan } from "./bundle.ts";
import { postgres, sqlite, type Driver } from "./driver.ts";
import { Akb, type Actor, type OpenOptions } from "./engine.ts";
import { BUNDLE_FORMAT, MAIN, type Status } from "./names.ts";
import { SchemaFile, checked, parseSchema, readYaml, type Json } from "./schema.ts";
import type { Kinds as CoreKinds } from "./core-types.ts";
import { AkbError, canonical } from "./util.ts";

export type AkbConfig = Omit<OpenOptions, "schema" | "migrate"> & {
  /** A SQLite path, a postgres:// address, or a driver. Default: AKB_DB, then akb.db. */
  db?: string | Driver;
  /** The project's schema, or the path of its YAML file. Default: akb.schema.yaml when it exists. */
  schema?: SchemaFile | string;
  /** Knowledge sets to keep installed: folders, bundle files, npm packages or bundles. Their kinds join the schema. */
  sets?: (string | Bundle)[];
  /** Told what each set changed, including entries kept because this project edited them. */
  onSet?(name: string, plan: ImportPlan, status: Status | "unchanged"): void;
};

export async function connect(db: string | Driver = process.env.AKB_DB ?? "akb.db"): Promise<Driver> {
  if (typeof db !== "string") return db;
  if (!/^postgres(ql)?:/.test(db)) return sqlite(db);
  const pg = await import("pg").catch(() => { throw new AkbError("INVALID", "Postgres needs the pg package: npm install pg"); });
  return postgres(new pg.default.Pool({ connectionString: db }));
}

/** A set is a path, or the name of an installed npm package that holds an akb.yaml. */
export function findSet(set: string, from = process.cwd()): string {
  const path = resolve(from, set);
  if (existsSync(path)) return path;
  for (let d = resolve(from); !/^[./]/.test(set); d = dirname(d)) {
    const p = join(d, "node_modules", set);
    if (existsSync(p)) return p;
    if (d === dirname(d)) break;
  }
  throw new AkbError("NOT_FOUND", `no folder, file or installed package named ${set}`);
}
function schemaOf(set: string | Bundle): SchemaFile | undefined {
  if (typeof set !== "string") return set.schema;
  const path = findSet(set), file = !statSync(path).isDirectory() ? path : ["akb.yaml", "akb.yml"].map((f) => join(path, f)).find(existsSync);
  return file ? checked(z.looseObject({ schema: SchemaFile.nullish() }), readYaml(readFileSync(file, "utf8")), set, "INVALID_SCHEMA").schema ?? undefined : undefined;
}

/**
 * One schema from a project's own and those its knowledge sets bring. Sets may add kinds, audiences and spaces.
 * Policy, approval and naming rules come only from the project: installing knowledge must not loosen anything.
 */
export function composeSchemas(project: SchemaFile, ...sets: SchemaFile[]): SchemaFile {
  type Parts = Required<Pick<SchemaFile, "kinds" | "audiences" | "spaces">>;
  const out: Parts = { kinds: { ...project.kinds }, audiences: { ...project.audiences }, spaces: { ...project.spaces } };
  const join = <D extends Json>(part: keyof Parts, own: Record<string, D>, more: Record<string, D> | undefined, by: string) => {
    for (const [name, def] of Object.entries(more ?? {})) {
      if (own[name] && canonical(own[name]) !== canonical(def)) throw new AkbError("INVALID_SCHEMA", `${by} and another schema define ${part} "${name}" differently`);
      own[name] = def;
    }
  };
  for (const s of sets) { join("kinds", out.kinds, s.kinds, s.name); join("audiences", out.audiences, s.audiences, s.name); join("spaces", out.spaces, s.spaces, s.name); }
  const { kinds: _, audiences: __, spaces: ___, ...rest } = project, some = (part: object) => Object.keys(part).length > 0;
  return { ...rest, ...(some(out.kinds) ? { kinds: out.kinds } : {}), ...(some(out.audiences) ? { audiences: out.audiences } : {}), ...(some(out.spaces) ? { spaces: out.spaces } : {}) };
}

/** Everything a project needs in one call: connect, create or check the store, adopt the schema, install knowledge sets. */
export async function openAkb<K extends object = CoreKinds>(config: AkbConfig = {}): Promise<Akb<K>> {
  const { db, schema, sets = [], onSet, ...rest } = config;
  const file = typeof schema === "string" ? schema : schema ? undefined : existsSync("akb.schema.yaml") ? "akb.schema.yaml" : undefined;
  const own = file ? parseSchema(readFileSync(file, "utf8")) : typeof schema === "object" ? schema : undefined;
  const extra = sets.map(schemaOf).filter((s) => s !== undefined);
  const whole = own || extra.length ? composeSchemas(own ?? { akb: BUNDLE_FORMAT, name: "project", version: "1.0.0", extends: "akb-core" }, ...extra) : undefined;
  const driver = await connect(db);
  const kb = await Akb.open<K>(driver, { ...rest, ...(whole ? { schema: whole, migrate: true } : {}) }).catch(async (e: unknown) => { await driver.close(); throw e; });
  try {
    if (sets.length) {
      const top = kb.schema.audiences().reduce((a, b) => kb.schema.readable(b).size > kb.schema.readable(a).size ? b : a);
      const actor: Actor = { id: "akb-sets", kind: "system", audience: top, spaces: [MAIN, ...Object.keys(kb.schema.spaces).filter((s) => s !== MAIN).map((s) => `${s}:*`)] };
      for (const s of sets) {
        const b = typeof s === "string" ? readBundle(findSet(s), kb.schema) : s, reason = `Import ${b.package.name}@${b.package.version}`;
        // With approvals switched on, a set waits like any other change. Do not file it again on every start.
        if ((await kb.pending(actor)).some((p) => p.author === actor.id && p.reason === reason)) continue;
        const { plan, result } = await importBundle(kb, actor, b, { conflicts: "ours", reason });
        onSet?.(b.package.name, plan, result?.status ?? "unchanged");
      }
    }
    return kb;
  } catch (e) { await kb.close(); throw e; }
}
/** A name for a new project's schema: the folder's, without anything a name may not hold. */
export const projectName = (dir = process.cwd()) => basename(dir).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "").replace(/(^|-)v?\d[\d-]*$/, "") || "project";
