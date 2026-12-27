import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildReference } from "./build-reference.ts";
import { MOST } from "./limits.ts";
import { GIT_COMMIT, REFERENCE_FILE, STORE_FILE } from "./names.ts";
import { AkbError, canonical, sha256 } from "./util.ts";

/** One explicit allowlist per project and audience. Paths are relative to the repository root. */
export type GitReference = { root: string; scope: string; files: readonly { id: string; path: string; title?: string }[] };

function git(root: string, ...args: string[]) {
  if (!existsSync(join(root, ".git"))) throw new AkbError("INVALID", "expected the Git checkout root");
  // Ignore ambient worktree selection. Never use a checkout filter or fetch a missing object.
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  try {
    const bytes = execFileSync("git", ["--no-replace-objects", ...args], { cwd: root,
      env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" }, maxBuffer: MOST.referenceBytes,
      timeout: MOST.gitTimeout, stdio: ["ignore", "pipe", "pipe"] });
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch { throw new AkbError("INVALID", "could not read local Git data as UTF-8"); }
}

function guard(path: string) {
  if (STORE_FILE.test(path)) throw new AkbError("DENIED", "keep databases and side files out of Git");
}

/** Check staged names, including files already tracked despite ignore rules. */
export function checkGitIndex(root: string): void {
  for (const path of git(root, "ls-files", "--cached", "-z").split("\0")) guard(path);
}

function head(root: string) {
  const commit = git(root, "rev-parse", "--verify", "HEAD^{commit}").trim();
  if (!GIT_COMMIT.test(commit)) throw new AkbError("INVALID", "no current Git commit");
  return commit;
}

function identity({ scope, files }: GitReference, commit: string) {
  if (!scope.trim() || !files.length || files.length > MOST.sections) throw new AkbError("INVALID", "missing scope or invalid file count");
  return sha256(canonical({ scope, commit, files: [...files].sort((a, b) => a.id < b.id ? -1 : 1) }));
}

/** Compare against the checked-out commit on every read, including after a reset. */
export function gitSource(config: GitReference): string {
  return identity(config, head(config.root));
}

/** Build only from regular blobs at the approved commit. Uncommitted work never enters the reference. */
export function buildGitReference(config: GitReference, approved: string) {
  const { root } = config;
  const source = identity(config, approved);
  if (head(root) !== approved) throw new AkbError("STALE_BASE", "expected the approved Git commit");
  const blobs = new Map<string, string>();
  for (const line of git(root, "ls-tree", "-rz", "--full-tree", approved).split("\0")) {
    if (!line) continue;
    const tab = line.indexOf("\t"), path = line.slice(tab + 1);
    guard(path);
    const [mode, kind, oid] = line.slice(0, tab).split(" ");
    if (mode?.startsWith("100") && kind === "blob" && oid && GIT_COMMIT.test(oid)) blobs.set(path, oid);
  }
  let size = 0;
  const rows = config.files.map(({ id, path, title }) => {
    const oid = blobs.get(path);
    if (!oid || !REFERENCE_FILE.test(path) || path.split("/").includes(".cleo"))
      throw new AkbError("NOT_FOUND", "expected a tracked Markdown or text file outside .cleo");
    const text = git(root, "cat-file", "blob", oid);
    size += Buffer.byteLength(text);
    if (text.includes("\0") || size > MOST.referenceBytes) throw new AkbError("INVALID", "expected bounded plain text");
    return { id, title, text };
  });
  const file = buildReference(rows, source);
  if (gitSource(config) !== source) throw new AkbError("STALE_BASE", "Git source changed during build");
  return { ...file, source, commit: approved };
}
