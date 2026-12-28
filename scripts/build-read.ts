// Keep tsc's declarations and bundle each standalone file.
import { build } from "esbuild-wasm";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join } from "node:path";

async function standalone(name: string) {
  const outfile = "dist/" + name + ".js";
  const { metafile, outputFiles } = await build({
    entryPoints: ["src/" + name + ".ts"], outfile, bundle: true, platform: "node", format: "esm",
    // CommonJS dependencies ask for Node built-ins. Never resolve a package at run time.
    banner: { js: "const require = process.getBuiltinModule;" },
    target: "node22.18", minify: true, legalComments: "eof", metafile: true, write: false,
  });
  const output = Object.values(metafile.outputs)[0]!;
  for (const dep of output.imports) if (!isBuiltin(dep.path)) throw new Error(name + " needs " + dep.path);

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
  const content = outputFiles[0]!.text + "\n" + notices.join("\n").replace(/^/gm, "// ");
  if (import.meta.main) writeFileSync(outfile, content);
  return content;
}
export const readerBundle = await standalone("read");
export const referenceBundle = await standalone("reference");
export const builderBundle = await standalone("build-reference");
export const engineBundle = await standalone("engine-file");
