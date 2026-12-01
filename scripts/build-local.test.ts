import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// D1969 is a distribution contract, not a preference: the standalone binary starts in tens of milliseconds because
// module loading uses precompiled bytecode. When the entry point moved to local-main this flag was dropped silently.
test("build:local compiles eden-local with bytecode", () => {
  const src = readFileSync(join(import.meta.dir, "build-local.ts"), "utf8");
  expect(src).toContain('"--bytecode"');
  expect(src.indexOf('"--bytecode"')).toBeLessThan(src.indexOf('"packages/server/src/local-main.ts"'));
});
