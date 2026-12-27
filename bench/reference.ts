// After npm run build: node --no-warnings bench/reference.ts [samples] [CLEO-REFERENCE.md]
// Cold = fresh Node, warm filesystem. Warm get reuses the host's verified source digest.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const samples = Number(process.argv[2] ?? 20);
assert.ok(Number.isSafeInteger(samples) && samples > 0);
const synthetic = () => Array.from({ length: 15 }, (_, i) => {
  const id = "guide-" + i;
  return `<!-- CLEO-INJECTION:section=${id} -->\n## ${id}\n` +
    "Verify staging and check the release before publishing.\n".repeat(78) +
    `<!-- /CLEO-INJECTION:section=${id} -->`;
}).join("\n");
const bytes = process.argv[3] ? readFileSync(process.argv[3]) : Buffer.from(synthetic());
const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes), source = hash("sha256", bytes);

// Direct text baseline matches briefing inject. Derive the build input independently.
function extract(s: string, id: string) {
  const tag = "<!-- CLEO-INJECTION:section=" + id + " -->", start = s.indexOf(tag);
  const end = s.indexOf("<!-- /CLEO-INJECTION:section=" + id + " -->", start + tag.length);
  if (start < 0 || end < 0) throw Error("missing section");
  return s.slice(start + tag.length, end).trim();
}
const markers = [...text.matchAll(/<!-- (\/?)CLEO-INJECTION:section=([a-z0-9-]+) -->/g)];
assert.ok(markers.length > 0 && markers.length % 2 === 0);
const sections = markers.filter((_, i) => i % 2 === 0).map((open, i) => {
  const end = markers[i * 2 + 1]!, id = open[2]!;
  assert.ok(!open[1] && end[1] && end[2] === id);
  return { id, text: text.slice(open.index + open[0].length, end.index).trim() };
});
const ids = sections.map(row => row.id).sort();
assert.equal(new Set(ids).size, ids.length);
const lib = new URL("../dist/reference.js", import.meta.url).href;
const { buildReference }: typeof import("../src/index.ts") = await import(new URL("index.js", lib).href);
const { openReference }: typeof import("../src/reference.ts") = await import(lib);
const file = buildReference(sections, source), reader = openReference(file.content, file.digest, () => source);
assert.ok(JSON.stringify(reader.ids) === JSON.stringify(ids), "unexpected section IDs");
for (const row of sections) {
  const got = reader.get(row.id);
  assert.ok(got.id === row.id && got.text === extract(text, row.id) && got.source === source, "section mismatch");
}
assert.ok(buildReference([...sections].reverse(), source).content === file.content, "unstable rebuild");

// Use plain JS in children to avoid measuring TypeScript compilation. Record timings before checking results.
const start = 'const [stamp,id,digest] = process.argv.slice(1);';
const fs = 'const read = process.getBuiltinModule("node:fs").readFileSync;';
const probe = {
  bare: "",
  direct: fs + `const answer = (${extract.toString()})(read("source.md","utf8"), id);`,
  verified: fs + `
    const { openReference } = await import(${JSON.stringify(lib)});
    const source = process.getBuiltinModule("node:crypto").hash("sha256", read("source.md"));
    const answer = openReference(read("reference.json"), digest, () => source).get(id).text;`,
};
const report = `
  const ms = Number(process.hrtime.bigint() - BigInt(stamp)) / 1e6;
  const peakMiB = process.resourceUsage().maxRSS / 1024;
  const result = typeof answer === "string" ? process.getBuiltinModule("node:crypto").hash("sha256", answer) : null;
  console.log(JSON.stringify({ ms, peakMiB, result }));`;
const series = new Map<string, number[]>();
function record(name: string, value: number) {
  if (!series.has(name)) series.set(name, []);
  series.get(name)!.push(value);
}
const dir = mkdtempSync(join(tmpdir(), "akb-reference-"));
try {
  writeFileSync(join(dir, "source.md"), bytes, { mode: 0o600 });
  writeFileSync(join(dir, "reference.json"), file.content, { mode: 0o600 });
  const modes = Object.entries(probe);
  for (let i = 0; i < samples; i++) {
    const row = sections[i % sections.length]!;
    for (const [name, code] of modes) {
      const raw = execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", start + code + report,
        String(process.hrtime.bigint()), row.id, file.digest], { cwd: dir, encoding: "utf8", timeout: 30000 });
      const { ms, peakMiB, result } = JSON.parse(raw);
      assert.ok(name === "bare" ? result === null : result === hash("sha256", row.text));
      record(name + ".ms", ms);
      record(name + ".peakMiB", peakMiB);
    }
    modes.push(modes.shift()!);
  }
} finally { rmSync(dir, { recursive: true, force: true }); }

function warm(name: string, n: number, run: (id: string) => number) {
  for (let i = 0; i <= samples; i++) {
    const start = performance.now();
    let total = 0;
    for (let j = 0; j < n; j++) total += run(ids[j % ids.length]!);
    if (i) record(name + ".us", (performance.now() - start) * 1000 / n);
    assert.ok(total > 0);
  }
}
warm("direct", 100, id => extract(text, id).length);
warm("get", 10000, id => reader.get(id).text.length);
warm("search", 100, id => reader.search(id).length);
warm("build", 10, () => buildReference(sections, source).content.length);
const summary = Object.fromEntries([...series].map(([name, values]) => {
  values.sort((a, b) => a - b);
  const at = (p: number) => +values[Math.ceil(values.length * p) - 1]!.toFixed(4);
  return [name, { p50: at(.5), p95: at(.95) }];
}));
console.log(JSON.stringify({ node: process.version, samples, sections: ids.length, sourceBytes: bytes.length,
  artifactBytes: Buffer.byteLength(file.content), summary }, null, 2));
