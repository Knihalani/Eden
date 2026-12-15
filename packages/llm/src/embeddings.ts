/**
 * A plain OpenAI-compatible embeddings endpoint (`POST <baseUrl>/embeddings`): Ollama, LM Studio,
 * vLLM, or a local embedding front. Like `LocalModel`, no provider-specific fields are sent and the
 * base URL may carry a query string. The caller owns batching and privacy; this client only validates
 * shape well enough that a server bug cannot silently poison a vector index.
 */
export interface Embedder {
  readonly id: string;
  /**
   * Prepended to a search query before it is embedded, never to an item (D2365): retrieval encoders trained with an
   * instruction (bge's "Represent this sentence for searching relevant passages: ") read queries through it.
   */
  readonly queryPrefix?: string;
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
}

export interface LocalEmbedderOptions {
  /** The endpoint's base URL including its version path (`http://localhost:11434/v1`). */
  baseUrl: string;
  /** The embedding model name the endpoint serves (`qwen3-embedding:4b`, `nomic-embed-text`, …). */
  model: string;
  /** Sent as `Authorization: Bearer` when set; keyless local servers need none. */
  apiKey?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** The model's query instruction, if it was trained with one (`Embedder.queryPrefix`). */
  queryPrefix?: string;
}

export const LOCAL_EMBED_TIMEOUT_MS = 60_000;

export class LocalEmbedder implements Embedder {
  readonly id: string;
  readonly queryPrefix?: string;
  private readonly url: string;

  constructor(private readonly options: LocalEmbedderOptions) {
    this.id = options.model;
    if (options.queryPrefix) this.queryPrefix = options.queryPrefix;
    const u = new URL(options.baseUrl);
    u.pathname = u.pathname.replace(/\/+$/, "") + "/embeddings";
    this.url = u.toString();
  }

  async embed(texts: string[], outer?: AbortSignal): Promise<number[][]> {
    if (texts.length === 0) return [];
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? LOCAL_EMBED_TIMEOUT_MS);
    const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;
    const res = await (this.options.fetch ?? fetch)(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: this.options.model, input: texts }),
      signal,
    });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 300);
      throw new Error(`local-embedder ${res.status}: ${text}`);
    }
    const data = (await res.json()) as { data?: { embedding?: unknown }[] };
    const rows = data.data;
    if (!Array.isArray(rows) || rows.length !== texts.length) {
      throw new Error(`local-embedder: ${rows?.length ?? 0} vectors for ${texts.length} inputs`);
    }
    return rows.map((row, i) => {
      if (!Array.isArray(row.embedding) || row.embedding.length === 0)
        throw new Error(`local-embedder: vector ${i} missing`);
      if (row.embedding.some((x) => typeof x !== "number" || !Number.isFinite(x)))
        throw new Error(`local-embedder: vector ${i} is non-finite`);
      const vector = row.embedding as number[];
      return vector;
    });
  }
}
