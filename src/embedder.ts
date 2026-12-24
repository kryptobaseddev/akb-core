import type { Embedder } from "./engine.ts";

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
        method: "POST", signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
        headers: { "content-type": "application/json", ...(o.key ? { authorization: `Bearer ${o.key}` } : {}), ...o.headers },
        body: JSON.stringify({ model: o.model, input, ...(o.dimensions ? { dimensions: o.dimensions } : {}) }),
      });
      if (!r.ok) throw new Error(`the embedding service answered ${r.status}`);
      const { data } = await r.json() as { data?: { index?: number; embedding: number[] }[] };
      const out: number[][] = [];
      data?.forEach((d, i) => { out[d.index ?? i] = d.embedding; });
      if (out.length !== texts.length || texts.some((_, i) => !Array.isArray(out[i]) || !out[i]!.length)) throw new Error("the embedding service did not return one vector per text");
      return out;
    },
  };
}
