import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { ASK_CONTEXT_DESCRIPTION } from "../packages/protocol/src/describe";

const root = resolve(import.meta.dir, "..");

test("the TypeScript and Python ask tool descriptions match", () => {
  const probe = spawnSync(
    "python3",
    [
      "-c",
      "import json, sys; sys.path.insert(0, sys.argv[1]); from eden_client import ASK_CONTEXT_DESCRIPTION as d; print(json.dumps(d))",
      join(root, "packages/client-python"),
    ],
    { encoding: "utf8" },
  );
  expect(probe.status).toBe(0);
  expect(JSON.parse(probe.stdout)).toBe(ASK_CONTEXT_DESCRIPTION);
});
