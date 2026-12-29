// Does search find an entry that was written in other words? Usage: npm run bench:recall -- [scifact nfcorpus fiqa]
// Texts and judgements are public data sets that people wrote, downloaded on first use. The other wordings in wordings.json
// were written by a language model (Claude Sonnet) that saw only the question, as an agent does when it fills in `also`.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { Akb, sqlite, type Actor } from "../src/index.ts";

const SETS: Record<string, string> = { scifact: "cf10ab6856b15b0e670ef8ae5dae4e266c12d035", nfcorpus: "52ac3f19d3449632d9f00aab0ad34a110fc03816", fiqa: "5e59eeb3a7df6b85882112b747008547c21587ea" };
const words = JSON.parse(readFileSync(new URL("wordings.json", import.meta.url), "utf8")) as Record<string, Record<string, string[]>>;
const home = join(tmpdir(), "akb-recall"); mkdirSync(home, { recursive: true });
async function rows(set: string, name: string): Promise<any[]> {
  const at = join(home, `${set}-${name.replace("/", "-")}`);
  if (!existsSync(at)) { const r = await fetch(`https://huggingface.co/datasets/mteb/${set}/resolve/${SETS[set]}/${name}`); if (!r.ok) throw new Error(`${set}/${name}: ${r.status}`); writeFileSync(at, await r.text()); }
  return readFileSync(at, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
const owner: Actor = { id: "o", kind: "human", roles: ["owner"], audience: "internal", spaces: ["main"] };
const keyOf = (id: string) => "doc." + id.replace(/\d/g, (d) => "bcdfghjklm"[+d]!).toLowerCase().replace(/[^a-z]+/g, "-");
const out: Record<string, object> = {};
const rankings: string[] = [];
for (const set of process.argv.length > 2 ? process.argv.slice(2) : Object.keys(SETS)) {
  if (!SETS[set]) throw new Error(`no such set: ${set}`);
  const [docs, asked, judged] = await Promise.all(["corpus.jsonl", "queries.jsonl", "qrels/test.jsonl"].map((f) => rows(set, f)));
  const kb = await Akb.open(sqlite(":memory:")), right = new Map<string, Map<string, number>>();
  for (let i = 0; i < docs!.length; i += 2000) await kb.submit(owner, { reason: "load", ops: docs!.slice(i, i + 2000).map((d) => ({ op: "create", key: keyOf(d._id), kind: "article", title: "Text", data: { summary: d.title || "", body: d.text || "-" } })) });
  for (const j of judged!) if (+j.score > 0) { const q = String(j["query-id"]); if (!right.has(q)) right.set(q, new Map()); right.get(q)!.set(keyOf(String(j["corpus-id"])), +j.score); }
  const text = new Map(asked!.map((q) => [String(q._id), q.text as string])), ids = Object.keys(words[set]!);
  const score = async (also: (id: string) => string[] | undefined) => {
    let found = 0, order = 0;
    for (const id of ids) {
      const want = right.get(id)!, got = (await kb.search(owner, text.get(id)!, { limit: 10, also: also(id) })).map((h) => h.key);
      if (process.env.AKB_RANKINGS) rankings.push(JSON.stringify([set, id, !!also(id), got]));
      const gain = (list: number[]) => list.slice(0, 10).reduce((a, g, i) => a + (2 ** g - 1) / Math.log2(i + 2), 0);
      found += got.filter((k) => want.has(k)).length / want.size;
      order += gain(got.map((k) => want.get(k) ?? 0)) / gain([...want.values()].sort((a, b) => b - a));
    }
    return [found / ids.length, order / ids.length].map((x) => Number(x.toFixed(3)));
  };
  const [a, b] = await score(() => undefined), [c, d] = await score((id) => words[set]![id]);
  out[set] = { texts: docs!.length, questions: ids.length, "recall@10": a, "with also": c, "nDCG@10": b, "with also ": d };
  await kb.close();
}
console.table(out);
if (process.env.AKB_RANKINGS) writeFileSync(process.env.AKB_RANKINGS, rankings.join("\n") + "\n");
