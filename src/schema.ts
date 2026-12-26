import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { parse } from "yaml";
import { z } from "zod";
import { CORE_SCHEMA } from "./core-schema.ts";
import { versionIn } from "./kernel.ts";
import { BUNDLE_FORMAT, CALLERS, KEY_PATTERN, MAIN, PUBLIC, SPACE, typeOf, type Caller } from "./names.ts";
import { MOST } from "./limits.ts";
import { TRIGGER_FIELD } from "./triggers.ts";
import { AkbError, digest, errorOf, fieldsOf, isPlain, listIn, readJson, tidy, type ErrorCode } from "./util.ts";

/** Whether a word is one of a fixed list, so that the compiler knows it too. */
export const isOneOf = <const V extends string>(list: readonly V[], word: JsonValue | undefined): word is V => list.some((x) => x === word);
/** What JSON can say. Everything an entry holds is this, and its schema says which part of it. */
export type JsonValue = string | number | boolean | null | JsonValue[] | Json;
/** An object of JSON. A field set to undefined is left out when it is stored. */
export type Json = { [field: string]: JsonValue | undefined };
export const isJson = (v: JsonValue | undefined): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
/** Whether something is JSON all the way down. A field may be undefined, since that is left out when it is stored. */
const isJsonValue = (v: unknown): v is JsonValue => {
  if (typeof v !== "object" || v === null) return v === null || typeof v === "string" || typeof v === "boolean" || Number.isFinite(v);
  const list = listIn(v);
  return list ? list.every(isJsonValue) : isPlain(v) && fieldsOf(v).every(([, x]) => x === undefined || isJsonValue(x));
};
/** The texts in a list, for fields the schema says hold them. */
export const textsIn = (v: JsonValue | undefined): string[] => Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
export type ActorKind = Caller;
export type OpName = "create" | "update" | "supersede" | "retire" | "verify";

/** Any JSON. The schema of its kind checks the rest. */
export const AnyJson = z.unknown().refine(isJsonValue, "is not JSON");
/** A JSON Schema for one field. */
const FieldDef = z.object({}).catchall(AnyJson.optional());
export const JsonObject = z.record(z.string(), AnyJson);
const list = z.array(z.string());
const KindDef = z.strictObject({
  extends: z.string().optional(),
  description: z.string().optional(),
  identity: list.optional(),
  inline: z.boolean().optional(),
  governed: z.boolean().optional(),
  review_days: z.number().positive().max(MOST.days).optional(),
  expires_days: z.number().positive().max(MOST.days).optional(),
  spaces: list.optional(),
  required: list.optional(),
  fields: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), FieldDef).optional(),
});
const Rule = z.strictObject({
  when: z.strictObject({
    actor: z.array(z.enum(CALLERS)).optional(),
    role: list.optional(),
    op: z.array(z.enum(["create", "update", "supersede", "retire", "verify"])).optional(),
    kind: list.optional(),
    audience: list.optional(),
    space: list.optional(),
    key: list.optional(),
  }),
  then: z.union([
    z.strictObject({ deny: z.literal(true) }),
    z.strictObject({ auto: z.literal(true), evidence: list.optional() }),
    z.strictObject({ review: z.number().int().min(1), by: list.optional(), evidence: list.optional() }),
  ]),
});
const Floor = z.strictObject({ approvers: z.number().int().min(0).max(MOST.approvers), by: list.optional() });
/** What came from outside, as the type its shape gives, or a refusal that says what is wrong with it. */
export function checked<T>(shape: z.ZodType<T>, given: unknown, what = "", code: ErrorCode = "INVALID"): T {
  const read = shape.safeParse(given);
  if (!read.success) throw new AkbError(code, `${what && `${what}: `}${z.prettifyError(read.error)}`);
  return read.data;
}
/** The shape of a schema file. `akb schema --json` prints it as JSON Schema for editors. */
export const SchemaFile = z.strictObject({
  akb: z.literal(BUNDLE_FORMAT),
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  extends: z.literal("akb-core").optional(),
  audiences: z.record(z.string(), z.strictObject({ includes: list.optional() })).optional(),
  spaces: z.record(z.string(), z.strictObject({ description: z.string().optional(), erasable: z.boolean().optional() })).optional(),
  kinds: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), KindDef).optional(),
  policy: z.array(Rule).optional(),
  approval: z.union([z.enum(["solo", "team"]), z.strictObject({ policy: Floor.optional(), knowledge: Floor.optional(), memory: Floor.optional() })]).optional(),
  competing: z.enum(["declare", "review", "refuse"]).optional(),
  names: z.strictObject({ dates: z.enum(["refuse", "allow"]).optional(), allow: list.optional() }).optional(),
});
export type SchemaFile = z.infer<typeof SchemaFile>;
export type KindDef = z.infer<typeof KindDef>;
export type Rule = z.infer<typeof Rule>;

/** People who must agree before a change counts, whoever wrote it. */
export type Floor = { approvers: number; by: string[] };
const TEAM = { policy: { approvers: 2, by: ["owner"] } };

/** The shape of a field marked `x-akb-relation`: keys of other entries. */
const RELATION_FIELD = { type: "array", maxItems: MOST.relations, uniqueItems: true, items: { type: "string", maxLength: MOST.key, pattern: KEY_PATTERN } };
const RELATIONS = ["requires", "link"] as const;
/** Digests of the cores earlier releases shipped. Add the old one whenever schema/core.yaml changes. */
export const PAST_CORES = new Set(["sha256:7e57732d70996c5aa37098ac590b7e6c6f5a6e2b09f65795f9ceaacd0afacd14", "sha256:3a3d64f6e23d338703184577ff69ccbbd9b64cde6f4c8d95ee98272a7045c225", "sha256:0eb8b39da825b8affc14a9ef2983ecc01ed3aec58645711559451091e190dee4"]);

const KindShape = z.object({ properties: z.record(z.string(), FieldDef).optional(), required: list.optional() });
/** An object as the JSON it is written as. */
export const jsonCopy = (v: object): Json => checked(JsonObject, readJson(JSON.stringify(v)));
/** Define a kind in code. The Zod object becomes the same JSON Schema a YAML file would hold. */
export function defineKind<T extends z.ZodObject>(shape: T, options: Omit<KindDef, "fields" | "required"> = {}): KindDef & { __type?: z.output<T> } {
  const js = checked(KindShape, jsonCopy(z.toJSONSchema(shape, { io: "input" })));
  return { ...options, fields: js.properties ?? {}, required: js.required ?? [] };
}
export function defineSchema<const T extends Omit<SchemaFile, "akb">>(def: T): T & { akb: typeof BUNDLE_FORMAT } {
  return { akb: BUNDLE_FORMAT, ...def };
}
/** YAML or JSON text as what it holds. Pass it to `checked` before using it. */
export const readYaml = (text: string): unknown => parse(text);
export const parseSchema = (yamlText: string): SchemaFile => checked(SchemaFile, readYaml(yamlText), "", "INVALID_SCHEMA");

export type CompiledKind = {
  name: string; description: string; identity: string[]; inline: boolean; governed: boolean; reviewDays: number | null;
  expiresDays: number | null; spaces: string[]; fields: Record<string, Json>; required: string[];
  /** Fields that say when an entry applies. */
  triggers: string[];
  /** Fields that name other entries. `requires`: this one rests on them. `link`: they only belong together. */
  relations: Record<string, typeof RELATIONS[number]>;
  validate: ValidateFunction;
};

/** What the validator says is wrong. */
type Complaint = { instancePath: string; message?: string; params: Json };

/** A checked, merged schema: core plus the project's file. */
export class Schema {
  source: SchemaFile;
  digest: string;
  kinds = new Map<string, CompiledKind>();
  spaces: Record<string, { description?: string; erasable?: boolean }>;
  policy: Rule[];
  approval: { policy: Floor; knowledge: Floor; memory: Floor };
  competing: "declare" | "review" | "refuse";
  names: { dates: boolean; allow: string[] };
  #includes = new Map<string, Set<string>>();

  /** Set when a store holds a schema that lets a core audience read more than the core does. That part is not followed; this says what to correct. */
  narrowed?: string;

  /** `held` is for a schema a store already has: what would be refused in a new one is left out instead. */
  constructor(input: SchemaFile = CORE_SCHEMA, held = false) {
    const file = checked(SchemaFile, input, "", "INVALID_SCHEMA");
    this.source = structuredClone(input);
    const base: SchemaFile = input.extends ? CORE_SCHEMA : { akb: BUNDLE_FORMAT, name: "none", version: "0.0.0" };
    // The digest covers the merged result, so a changed core is noticed too.
    this.digest = digest({ base, own: this.source });
    // No prototype, so a name like "constructor" is unknown unless someone defined it.
    const plain = <T>(...parts: (Record<string, T> | undefined)[]): Record<string, T> => { const out: Record<string, T> = Object.create(null); for (const p of parts) Object.assign(out, p); return out; };
    const audiences = plain(base.audiences, input.audiences), core = plain(base.kinds);
    this.spaces = plain(base.spaces, input.spaces);
    this.policy = [...(file.policy ?? []), ...(base.policy ?? [])];
    const bad = (m: string): never => { throw new AkbError("INVALID_SCHEMA", m); };
    const floors: Partial<Record<"policy" | "knowledge" | "memory", { approvers: number; by?: string[] }>> = input.approval === "team" ? TEAM : input.approval === "solo" ? {} : input.approval ?? {};
    const floor = (f?: { approvers: number; by?: string[] }): Floor => ({ approvers: f?.approvers ?? 0, by: f?.by ?? ["owner"] });
    this.approval = { policy: floor(floors.policy), knowledge: floor(floors.knowledge), memory: floor(floors.memory) };
    this.competing = input.competing ?? "declare";
    this.names = { dates: input.names?.dates !== "allow", allow: input.names?.allow ?? [] };
    const clean = (what: string, name: string) => { const v = versionIn(name.replaceAll("_", "."), { key: true, dates: this.names.dates, allow: this.names.allow }); if (v) bad(`${what} ${name}: "${v}" is a version, and names never carry one; use the schema's version field`); };
    clean("schema", input.name);
    for (const a of Object.keys(input.audiences ?? {})) clean("audience", a);
    for (const s of Object.keys(input.spaces ?? {})) clean("space", s);
    for (const [k, d] of Object.entries(input.kinds ?? {})) { clean("kind", k); for (const f of Object.keys(d.fields ?? {})) clean(`${k} field`, f); }
    if (!audiences[PUBLIC]) bad(`an audience named ${PUBLIC} is required`);
    if (!this.spaces[MAIN]) bad(`a space named ${MAIN} is required`);

    const reads = (all: typeof audiences, name: string) => all[name]?.includes ?? [];
    const close = (name: string, seen = new Set<string>(), all = audiences): Set<string> => {
      if (!all[name]) bad(`unknown audience ${name}`);
      if (!seen.has(name)) { seen.add(name); for (const i of reads(all, name)) close(i, seen, all); }
      return seen;
    };
    // A core audience may read new ones, but no more of the core's than the core gives it, not even through a new one.
    // Each link is followed only as far as the next core audience: what is wrong with that one is its own fault, not that of those who rightly read it.
    const given = plain(base.audiences), ends = plain(audiences, Object.fromEntries(Object.keys(given).map((a) => [a, {}])));
    const wide = Object.keys(given).flatMap((a) => { const may = close(a, new Set(), given); return reads(audiences, a).map((by) => ({ a, by, more: [...close(by, new Set(), ends)].filter((x) => given[x] && !may.has(x)) })).filter((w) => w.more.length); });
    if (wide.length) {
      // A link that is cut may have been the way to what the core does give.
      const lost = (a: string) => reads(given, a).filter((i) => !reads(audiences, a).includes(i));
      const say = wide.map(({ a, by, more }) => `audience ${a}: an extension cannot let it read ${more.join(" or ")}; take ${by} out of audiences.${a}.includes${lost(a).map((i) => ` and put ${i} in`).join("")}, and for those who may read that, define a new audience that includes ${more.join(" and ")}`).join(". ");
      if (!held) bad(say);
      this.narrowed = say;
      for (const { a, by } of wide) audiences[a] = { ...audiences[a], includes: [...reads(audiences, a).filter((i) => i !== by), ...lost(a)] };
    }
    for (const a of Object.keys(audiences)) this.#includes.set(a, close(a));

    // A schema marks a trigger field; what goes in it is the same everywhere.
    const shaped = (kinds: Record<string, KindDef>) => Object.fromEntries(Object.entries(kinds).map(([k, d]) => [k, !d.fields ? d : { ...d, fields: Object.fromEntries(Object.entries(d.fields).map(([f, x]) => {
      const what = x["x-akb-trigger"] ? "trigger" : "x-akb-relation" in x ? "relation" : undefined;
      if (!what) return [f, x];
      const odd = Object.keys(x).find((o) => ![`x-akb-${what}`, "x-akb-audience", "description"].includes(o));
      if (odd) bad(`${k}.${f}: a ${what} field has a fixed shape, so it takes no ${odd}`);
      if (what === "relation" && !isOneOf(RELATIONS, x["x-akb-relation"])) bad(`${k}.${f}: x-akb-relation is requires or link`);
      return [f, { ...(what === "trigger" ? TRIGGER_FIELD : RELATION_FIELD), ...x }];
    })) }]));
    const defs: Record<string, KindDef> = plain(shaped(core));
    for (const [name, def] of Object.entries(shaped(file.kinds ?? {}))) {
      // Re-declaring a core kind adds to it; it cannot replace or loosen it.
      defs[name] = core[name] ? this.#merge(name, defs[name]!, def, bad) : def;
    }
    let made: Ajv2020 | undefined;
    const ajv = () => {
      if (made) return made;
      made = new Ajv2020({ allErrors: true, allowUnionTypes: true, strict: true, useDefaults: true });
      made.addKeyword({ keyword: "x-akb-audience", schemaType: "string" });
      made.addKeyword({ keyword: "x-akb-name", schemaType: "boolean" });
      made.addKeyword({ keyword: "x-akb-trigger", schemaType: "boolean" });
      made.addKeyword({ keyword: "x-akb-relation", schemaType: "string" });
      return made;
    };
    const resolve = (name: string, trail: string[] = []): KindDef => {
      const d = defs[name] ?? bad(`unknown kind ${name}`);
      if (trail.includes(name)) bad(`kinds extend each other: ${[...trail, name].join(" > ")}`);
      return d.extends ? this.#merge(name, resolve(d.extends, [...trail, name]), d, bad) : d;
    };
    for (const name of Object.keys(defs)) {
      const d = resolve(name);
      const fields = plain(d.fields);
      const nested = (v: JsonValue | undefined): boolean => !!v && typeof v === "object" && Object.entries(v).some(([k, x]) => /^x-akb-(audience|name|trigger|relation)$/.test(k) || nested(x));
      for (const [f, def] of Object.entries(fields)) if (Object.values(def).some(nested)) bad(`${name}.${f}: x-akb-audience, x-akb-name, x-akb-trigger and x-akb-relation work on whole fields only; give the inner value a field of its own`);
      for (const f of [...(d.required ?? []), ...(d.identity ?? [])]) if (!fields[f]) bad(`${name}: field ${f} is not defined`);
      if (d.inline && !fields.value) bad(`${name}: an inline kind needs a value field`);
      for (const s of d.spaces ?? []) if (!this.spaces[s]) bad(`${name}: unknown space ${s}`);
      for (const f of Object.values(fields)) if (f["x-akb-audience"]) close(String(f["x-akb-audience"]));
      let ready: ValidateFunction | undefined;
      const compile = () => ready ??= ajv().compile({ type: "object", properties: fields, required: d.required ?? [], additionalProperties: false });
      // The core's own kinds are known to be sound, so they are compiled when first written to.
      if (input.kinds && Object.hasOwn(input.kinds, name) && JSON.stringify(input.kinds[name]) !== JSON.stringify(CORE_SCHEMA.kinds?.[name])) try { compile(); } catch (e) { bad(`${name}: ${errorOf(e).message}`); }
      this.kinds.set(name, {
        name, description: d.description ?? "", identity: d.identity ?? [], inline: d.inline ?? false, governed: d.governed ?? false,
        reviewDays: d.review_days ?? null, expiresDays: d.expires_days ?? null,
        spaces: d.spaces ?? [MAIN, "market", "project"].filter((s) => this.spaces[s]), fields, required: d.required ?? [],
        triggers: Object.keys(fields).filter((f) => fields[f]!["x-akb-trigger"]),
        relations: Object.fromEntries(Object.entries(fields).flatMap(([f, d]) => { const how = d["x-akb-relation"]; return isOneOf(RELATIONS, how) ? [[f, how]] : []; })),
        get validate() { return compile(); },
      });
    }
    // A store that has such a space already still opens: nothing can be in it.
    if (!held) for (const s of Object.keys(file.spaces ?? {})) if (s !== MAIN) {
      if (!SPACE.test(`${s}:x`)) bad(`space ${s}: no entry could use it; give it a name of lower-case letters only`);
      if (![...this.kinds.values()].some((k) => k.spaces.includes(s))) bad(`space ${s}: no entry could use it; list it in \`spaces\` of a kind`);
    }
    for (const r of this.policy) {
      for (const k of r.when.kind ?? []) if (!this.kinds.has(k)) bad(`policy names unknown kind ${k}`);
      for (const a of r.when.audience ?? []) close(a);
      for (const s of r.when.space ?? []) if (!this.spaces[s]) bad(`policy names unknown space ${s}`);
    }
  }

  #merge(name: string, base: KindDef, own: KindDef, bad: (m: string) => never): KindDef {
    const had = (f: string) => base.fields && Object.hasOwn(base.fields, f) ? base.fields[f] : undefined;
    for (const [f, def] of Object.entries(own.fields ?? {})) {
      const was = had(f);
      if (was && JSON.stringify(was.type ?? null) !== JSON.stringify(def.type ?? null)) bad(`${name}.${f}: an extension cannot change a field's type`);
      if (was?.["x-akb-audience"] && was["x-akb-audience"] !== def["x-akb-audience"]) bad(`${name}.${f}: an extension cannot change who reads a field`);
    }
    if (base.governed && own.governed === false) bad(`${name}: an extension cannot make a governed kind ungoverned`);
    const { extends: _, ...rest } = own;
    // A field that names something keeps that duty when an extension restates it.
    const fields = Object.fromEntries(Object.entries(own.fields ?? {}).map(([f, d]) => [f, had(f)?.["x-akb-name"] ? { ...d, "x-akb-name": true } : d]));
    return { ...base, ...rest, fields: { ...base.fields, ...fields }, required: [...new Set([...(base.required ?? []), ...(own.required ?? [])])] };
  }

  audiences(): string[] { return [...this.#includes.keys()]; }
  /** Audiences a reader at `reader` may see. */
  readable(reader: string): Set<string> {
    const s = this.#includes.get(reader);
    if (!s) throw new AkbError("INVALID", `unknown audience ${reader}`);
    return s;
  }
  canRead(reader: string, content: string): boolean { return this.readable(reader).has(content); }
  kind(name: string): CompiledKind {
    const k = this.kinds.get(name);
    if (!k) throw new AkbError("INVALID", `unknown kind ${name}`, { kinds: [...this.kinds.keys()] });
    return k;
  }
  /** Whether this schema knows spaces of this type. */
  hasSpace(space: string): boolean { return !!this.spaces[typeOf(space)]; }
  /** Whether what a space holds may be erased, as a person can ask. */
  erasable(space: string): boolean { return !!this.spaces[this.spaceType(space)]?.erasable; }
  spaceType(space: string): string {
    const type = typeOf(space);
    if (!this.spaces[type] || (type === MAIN) !== (space === MAIN) || !SPACE.test(space)) {
      throw new AkbError("INVALID", `"${space}" is not a space; use ${MAIN} or type:id`, { types: Object.keys(this.spaces) });
    }
    return type;
  }
  /** Knowledge others rely on, as against an agent's own notes and what a person may have erased. */
  shared(space: string): boolean { return !this.erasable(space) && typeOf(space) !== "agent"; }
  /** Validate and fill defaults. Returns a clean copy. */
  check(kind: string, data: Json): Json {
    const k = this.kind(kind);
    const copy = tidy(data ?? null);
    if (!isJson(copy)) throw new AkbError("INVALID", `${kind}: data must be object`);
    if (!k.validate(copy)) {
      throw new AkbError("INVALID", `${kind}: ${k.validate.errors!.map(({ instancePath, message, params }: Complaint) => `${instancePath.slice(1) || "data"} ${message}${params.additionalProperty ? ` (${params.additionalProperty})` : ""}`).join("; ")}`,
        { fields: k.fields, required: k.required });
    }
    return copy;
  }
}

/** TypeScript types for every kind, for projects that author schemas in YAML. What a schema leaves open is any JSON. */
export function generateTypes(schema: Schema): string {
  const ts = (s: Json): string => {
    if (s.enum) return [s.enum].flat().map((v) => JSON.stringify(v)).join(" | ");
    if ("const" in s) return JSON.stringify(s.const);
    const alt = s.anyOf ?? s.oneOf;
    if (Array.isArray(alt)) return alt.filter(isJson).map(ts).join(" | ");
    const one = (t: JsonValue | undefined): string => {
      if (t === "integer" || t === "number") return "number";
      if (t === "string" || t === "boolean" || t === "null") return String(t);
      if (t === "array") return `Array<${isJson(s.items) ? ts(s.items) : "JsonValue"}>`;
      if (t === "object" && isJson(s.properties)) return obj(Object.fromEntries(Object.entries(s.properties).map(([f, d]) => [f, isJson(d) ? d : {}])), textsIn(s.required));
      return t === "object" ? "Record<string, JsonValue>" : "JsonValue";
    };
    return Array.isArray(s.type) ? s.type.map(one).join(" | ") : one(s.type);
  };
  const obj = (f: Record<string, Json>, req: string[]) => `{ ${Object.entries(f).map(([k, v]) => `${k}${req.includes(k) ? "" : "?"}: ${ts(v)}`).join("; ")} }`;
  const kinds = [...schema.kinds.values()].map((k) => `  ${k.name}: ${obj(k.fields, k.required)};`).join("\n");
  return `// Generated by akb types from ${schema.source.name}@${schema.source.version}. Do not edit.\nexport type Kinds = {\n${kinds}\n};\n${/\bJsonValue\b/.test(kinds) ? "type JsonValue = string | number | boolean | null | JsonValue[] | { [field: string]: JsonValue | undefined };\n" : ""}`;
}
