import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packClient } from "./pack";

test("packed client exposes the optional framework adapters", async () => {
  const out = mkdtempSync(join(tmpdir(), "eden-pack-"));
  try {
    await packClient(out);
    const manifest = JSON.parse(readFileSync(join(out, "package.json"), "utf8")) as {
      exports?: Record<string, { default?: string; types?: string }>;
      peerDependencies?: Record<string, string>;
    };
    expect(manifest.exports?.["./ai-sdk"]).toEqual({
      types: "./types/client/src/ai-sdk.d.ts",
      default: "./ai-sdk.js",
    });
    expect(manifest.exports?.["./langchain"]).toEqual({
      types: "./types/client/src/langchain.d.ts",
      default: "./langchain.js",
    });
    expect(manifest.exports?.["./openai-agents"]).toEqual({
      types: "./types/client/src/openai-agents.d.ts",
      default: "./openai-agents.js",
    });
    expect(manifest.peerDependencies?.ai).toBeUndefined();
    expect(manifest.peerDependencies?.langchain).toBeUndefined();
    expect(manifest.peerDependencies?.["@openai/agents"]).toBeUndefined();
    expect(readFileSync(join(out, "ai-sdk.js"), "utf8")).toContain('from "ai"');
    expect(readFileSync(join(out, "langchain.js"), "utf8")).toContain('from "langchain"');
    expect(readFileSync(join(out, "openai-agents.js"), "utf8")).toContain('from "@openai/agents"');
    expect(readFileSync(join(out, "types/client/src/ai-sdk.d.ts"), "utf8")).toContain("edenSession");
    expect(readFileSync(join(out, "types/client/src/langchain.d.ts"), "utf8")).toContain("edenMiddleware");
    expect(readFileSync(join(out, "types/client/src/openai-agents.d.ts"), "utf8")).toContain("edenOpenAIAgents");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
