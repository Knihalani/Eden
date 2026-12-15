import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  test("an in-process ONNX encoder needs no endpoint, and is never set beside an endpoint's model (D2364)", () => {
    const dir = mkdtempSync(join(tmpdir(), "eden-onnx-env-"));
    const bert = { type: "WordPiece", unk_token: "[UNK]", vocab: { "[UNK]": 0, "[CLS]": 1, "[SEP]": 2 } };
    writeFileSync(
      join(dir, "tokenizer.json"),
      JSON.stringify({ pre_tokenizer: { type: "BertPreTokenizer" }, model: bert }),
    );
    writeFileSync(join(dir, "model.onnx"), "");
    const roles = modelRolesFromEnv({ EDEN_EMBED_ONNX: dir }, undefined, local, embedder([]));
    expect(roles.semantic?.id.startsWith("onnx:")).toBe(true);
    expect(roles.reader).toBeNull();
    expect(() =>
      modelRolesFromEnv(
        { EDEN_EMBED_ONNX: dir, EDEN_EMBED_BASE_URL: "http://embed.local/v1", EDEN_EMBED_MODEL: "e" },
        undefined,
        local,
        embedder([]),
      ),
    ).toThrow("not both");
    expect(() =>
      modelRolesFromEnv({ EDEN_EMBED_ONNX: join(dir, "missing") }, undefined, local, embedder([])),
    ).toThrow();
  });

  test("an in-process cross-encoder rides beside any roles, or none (D2366)", () => {
    const dir = mkdtempSync(join(tmpdir(), "eden-onnx-ce-env-"));
    const bert = { type: "WordPiece", unk_token: "[UNK]", vocab: { "[UNK]": 0, "[CLS]": 1, "[SEP]": 2 } };
    writeFileSync(
      join(dir, "tokenizer.json"),
      JSON.stringify({ pre_tokenizer: { type: "BertPreTokenizer" }, model: bert }),
    );
    writeFileSync(join(dir, "model.onnx"), "");
    const alone = modelRolesFromEnv({ EDEN_RERANK_ONNX: dir }, undefined, local, embedder([]));
    expect(alone.crossEncoder?.id.startsWith("onnx-ce:")).toBe(true);
    expect(alone.semantic).toBeNull();
    expect(alone.reader).toBeNull();
    const beside = modelRolesFromEnv({ EDEN_RERANK_ONNX: dir, EDEN_EMBED_ONNX: dir }, undefined, local, embedder([]));
    expect(beside.crossEncoder).toBeDefined();
    expect(beside.semantic?.id.startsWith("onnx:")).toBe(true);
    expect(modelRolesFromEnv({}, undefined, local, embedder([])).crossEncoder).toBeUndefined();
    expect(() =>
      modelRolesFromEnv({ EDEN_RERANK_ONNX: join(dir, "missing") }, undefined, local, embedder([])),
    ).toThrow();
  });
});
