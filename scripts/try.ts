// Installs the packed file into an empty project and times it from nothing to a checked answer. Usage: npm pack && npm run try
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join, resolve } from "node:path";
const found = readdirSync(".").find((f) => /^cleocode-akb-core-.*\.tgz$/.test(f));
if (!found) throw new Error("run npm pack first");
const pack = resolve(found), dir = mkdtempSync(join(tmpdir(), "akb-try-"));
const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { cwd: dir, encoding: "utf8", shell: process.platform === "win32" });
const app = `import { openAkb, type Actor } from "@cleocode/akb-core";
const kb = await openAkb();
const me: Actor = { id: "support", kind: "agent", audience: "internal" };
await kb.as(me).learn({ key: "returns.window", value: 30, unit: "days", source: "returns memo" });
const { text, citations } = await kb.as(me).context("can I return this?");
if (!text.includes("30") || !(await kb.as(me).check(citations, "message-1")).ok) throw new Error(text);
await kb.close();
`;
try {
  writeFileSync(join(dir, "package.json"), '{"type":"module"}'); writeFileSync(join(dir, "app.ts"), app);
  let t = performance.now(); run("npm", ["install", "--no-audit", "--no-fund", pack]);
  const install = performance.now() - t; t = performance.now(); run(process.execPath, ["--no-warnings", "app.ts"]);
  console.log(`one install (${(install / 1000).toFixed(1)} s), ${app.trim().split("\n").length} lines, no configuration, no service: first checked answer after ${Math.round(performance.now() - t)} ms`);
} finally { rmSync(dir, { recursive: true, force: true }); }
