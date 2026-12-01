import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packClient } from "./pack";

test("packed client exposes the optional AI SDK adapter", async () => {
  const out = mkdtempSync(join(tmpdir(), "eden-pack-"));
  try {
    await packClient(out);
    const manifest = JSON.parse(readFileSync(join(out, "package.json"), "utf8")) as {
      exports?: Record<string, { default?: string; types?: string }>;
      peerDependenciesMeta?: { ai?: { optional?: boolean } };
    };
    expect(manifest.exports?.["./ai-sdk"]).toEqual({
      types: "./types/client/src/ai-sdk.d.ts",
      default: "./ai-sdk.js",
    });
    expect(manifest.peerDependenciesMeta?.ai?.optional).toBe(true);
    expect(readFileSync(join(out, "ai-sdk.js"), "utf8")).toContain('from "ai"');
    expect(readFileSync(join(out, "types/client/src/ai-sdk.d.ts"), "utf8")).toContain("edenSession");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
