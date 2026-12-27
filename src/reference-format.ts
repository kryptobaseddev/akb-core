import { MOST } from "./limits.ts";
import { KEY, SHA256_HEX } from "./names.ts";
import type { JsonValue } from "./schema.ts";
import { AkbError } from "./util.ts";

/** All sections in one file are for the same audience. Keep the text verbatim. */
export type Section = { id: string; text: string; title?: string };
export const REFERENCE_FORMAT = 1;

export function sectionsOf(rows: readonly JsonValue[], source: JsonValue | undefined) {
  if (typeof source !== "string" || !SHA256_HEX.test(source)) throw new AkbError("BAD_DIGEST", "expected a source SHA-256");
  // Keep the array guard's mutable element type out of the readonly JSON loop.
  const input = rows;
  if (!Array.isArray(input) || !rows.length || rows.length > MOST.sections) throw new AkbError("INVALID", "invalid reference size");
  const sections = new Map<string, Section>();
  let bytes = 0;
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new AkbError("INVALID", "expected a reference section");
    const { id, text, title } = row;
    if (!Object.hasOwn(row, "id") || !Object.hasOwn(row, "text") ||
        typeof id !== "string" || id.length > MOST.key || !KEY.test(id) ||
        typeof text !== "string" || text.length > MOST.data || !text.trim() || !text.isWellFormed() ||
        (title !== undefined && (typeof title !== "string" || title.length > MOST.title || !title.isWellFormed())))
      throw new AkbError("INVALID", "invalid reference section");
    if (sections.has(id)) throw new AkbError("DUPLICATE", "duplicate section id");
    bytes += Buffer.byteLength(text);
    if (bytes > MOST.referenceBytes) throw new AkbError("INVALID", "reference too large");
    sections.set(id, { id, text, ...(title !== undefined ? { title } : {}) });
  }
  return { source, sections };
}
