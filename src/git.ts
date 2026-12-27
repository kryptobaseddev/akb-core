import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { buildReference } from "./build-reference.ts";
import { MOST } from "./limits.ts";
import { GIT_COMMIT, REFERENCE_FILE, STORE_FILE } from "./names.ts";
import { AkbError, canonical, sha256 } from "./util.ts";

/** One explicit allowlist per project and audience. Paths are relative to the repository root. */
export type GitReference = { root: string; scope: string; files: readonly { id: string; path: string; title?: string }[] };

function git(root: string, args: string[], input?: string, index?: string) {
  // Pin the worktree even when a damaged .git would make discovery walk up to a parent.
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toUpperCase().startsWith("GIT_")) delete env[key];
  if (index) env.GIT_INDEX_FILE = index;
  try {
    if (!lstatSync(root).isDirectory() || lstatSync(join(root, ".git")).isSymbolicLink()) throw Error();
    return execFileSync("git", ["--git-dir=.git", "--work-tree=.", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args], {
      cwd: root, input, env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0" },
      maxBuffer: MOST.referenceBytes, timeout: MOST.gitTimeout, stdio: "pipe" });
  } catch { throw new AkbError("INVALID", "could not read the local Git checkout"); }
}

function utf8(bytes: Uint8Array) {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch { throw new AkbError("INVALID", "could not read local Git data as UTF-8"); }
}

function guard(path: string) {
  if (STORE_FILE.test(path)) throw new AkbError("DENIED", "keep databases and side files out of Git");
}

/** Check staged names, including files already tracked despite ignore rules. */
export function checkGitIndex(root: string): void {
  // A partial commit supplies its own staging index to the pre-commit hook.
  for (const path of utf8(git(root, ["ls-files", "--cached", "-z"], undefined, process.env.GIT_INDEX_FILE)).split("\0")) guard(path);
}

function head(root: string) {
  if (git(root, ["ls-files", "--unmerged", "-z"]).length) throw new AkbError("CONFLICT", "unresolved Git merge");
  const commit = utf8(git(root, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (!GIT_COMMIT.test(commit)) throw new AkbError("INVALID", "no current Git commit");
  return commit;
}

function identity({ scope, files }: GitReference, commit: string) {
  if (!scope.trim() || !files.length || files.length > MOST.sections) throw new AkbError("INVALID", "missing scope or invalid file count");
  return sha256(canonical({ scope, commit, files: [...files].sort((a, b) => a.id < b.id ? -1 : 1) }));
}

/** Git only. A host with additional sources must return null on pending, refused or conflicting applies. */
export function gitSource(config: GitReference): string {
  return identity(config, head(config.root));
}

/** Build only from regular blobs at the approved commit. Uncommitted work never enters the reference. */
export function buildGitReference(config: GitReference, approved: string) {
  const { root } = config;
  const source = identity(config, approved);
  if (head(root) !== approved) throw new AkbError("STALE_BASE", "expected the approved Git commit");
  const blobs = new Map<string, string>();
  for (const line of utf8(git(root, ["ls-tree", "-rz", "--full-tree", approved])).split("\0")) {
    if (!line) continue;
    const tab = line.indexOf("\t"), path = line.slice(tab + 1);
    guard(path);
    const [mode, kind, oid] = line.slice(0, tab).split(" ");
    if (mode?.startsWith("100") && kind === "blob" && oid && GIT_COMMIT.test(oid)) blobs.set(path, oid);
  }
  const objects = config.files.map(({ path }) => {
    const oid = blobs.get(path);
    if (!oid || !REFERENCE_FILE.test(path) || path.toLowerCase().split("/").includes(".cleo"))
      throw new AkbError("NOT_FOUND", "expected a tracked Markdown or text file outside .cleo");
    return oid;
  });
  // One bounded read for the entire selection. Use Git's byte lengths, as the text can contain newlines.
  const batch = git(root, ["cat-file", "--batch"], objects.join("\n") + "\n");
  let at = 0;
  const rows = config.files.map(({ id, title }, i) => {
    const end = batch.indexOf("\n", at);
    const [oid, type, size] = batch.toString("ascii", at, end).split(" ");
    const next = end + 1 + Number(size);
    if (end < 0 || oid !== objects[i] || type !== "blob" || !Number.isSafeInteger(next) || next <= end || batch[next] !== 10)
      throw new AkbError("INVALID", "missing or damaged Git object");
    const text = utf8(batch.subarray(end + 1, next));
    at = next + 1;
    if (text.includes("\0")) throw new AkbError("INVALID", "expected plain text");
    return { id, title, text };
  });
  const file = buildReference(rows, source);
  if (gitSource(config) !== source) throw new AkbError("STALE_BASE", "Git source changed during build");
  return { ...file, source, commit: approved };
}
