import { open, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { SHA256_HEX } from "./names.ts";
import type { SearchIndex } from "./search-index.ts";
import { AkbError, salt, sha256 } from "./util.ts";

/** Publish in an existing private directory. Keep the returned path and the trusted digest together.
 * Only search can verify the digest against the caller and live store. */
export async function writeSearchIndex(directory: string, { digest, content }: SearchIndex): Promise<string> {
  if (typeof digest !== "string" || !SHA256_HEX.test(digest)) throw new AkbError("BAD_DIGEST", "invalid search index digest");
  if (typeof content !== "string") throw new AkbError("INVALID", "search index content must be text");
  // Include the bytes so a damaged copy cannot overwrite a good one bearing the same digest.
  const path = resolve(directory, sha256(digest + content) + ".json"), temp = resolve(directory, "." + salt() + ".tmp");
  const file = await open(temp, "wx", 0o600);
  try {
    try { await file.writeFile(content); await file.sync(); }
    finally { await file.close(); }
    await rename(temp, path);
    return path;
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}
