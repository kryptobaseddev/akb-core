import { constants } from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { SHA256_HEX } from "./names.ts";
import type { SearchIndex } from "./search-index.ts";
import { AkbError, salt, sha256 } from "./util.ts";

// Windows may refuse to replace the file another builder just published.
async function alreadyPublished(path: string, content: string) {
  const target = await lstat(path);
  if (!target.isFile() || target.nlink !== 1 || target.size !== Buffer.byteLength(content)) return false;
  if (process.platform !== "win32" && ((target.mode & 0o077) !== 0 || target.uid !== process.getuid?.())) return false;
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const held = await file.stat();
    if (held.dev !== target.dev || held.ino !== target.ino || !held.isFile() || held.size !== target.size) return false;
    if (!(await file.readFile()).equals(Buffer.from(content))) return false;
    const final = await lstat(path);
    return final.dev === held.dev && final.ino === held.ino && final.nlink === 1 &&
      final.mode === target.mode && final.uid === target.uid && final.size === held.size;
  } finally { await file.close(); }
}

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
    try { await rename(temp, path); }
    catch (e) {
      if (!(e instanceof Error && "code" in e && (e.code === "EPERM" || e.code === "EEXIST")) ||
          !await alreadyPublished(path, content).catch(() => false)) throw e;
      await rm(temp);
    }
    return path;
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}
