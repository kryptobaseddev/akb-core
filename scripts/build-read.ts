// Keep tsc's declarations and replace only read.js with a standalone Node module.
import { build } from "esbuild-wasm";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join } from "node:path";

const outfile = "dist/read.js";
const { metafile, outputFiles } = await build({
  entryPoints: ["src/read.ts"], outfile, bundle: true, platform: "node", format: "esm",
  // CommonJS dependencies ask for Node built-ins. Never resolve a package at run time.
  banner: { js: "const require = process.getBuiltinModule;" },
  target: "node22.18", minify: true, legalComments: "eof", metafile: true, write: false,
});
const output = Object.values(metafile.outputs)[0]!;
for (const dep of output.imports) if (!isBuiltin(dep.path)) throw new Error("Reader needs " + dep.path);

// Include the license of every bundled package, even when its source has no notices.
const packages = new Set(["."]);
for (const file of Object.keys(output.inputs)) {
  const dir = file.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0];
  if (dir) packages.add(dir);
}
const notices = [...packages].sort().map(dir => {
  const files = readdirSync(dir).filter(f => /^(?:licen[sc]e|notice)(?:\..+)?$/i.test(f));
  if (!files.some(f => /^licen/i.test(f))) throw new Error("Missing license for " + dir);
  return [dir, ...files.map(f => readFileSync(join(dir, f), "utf8"))].join("\n");
});
export const readerBundle = outputFiles[0]!.text + "\n" + notices.join("\n").replace(/^/gm, "// ");
if (import.meta.main) writeFileSync(outfile, readerBundle);
