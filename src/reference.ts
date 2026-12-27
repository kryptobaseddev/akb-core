import { Kernel } from "./kernel.ts";
import { MOST, PAGE, count } from "./limits.ts";
import { REFERENCE_FORMAT, sectionsOf, type Section } from "./reference-format.ts";
import type { JsonValue } from "./schema.ts";
import { AkbError, canonical, must, readJson, sha256 } from "./util.ts";

export type ReferenceEntry = Readonly<Section & { citation: string; source: string }>;
export type Reference = {
  /** Compare with the host's complete, sorted list of required sections before delivery. */
  readonly ids: readonly string[];
  get(id: string): ReferenceEntry;
  search(query: string, limit?: number): (ReferenceEntry & { score: number })[];
};

/** Open one sealed view. Trust the digest from the release, never one supplied beside the bytes.
 * The host checks the authoritative source on every call, returning null on conflict or uncertainty. */
export function openReference(content: string | Uint8Array, digest: string, currentSource: () => string | null): Reference {
  if (typeof content !== "string" && !(content instanceof Uint8Array)) throw new AkbError("INVALID", "expected reference bytes");
  if (Buffer.byteLength(content) > MOST.referenceBytes) throw new AkbError("INVALID", "reference too large");
  let text: string;
  try { text = typeof content === "string" ? content : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content); }
  catch { throw new AkbError("INVALID", "reference is not UTF-8"); }
  if (!text.isWellFormed() || sha256(text) !== digest) throw new AkbError("BAD_DIGEST", "reference digest mismatch");
  let file: JsonValue;
  try { file = readJson(text); } catch { throw new AkbError("INVALID", "invalid reference JSON"); }
  if (!file || typeof file !== "object" || Array.isArray(file) || file.format !== REFERENCE_FORMAT)
    throw new AkbError("STORE_FORMAT", "unsupported reference format");
  if (!Array.isArray(file.sections)) throw new AkbError("INVALID", "missing sections");
  const { source, sections } = sectionsOf(file.sections, file.source);
  const check = () => {
    try { if (currentSource() === source) return; } catch { /* the source cannot be confirmed */ }
    throw new AkbError("STALE_BASE", "reference source changed or unavailable");
  };
  check();
  const cited = new Map<string, ReferenceEntry>();
  const entry = (row: Section) => {
    const prior = cited.get(row.id);
    if (prior) return prior;
    const result = Object.freeze({ ...row, source, citation: row.id + "@" + sha256(canonical(row)) });
    cited.set(row.id, result);
    return result;
  };
  let kernel: Kernel | undefined;
  const rows = [...sections.values()];
  const ids = Object.freeze([...sections.keys()].sort());
  return Object.freeze({
    get ids() {
      check();
      return ids;
    },
    get(id: string) {
      check();
      const row = sections.get(id);
      if (!row) throw new AkbError("NOT_FOUND", "no such section");
      return entry(row);
    },
    search(query: string, limit?: number) {
      check();
      if (typeof query !== "string" || query.length > MOST.question || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)))
        throw new AkbError("INVALID", "invalid reference search");
      if (!kernel || kernel.dead) {
        const index = new Kernel();
        index.add(rows.map(r => ({ head: r.id + " " + (r.title ?? ""), body: r.text, kind: 0, audience: 0, space: 0 })));
        kernel = index;
      }
      return kernel.search(query, { audiences: [0], spaces: [0] }, count(limit, PAGE.search))
        .map(({ doc, score }) => ({ ...entry(must(rows[doc], "section")), score }));
    },
  });
}
