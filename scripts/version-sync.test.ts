import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");

test("the TypeScript and Python SDK versions move together, including the lockfile and old-pip fallback", () => {
  const ts = JSON.parse(readFileSync(join(root, "packages/client/package.json"), "utf8")).version;
  const pyproject = readFileSync(join(root, "packages/client-python/pyproject.toml"), "utf8").match(
    /^version = "([^"]+)"$/m,
  )?.[1];
  const setupCfg = readFileSync(join(root, "packages/client-python/setup.cfg"), "utf8").match(/^version = (.+)$/m)?.[1];
  const lock = readFileSync(join(root, "bun.lock"), "utf8").match(
    /"packages\/client": \{\s+"name": "@eden\/client",\s+"version": "([^"]+)"/,
  )?.[1];
  expect({ pyproject, setupCfg, lock }).toEqual({ pyproject: ts, setupCfg: ts, lock: ts });
});
