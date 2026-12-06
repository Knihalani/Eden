import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { generate } from "./embed-agent-assets";

test("the embedded agent assets are fresh against the sources of truth", () => {
  // The compiled binary carries these bytes and nothing else: a hook or client change that does
  // not regenerate here ships the old integration to every new install.
  const onDisk = readFileSync("packages/server/src/local-agent-assets.generated.json", "utf8");
  expect(onDisk).toBe(generate());
});
