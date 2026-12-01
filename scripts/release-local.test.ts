import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The release example is a smoke test users run after extracting the archive. Its sources.json uses file sources, so
// staging only the config without the data directory would produce a successful but empty first run.
test("release:local stages the example's local-file data", () => {
  const src = readFileSync(join(import.meta.dir, "release-local.ts"), "utf8");
  const copies = /for \(const f of \[(\s*"agent\.ts"[^\]]+)\]\)/.exec(src)?.[1] ?? "";
  expect(copies).toContain('"data"');
  expect(copies).toContain('"agent.py"');
  expect(src).toContain("cpSync(from, join(dest, f), { recursive: true })");
  expect(src).not.toContain("static-source format");
});
