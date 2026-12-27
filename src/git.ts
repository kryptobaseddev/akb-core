import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { buildReference } from "./build-reference.ts";
import type { Actor } from "./engine.ts";
import { MOST } from "./limits.ts";
import { CALLERS, GIT_COMMIT, KEY, PUBLIC, REFERENCE_FILE, SHA256_HEX, STORE_FILE, cite, named } from "./names.ts";
import { openReference, type ReferenceEntry } from "./reference.ts";
import { checked } from "./schema.ts";
import { AkbError, canonical, must, sha256 } from "./util.ts";
import { snippet } from "./view.ts";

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

const identifier = z.string().min(1).max(MOST.id).refine(s => s === s.trim() && s.isWellFormed());
const document = z.strictObject({
  key: z.string().max(MOST.key).regex(KEY), documentId: identifier, path: z.string().min(1).max(MOST.path),
  title: z.string().max(MOST.title).optional(), rev: z.int().positive(), sha256: z.string().regex(SHA256_HEX),
});
const manifest = z.strictObject({
  root: z.string().min(1), projectId: identifier, audience: z.literal(PUBLIC),
  space: z.string().max(MOST.name).refine(s => s.startsWith("project:") && KEY.test(s.slice("project:".length))),
  files: z.array(document).min(1).max(MOST.sections),
});
const publicReader = z.strictObject({
  id: identifier, projectId: identifier, kind: z.enum(CALLERS), audience: z.literal(PUBLIC),
  roles: z.tuple([]).optional(), spaces: z.tuple([z.string()]),
});

/** A host-approved public manifest. Each hash covers the exact Git blob bytes, including line endings. */
export type GitDocs = Omit<z.output<typeof manifest>, "files"> & { files: readonly z.output<typeof document>[] };

function compileDocs(config: GitDocs, approved: string) {
  const { root, projectId, space, audience, files } = config;
  if (new Set(files.map(f => f.documentId)).size !== files.length || new Set(files.map(f => f.path)).size !== files.length)
    throw new AkbError("DUPLICATE", "duplicate document ID or path");
  // Include revision, document identity and approved hash in Git's per-file source digest.
  const file = buildGitReference({ root, scope: canonical({ projectId, space, audience }), files: files.map(f => ({ ...f, id: f.key })) }, approved);
  const ref = openReference(file.content, file.digest, () => file.source);
  for (const f of files) if (sha256(ref.get(f.key).text) !== f.sha256) throw new AkbError("BAD_DIGEST", "document digest mismatch");
  return file;
}

/** Compile only the approved public documents of one project. Pin the returned digest separately. */
export function buildGitDocs(config: GitDocs, approved: string) {
  return compileDocs(checked(manifest, config), approved);
}

/** The host authorizes the project independently. Rotate the trusted pin on changes to the manifest or permissions. */
export function openGitDocs(config: GitDocs, actor: Actor & { projectId: string }, content: string | Uint8Array,
  digest: string, currentPin?: () => string | null) {
  const bound = checked(manifest, config), who = publicReader.safeParse(actor);
  if (!who.success || who.data.projectId !== bound.projectId || who.data.spaces[0] !== bound.space)
    throw new AkbError("DENIED", "expected the authorized public project");
  const { projectId, space, files } = bound, byKey = new Map(files.map(f => [f.key, f]));
  let commit = "", source = "";
  const ref = openReference(content, digest, () => {
    if (currentPin && currentPin() !== digest) return null;
    const now = head(bound.root);
    if (commit) return commit === now ? source : null;
    // Verify every source byte once. Subsequent calls only check the commit and the operator's current pin.
    const verified = compileDocs(bound, now);
    if (verified.digest !== digest) return null;
    commit = now;
    source = verified.source;
    return source;
  });
  const describe = ({ id: key }: ReferenceEntry) => {
    const { documentId, path, rev, title, sha256: hash } = must(byKey.get(key), "document");
    const citation = cite(space, key, rev), marks: string[] = [];
    return { key, projectId, space, title: title ?? key, citation, citations: [citation], rev,
      marks, trust: "machine" as const, stale: false as const,
      provenance: { documentId, path, commit, digest: hash, algorithm: "sha256" as const } };
  };
  const get = (key: string) => {
    try {
      const row = ref.get(key);
      return { ...describe(row), text: row.text };
    } catch (e) {
      // The standalone reader in the installed package has its own AkbError class.
      if (e instanceof Error && "code" in e && e.code === "NOT_FOUND") return null;
      throw e;
    }
  };
  return Object.freeze({
    get,
    search(query: string, limit?: number) {
      return ref.search(query, limit).map(row => ({ ...describe(row), score: row.score, snippet: snippet({ text: row.text }) }));
    },
    read(requestedCitation: string) {
      const n = typeof requestedCitation === "string" && named(requestedCitation);
      if (!n || n.space !== space || !n.rev || !Number.isSafeInteger(n.rev) || cite(space, n.key, n.rev) !== requestedCitation) return null;
      const current = get(n.key);
      if (!current || n.rev > current.rev) return null;
      const status = n.rev === current.rev ? "current" as const : "changed" as const;
      return { ...current, requestedCitation, status };
    },
  });
}
