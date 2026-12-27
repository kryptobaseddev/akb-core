import { MOST } from "./limits.ts";
import { REFERENCE_FORMAT, sectionsOf, type Section } from "./reference-format.ts";
import { AkbError, canonical, sha256 } from "./util.ts";
import { writeSearchIndex } from "./write-index.ts";

export type ReferenceFile = { content: string; digest: string };

/** Compile approved text for one audience. The host binds the source digest to its scope and input. */
export function buildReference(rows: readonly Section[], source: string): ReferenceFile {
  const { sections } = sectionsOf(rows, source);
  const content = canonical({ format: REFERENCE_FORMAT, source, sections: [...sections.values()].sort((a, b) => a.id < b.id ? -1 : 1) });
  if (Buffer.byteLength(content) > MOST.referenceBytes) throw new AkbError("INVALID", "reference too large");
  return { content, digest: sha256(content) };
}

/** Publish in a private directory. Pin the returned path and the digest together after success. */
export async function writeReference(directory: string, { content, digest }: ReferenceFile): Promise<string> {
  if (typeof content !== "string" || sha256(content) !== digest) throw new AkbError("BAD_DIGEST", "damaged reference");
  return writeSearchIndex(directory, { digest, content });
}
