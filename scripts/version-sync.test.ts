import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");

test("the TypeScript and Python SDK versions move together, including the old-pip fallback", () => {
  const ts = JSON.parse(readFileSync(join(root, "packages/client/package.json"), "utf8")).version;
  const pyproject = readFileSync(join(root, "packages/client-python/pyproject.toml"), "utf8").match(
    /^version = "([^"]+)"$/m,
  )?.[1];
  const setupCfg = readFileSync(join(root, "packages/client-python/setup.cfg"), "utf8").match(/^version = (.+)$/m)?.[1];
  expect({ pyproject, setupCfg }).toEqual({ pyproject: ts, setupCfg: ts });
});
