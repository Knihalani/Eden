import { describe, expect, test } from "bun:test";
import { LocalEmbedder } from "./embeddings";

describe("LocalEmbedder", () => {
  test("posts the OpenAI embeddings shape and returns numeric vectors", async () => {
    const calls: { url: string; body: Record<string, unknown>; auth?: string }[] = [];
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        auth: new Headers(init?.headers).get("authorization") ?? undefined,
      });
      return Response.json({
        data: [{ embedding: [1, 0, 0] }, { embedding: [0, 1, 0] }],
      });
    }) as typeof fetch;
    const embedder = new LocalEmbedder({
      baseUrl: "http://localhost:11434/v1/",
      model: "embed",
      apiKey: "k",
      fetch: fetcher,
    });
    expect(await embedder.embed(["a", "b"])).toEqual([
      [1, 0, 0],
      [0, 1, 0],
    ]);
    expect(calls[0]).toEqual({
      url: "http://localhost:11434/v1/embeddings",
      body: { model: "embed", input: ["a", "b"] },
      auth: "Bearer k",
    });
  });

  test("rejects mismatched and non-finite vectors", async () => {
    const bad = new LocalEmbedder({
      baseUrl: "http://x/v1",
      model: "embed",
      fetch: (async () => Response.json({ data: [{ embedding: [Number.NaN] }] })) as unknown as typeof fetch,
    });
    await expect(bad.embed(["x"])).rejects.toThrow(/non-finite/);
    const short = new LocalEmbedder({
      baseUrl: "http://x/v1",
      model: "embed",
      fetch: (async () => Response.json({ data: [] })) as unknown as typeof fetch,
    });
    await expect(short.embed(["x"])).rejects.toThrow(/0 vectors for 1/);
  });
});
