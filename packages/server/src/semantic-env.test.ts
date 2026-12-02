import { describe, expect, test } from "bun:test";
import type { Embedder, LocalEmbedderOptions, LocalModelOptions, Model } from "@eden/llm";
import { modelRolesFromEnv } from "./models";

const nullModel = (_options: unknown): Model => ({ id: "null", chat: async () => Promise.reject(new Error("unused")) });

describe("embedding endpoint configuration", () => {
  const embedder =
    (seen: LocalEmbedderOptions[]) =>
    (options: LocalEmbedderOptions): Embedder => {
      seen.push(options);
      return { id: "embed", embed: async (texts) => texts.map(() => [1]) };
    };
  const local = (_options: LocalModelOptions) => nullModel(_options);

  test("a separate embedding origin does not receive the chat key", () => {
    const seen: LocalEmbedderOptions[] = [];
    modelRolesFromEnv(
      {
        EDEN_MODEL_BASE_URL: "http://chat.local/v1",
        EDEN_MODEL: "chat",
        EDEN_MODEL_API_KEY: "chat-key",
        EDEN_EMBED_BASE_URL: "http://embed.local/v1",
        EDEN_EMBED_MODEL: "embed",
      },
      undefined,
      local,
      embedder(seen),
    );
    expect(seen[0]?.apiKey).toBeUndefined();
  });

  test("the same endpoint inherits the chat key, and an embedding-only endpoint starts without chat roles", () => {
    const same: LocalEmbedderOptions[] = [];
    modelRolesFromEnv(
      {
        EDEN_MODEL_BASE_URL: "http://ollama.local/v1",
        EDEN_MODEL: "chat",
        EDEN_MODEL_API_KEY: "k",
        EDEN_EMBED_MODEL: "embed",
      },
      undefined,
      local,
      embedder(same),
    );
    expect(same[0]?.apiKey).toBe("k");

    const only: LocalEmbedderOptions[] = [];
    const roles = modelRolesFromEnv(
      { EDEN_EMBED_BASE_URL: "http://embed.local/v1", EDEN_EMBED_MODEL: "embed" },
      undefined,
      local,
      embedder(only),
    );
    expect(roles.semantic).not.toBeNull();
    expect(roles.reader).toBeNull();
    expect(only[0]?.baseUrl).toBe("http://embed.local/v1");
  });

  test("OpenRouter chat roles survive a separate embedding endpoint", () => {
    const seen: LocalEmbedderOptions[] = [];
    const roles = modelRolesFromEnv(
      {
        OPENROUTER_API_KEY: "or-key",
        EDEN_EMBED_BASE_URL: "http://embed.local/v1",
        EDEN_EMBED_MODEL: "embed",
        EDEN_EMBED_API_KEY: "embed-key",
      },
      undefined,
      local,
      embedder(seen),
    );
    expect(roles.reader).not.toBeNull();
    expect(roles.cards).not.toBeNull();
    expect(roles.semantic).not.toBeNull();
    expect(seen[0]?.apiKey).toBe("embed-key");
    expect(roles.scrub?.("or-key embed-key")).toBe("[key] [key]");
  });

  test("an embedding endpoint must be an http(s) URL", () => {
    for (const env of [
      { EDEN_EMBED_BASE_URL: "localhost:11434/v1", EDEN_EMBED_MODEL: "embed" },
      {
        OPENROUTER_API_KEY: "or-key",
        EDEN_EMBED_BASE_URL: "localhost:11434/v1",
        EDEN_EMBED_MODEL: "embed",
      },
    ]) {
      expect(() => modelRolesFromEnv(env, undefined, local, embedder([]))).toThrow(/must be http or https/);
    }
  });
});
