import { z } from "zod";
import type { Embedder } from "./engine.ts";
import { EMBED_PATIENCE } from "./limits.ts";
import { readJson } from "./util.ts";

/** The answer of an embedding service. Those that give no index answer in order. */
const Answer = z.object({ data: z.array(z.object({ index: z.number().int().min(0).nullish(), embedding: z.array(z.number()).min(1) })) });
export type ApiEmbedder = {
  /** The address that takes the texts, such as "https://api.openai.com/v1/embeddings" or a local server's "/v1/embeddings". */
  url: string;
  model: string;
  /** Sent as a bearer token. Read it from the environment; AKB never stores it. */
  key?: string;
  headers?: Record<string, string>;
  /** Shorter vectors, for models that offer them. */
  dimensions?: number;
  /** Put before a question, for models trained that way. Its model card says what to write. */
  questionPrefix?: string;
  /** How long to wait for one answer. Default 10 seconds; a search then goes by words alone. */
  timeoutMs?: number;
};

/**
 * Meaning search through any service that speaks the common embeddings format: OpenAI, Voyage, Mistral, Ollama, vLLM,
 * LM Studio and others. This is the only file that uses the network, and only when a host passes it to `openAkb`.
 */
export function apiEmbedder(o: ApiEmbedder): Embedder {
  // Vectors of another length or from another question format do not compare, so they are kept apart by name.
  const name = [o.model, o.dimensions].filter(Boolean).join("#");
  return {
    model: name,
    async embed(texts, use) {
      const input = use === "question" && o.questionPrefix ? texts.map((t) => o.questionPrefix + t) : texts;
      const r = await fetch(o.url, {
        method: "POST", signal: AbortSignal.timeout(o.timeoutMs ?? EMBED_PATIENCE),
        headers: { "content-type": "application/json", ...(o.key ? { authorization: `Bearer ${o.key}` } : {}), ...o.headers },
        body: JSON.stringify({ model: o.model, input, ...(o.dimensions ? { dimensions: o.dimensions } : {}) }),
      });
      if (!r.ok) throw new Error(`the embedding service answered ${r.status}`);
      const answer = Answer.safeParse(readJson(await r.text())), out: number[][] = [];
      if (answer.success) for (const [i, d] of answer.data.data.entries()) out[d.index ?? i] = d.embedding;
      if (out.length !== texts.length || texts.some((_, i) => !out[i])) throw new Error("the embedding service did not return one vector per text");
      return out;
    },
  };
}
