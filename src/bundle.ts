import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { parse, stringify } from "yaml";
import type { Actor, Akb, Evidence, KindMap, Op, Period, SubmitResult } from "./engine.ts";
import type { Json, Schema, SchemaFile } from "./schema.ts";
import { versionIn } from "./kernel.ts";
import { AkbError, canonical, MAX_TIME, MIN_TIME, digest, toTime } from "./util.ts";

export type BundleEntry = { space?: string; key: string; kind: string; title: string; audience?: string; tags?: string[]; pinned?: boolean; override?: boolean; valid?: Period; data: Json };
export type Bundle = {
  akb: "1.0";
  package: { name: string; version: string; description?: string; /** Only this package may change these entries. */ locked?: boolean };
  /** Kinds this package brings. Added to the project's schema by hand or with `akb schema apply`. */
  schema?: SchemaFile;
  entries: BundleEntry[];
  sources?: Evidence[];
  digest?: string;
};
export type ImportPlan = {
  create: string[]; update: string[]; unchanged: string[];
  /** Changed here but not in the package: the local version stays. */
  kept_local: string[];
  /** Changed in both places: nothing is applied until you choose. */
  conflicts: string[];
  /** In the last version of the package, gone from this one. */
  dropped: string[];
};

const clean = (e: BundleEntry, schema: Schema): BundleEntry => ({
  ...(e.space && e.space !== "main" ? { space: e.space } : {}), key: e.key, kind: e.kind, title: e.title, audience: e.audience ?? "internal",
  ...(e.tags?.length ? { tags: [...new Set(e.tags)].sort() } : {}), ...(e.pinned ? { pinned: true } : {}), ...(e.override ? { override: true } : {}),
  ...(e.valid?.from || e.valid?.to ? { valid: { ...(e.valid.from ? { from: toTime(e.valid.from) } : {}), ...(e.valid.to ? { to: toTime(e.valid.to) } : {}) } } : {}),
  data: schema.check(e.kind, e.data ?? {}),
});
const itemId = (e: BundleEntry) => `${e.space ?? "main"}/${e.key}${e.override ? "#override" : ""}${e.valid?.from ? `#${e.valid.from}` : ""}`;
export const bundleDigest = (b: Bundle) => digest({ akb: b.akb, name: b.package.name, version: b.package.version, locked: b.package.locked ?? false, schema: b.schema ?? null, entries: [...b.entries].map(canonical).sort() });

const named = (schema: Schema, name: string) => {
  const v = versionIn(name, { key: true, dates: schema.names.dates, allow: schema.names.allow });
  if (v) throw new AkbError("VERSIONED_NAME", `package name "${name}" contains "${v}"; the version has its own field`, { found: v, in: "package" });
};

/** Everything in force or scheduled that `actor` may read. Same content, same digest. */
export async function exportBundle(kb: Akb<any>, actor: Actor, opts: { name: string; version: string; description?: string; locked?: boolean; spaces?: string[]; kinds?: string[]; prefix?: string; withSchema?: boolean }): Promise<Bundle> {
  named(kb.schema, opts.name);
  const rows = (await kb._live(actor, opts.spaces ?? ["main"])).filter((r) => (!opts.kinds || opts.kinds.includes(r.kind)) && (!opts.prefix || `${r.key}.`.startsWith(`${opts.prefix}.`)));
  const have = new Set(rows.map((r) => r.key as string)), missing = new Set(rows.flatMap((r) => r.refs).filter((k) => !have.has(k)));
  if (missing.size) throw new AkbError("BROKEN_REFERENCE", `the export uses facts it does not include: ${[...missing].join(", ")}`, { missing: [...missing] });
  const entries = rows.map((r) => clean({ space: r.space, key: r.key, kind: r.kind, title: r.title, audience: r.audience, tags: r.tags, pinned: r.pinned, override: r.layer === 1,
    valid: { ...(r.valid_from !== MIN_TIME ? { from: r.valid_from } : {}), ...(r.valid_to !== MAX_TIME ? { to: r.valid_to } : {}) }, data: r.data }, kb.schema));
  const b: Bundle = { akb: "1.0", package: { name: opts.name, version: opts.version, ...(opts.description ? { description: opts.description } : {}), ...(opts.locked ? { locked: true } : {}) }, ...(opts.withSchema && kb.schema.source.extends ? { schema: kb.schema.source } : {}), entries };
  return { ...b, digest: bundleDigest(b) };
}

/** Bring a package in through the same policy, evidence and checks as any other change. */
export async function importBundle(kb: Akb<any>, actor: Actor, bundle: Bundle, opts: { dryRun?: boolean; conflicts?: "stop" | "ours" | "theirs"; prune?: boolean; into?: string; prefix?: string; reason?: string } = {}): Promise<{ plan: ImportPlan; result: SubmitResult | null }> {
  if (bundle.akb !== "1.0" || !bundle.package?.name || !Array.isArray(bundle.entries)) throw new AkbError("INVALID", "not an AKB 1.0 bundle");
  if (bundle.digest && bundle.digest !== bundleDigest(bundle)) throw new AkbError("BAD_DIGEST", "the bundle was changed after it was sealed");
  named(kb.schema, bundle.package.name);
  const name = bundle.package.name, own = new Set(bundle.entries.map((e) => e.key));
  // A prefix keeps two packages from colliding. References inside the package move with it.
  const re = (k: string) => opts.prefix && own.has(k) ? `${opts.prefix}.${k}` : k;
  const move = (v: unknown): unknown => typeof v === "string" ? v.replace(/\{\{\s*([a-z0-9._-]+)\s*\}\}/g, (_, k) => `{{${re(k)}}}`) : Array.isArray(v) ? v.map(move) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, move(x)])) : v;
  const problems: string[] = [], items: BundleEntry[] = [];
  for (const e of bundle.entries) { try { items.push(clean({ ...e, key: re(e.key), space: opts.into ?? e.space, data: move(e.data ?? {}) as Json }, kb.schema)); } catch (x) { problems.push(`${e.key}: ${(x as Error).message}`); } }
  // Standing versions before overrides, earlier periods first, so each builds on the right one.
  items.sort((a, b) => Number(a.override ?? false) - Number(b.override ?? false) || ((a.valid?.from ?? "") < (b.valid?.from ?? "") ? -1 : 1));
  const ids = items.map(itemId);
  const once = new Set<string>();
  for (const x of ids) { if (once.has(x)) problems.push(`${x} appears twice`); once.add(x); }
  if (problems.length) throw new AkbError("INVALID", `${problems.length} entries are not valid`, problems);

  const spaces = [...new Set(items.map((e) => e.space ?? "main"))], held = await kb._live(actor, spaces.length ? spaces : ["main"], true), before = await kb._package(name);
  type Local = (typeof held)[number];
  const plan: ImportPlan = { create: [], update: [], unchanged: [], kept_local: [], conflicts: [], dropped: [] };
  const ops: Op<any>[] = [], record = new Map<string, string>(), now = new Date().toISOString();
  const lane = (e: { space?: string; key: string; override?: boolean }) => `${e.space ?? "main"}/${e.key}${e.override ? "#override" : ""}`;
  const group = <T>(list: T[], by: (x: T) => string) => { const m = new Map<string, T[]>(); for (const x of list) { const l = m.get(by(x)); if (l) l.push(x); else m.set(by(x), [x]); } return m; };
  // What an entry says is compared apart from when it applies, because an export dates a version from its last edit.
  const says = (e: BundleEntry) => digest({ ...e, valid: undefined });
  const saysHere = (r: Local) => says(clean({ space: r.space, key: r.key, kind: r.kind, title: r.title, audience: r.audience, tags: r.tags, pinned: r.pinned, override: r.layer === 1, data: r.data }, kb.schema));
  const print = (e: BundleEntry) => `${says(e)} ${e.valid?.from ?? ""} ${e.valid?.to ?? ""}`;
  const locals = group(held, (r) => lane({ space: r.space, key: r.key, override: r.layer === 1 })), byKey = group(held, (r) => `${r.space}/${r.key}`);
  const lanes = group(items, lane), given = group([...before.items].map(([id, h]) => { const [content, from, to] = h.split(" "); return { lane: id.replace(/#(?!override).*$/, ""), content, from, to }; }), (x) => x.lane);
  const made = new Set<string>();
  // The package states the whole entry, so fields it does not mention are removed.
  const whole = (e: BundleEntry) => ({ title: e.title, audience: e.audience, tags: e.tags ?? [], pinned: e.pinned ?? false, data: { ...Object.fromEntries(Object.keys(kb.schema.kind(e.kind).fields).filter((f) => !(f in e.data)).map((f) => [f, null])), ...e.data } });
  const where = (e: BundleEntry, valid: Period | undefined = e.valid) => ({ ...(e.space ? { space: e.space } : {}), key: e.key, ...(valid ? { valid } : {}), ...(e.override ? { override: true } : {}) });
  for (const e of items) {
    const id = itemId(e), at = `${e.space ?? "main"}/${e.key}`, known = byKey.get(at) ?? [], rows = locals.get(lane(e)) ?? [], mates = lanes.get(lane(e))!, was = before.items.get(id);
    record.set(id, print(e));
    if (made.has(at)) { ops.push({ op: "update", base: 0, ...where(e, { from: MIN_TIME, ...e.valid }), set: whole(e) }); plan.create.push(id); continue; }
    if (!known.length) {
      // Nothing is published under this key. Its creation may have been undone, and then it is already taken.
      const [last] = await kb.history(actor, e.key, { space: e.space });
      if (!last) { ops.push({ op: "create", ...where(e), kind: e.kind, title: e.title, audience: e.audience, tags: e.tags, pinned: e.pinned, data: e.data } as Op<any>); made.add(at); plan.create.push(id); }
      else if (last.kind !== e.kind) plan.conflicts.push(`${id}: it was a ${last.kind} here and is a ${e.kind} in the package`);
      else if (was === print(e)) plan.kept_local.push(id);
      else { ops.push({ op: "update", base: last.rev, ...where(e), set: whole(e) }); plan.update.push(id); }
      continue;
    }
    if (known[0]!.kind !== e.kind) { plan.conflicts.push(`${id}: it is a ${known[0]!.kind} here and a ${e.kind} in the package`); continue; }
    const from = e.valid?.from, end = e.valid?.to ?? MAX_TIME, base = known[0]!.last_rev;
    // The version here that this one speaks about: the one from the same date, else the one in force. Without a date, any that no dated item claims.
    const free = rows.filter((r) => !mates.some((m) => m.valid?.from === r.valid_from));
    const here = from ? rows.find((r) => r.valid_from === from) ?? (from <= now ? free.find((r) => r.current) : undefined) : free.find((r) => r.current) ?? free.find((r) => r.valid_from > now) ?? free.at(-1);
    const after = [...mates.map((m) => m.valid?.from ?? MIN_TIME), ...rows.map((r) => r.valid_from)].filter((t) => t > (from ?? here?.valid_from ?? MIN_TIME)).sort()[0] ?? MAX_TIME;
    const until = end < after ? end : after;
    if (!here) { ops.push({ op: "update", base, ...where(e, from || e.valid?.to || until < MAX_TIME ? { ...(from ? { from } : {}), to: until } : undefined), set: whole(e) }); plan.update.push(id); continue; }
    // A version that runs until the next one starts has not been cut short.
    const next = mates.map((m) => m.valid?.from ?? MIN_TIME).filter((t) => t > here.valid_from && t > (from ?? MIN_TIME)).sort()[0];
    const ends = (to: string) => here.valid_to === to || (here.valid_to < to && rows.some((r) => r.valid_from === here.valid_to)) || (next !== undefined && next <= to && next <= here.valid_to);
    const content = saysHere(here), asGiven = (given.get(lane(e)) ?? []).some((g) => g.content === content && ends(g.to || MAX_TIME));
    const update = () => {
      const say = (valid: Period | undefined, more = {}) => ops.push({ op: "update", base, ...where(e, valid), ...more, set: whole(e) });
      if (ends(end)) {
        if (here.valid_to <= now) say(from ? { from, to: here.valid_to } : undefined, { correct: true });
        else say(from ? { from, to: here.valid_to } : undefined);
      } else {
        const over = until <= now;
        if (content !== says(e) || until > here.valid_to) say({ ...(from ? { from } : {}), to: until }, over ? { correct: true } : {});
        // It ends sooner than before.
        if (until < here.valid_to) ops.push({ op: "retire", ...(e.space ? { space: e.space } : {}), key: e.key, base, ...(over ? {} : { from: until }) });
      }
      plan.update.push(id);
    };
    const shortens = !ends(end) && until < here.valid_to && known.some((r) => r !== here && r.valid_to > until && r.valid_to > now);
    const ours = () => plan[opts.conflicts === "ours" ? "kept_local" : "conflicts"];
    if (content === says(e) && ends(end)) plan.unchanged.push(id);
    else if (!asGiven && was === print(e)) plan.kept_local.push(id);
    // Ending it early would end the later versions as well, so a person has to look.
    else if (shortens) ours().push(opts.conflicts === "ours" ? id : `${id}: it ends sooner in the package, and later versions exist here; retire it by hand`);
    else if (asGiven || opts.conflicts === "theirs") update();
    else ours().push(id);
  }
  for (const id of before.items.keys()) if (!record.has(id)) {
    const [at, part] = id.split("#") as [string, string?], stays = items.some((e) => `${e.space ?? "main"}/${e.key}` === at), l = part?.startsWith("override") ? `${at}#override` : at;
    // An edit gives a version a new date. The same number of versions under this key means nothing went away.
    if (stays && (lanes.get(l)?.length ?? 0) >= (given.get(l)?.length ?? 0)) continue;
    plan.dropped.push(id);
    const r = byKey.get(at)?.find((x) => x.valid_to > now);
    if (opts.prune && r && !stays && !ops.some((o) => o.op === "retire" && o.key === r.key && (o.space ?? "main") === r.space)) ops.push({ op: "retire", space: r.space, key: r.key, base: r.last_rev });
  }
  if (opts.dryRun) return { plan, result: null };
  if (plan.conflicts.length) throw new AkbError("STALE_BASE", `${plan.conflicts.length} entries changed both here and in the package`, plan);
  // A name is only a label, so it takes a person or the host to speak for a package that owns its entries.
  if (bundle.package.locked && actor.kind === "agent") throw new AkbError("DENIED", "a locked package is installed by a person or by the app, not by an agent");
  const evidence: Evidence[] = [{ type: "document", ref: `package:${name}@${bundle.package.version}` }, ...(bundle.sources ?? [])];
  const result = ops.length ? await kb._submit(actor, { ops, reason: opts.reason ?? `Import ${name}@${bundle.package.version}`, evidence }, { imported: true, ...(bundle.package.locked ? { package: name } : actor.kind === "agent" ? {} : { from: name }) }) : null;
  if (!result || result.status === "published") await kb._recordPackage(actor, { name, version: bundle.package.version, digest: bundle.digest ?? bundleDigest(bundle), changeset: result?.id ?? null, items: record });
  return { plan, result };
}

// ------------------------------------------------------------------ files
const MAIN_TEXT = ["body", "answer", "statement", "definition", "decision", "summary", "text"];
const mainField = (schema: Schema, kind: string) => MAIN_TEXT.find((f) => schema.kinds.get(kind)?.fields[f]);
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "x";
const files = (d: string): string[] => readdirSync(d).sort().flatMap((f) => { const p = join(d, f); return f.startsWith(".") || f === "node_modules" ? [] : statSync(p).isDirectory() ? files(p) : [p]; });

/**
 * Read a bundle from one JSON/YAML file, or a folder: `akb.yaml` plus Markdown and YAML entries.
 * Folders of Open Knowledge Format files work too; types this schema does not know become articles.
 */
export function readBundle(path: string, schema: Schema): Bundle {
  if (!statSync(path).isDirectory()) return parse(readFileSync(path, "utf8")) as Bundle;
  const all = files(path), manifest = all.find((f) => /^akb\.ya?ml$/.test(relative(path, f)));
  const head = manifest ? parse(readFileSync(manifest, "utf8")) as Bundle : { akb: "1.0" as const, package: { name: slug(basename(path)), version: "0.0.0" }, entries: [] };
  const entries: BundleEntry[] = [...(head.entries ?? [])], sources: Evidence[] = [];
  const keyOf = (f: string) => relative(path, f).replace(/\.[^.]+$/, "").split(sep).filter((p, i) => !(i === 0 && p === "entries")).map(slug).join(".");
  for (const f of all) {
    if (f === manifest) continue;
    if (/\.ya?ml$/.test(f)) { const v = parse(readFileSync(f, "utf8")) as BundleEntry | BundleEntry[]; for (const e of Array.isArray(v) ? v : [v]) entries.push(Array.isArray(v) ? e : { ...e, key: e.key ?? keyOf(f) }); continue; }
    const m = /\.md$/.test(f) && /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(readFileSync(f, "utf8"));
    if (!m) continue;
    const fm = (parse(m[1]!) ?? {}) as Json, body = m[2]!.trim();
    if (typeof fm.type !== "string" || !fm.type || fm.status === "deprecated") continue;
    const { type, key, title, description, tags, audience, pinned, override, valid, space, data, sources: src, ...rest } = fm as any;
    const kind = schema.kinds.has(type) ? type : "article", main = mainField(schema, kind)!;
    const extra = Object.fromEntries(Object.entries(rest).filter(([k]) => schema.kind(kind).fields[k]));
    entries.push({ key: key ?? keyOf(f), kind, title: title ?? keyOf(f), ...(space ? { space } : {}), ...(audience ? { audience } : {}), ...(pinned ? { pinned } : {}), ...(override ? { override } : {}), ...(valid ? { valid } : {}),
      tags: [...(Array.isArray(tags) ? tags : tags ? [tags] : []), ...(kind === type ? [] : [slug(type)])],
      data: { ...extra, ...(description && schema.kind(kind).fields.summary ? { summary: description } : {}), ...data, ...(body ? { [main]: body } : {}) } });
    for (const s of Array.isArray(src) ? src : src ? [src] : []) if (s?.resource) sources.push({ type: /^https?:/.test(s.resource) ? "web" : "document", ref: String(s.resource) });
  }
  return { ...head, entries, ...(sources.length ? { sources } : {}) };
}

/** Write a folder of Markdown files with Open Knowledge Format front matter, for people, Git and other tools. */
export function writeFolder(path: string, bundle: Bundle, schema: Schema): number {
  mkdirSync(join(path, "entries"), { recursive: true });
  // No digest here: people edit these files, and Git tracks who did.
  const { entries, digest: _, ...head } = bundle;
  writeFileSync(join(path, "akb.yaml"), stringify(head));
  const used = new Set<string>();
  for (const e of entries) {
    const main = mainField(schema, e.kind), { [main ?? ""]: text, ...data } = e.data;
    let name = `${e.space ? `${e.space.replace(":", "-")}/` : ""}${e.key.replace(/\./g, "/")}`;
    if (used.has(name)) name += `--${e.override ? "override-" : ""}${slug(e.valid?.from ?? "x")}`;
    used.add(name);
    const file = join(path, "entries", `${name}.md`), fm = { type: e.kind, key: e.key, title: e.title, ...(e.space ? { space: e.space } : {}), audience: e.audience, ...(e.tags ? { tags: e.tags } : {}), ...(e.pinned ? { pinned: true } : {}), ...(e.override ? { override: true } : {}), ...(e.valid ? { valid: e.valid } : {}), ...(Object.keys(data).length ? { data } : {}) };
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `---\n${stringify(fm)}---\n\n${typeof text === "string" ? `${text}\n` : ""}`);
  }
  return entries.length;
}
export type { KindMap };
