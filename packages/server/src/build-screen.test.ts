import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StaticSource } from "@eden/sources";

test("an mlp32 b2 that parses as a number remains accepted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eden-screen-"));
  const path = join(dir, "screen.json");
  // JSON has no Infinity literal, but a numeric exponent can overflow to Infinity; this was accepted before the
  // validation simplification because b2's check was typeof-only.
  writeFileSync(path, '{"dim":1,"arch":"mlp32","hidden":1,"W1":[[0]],"b1":[0],"W2":[0],"b2":1e999}');
  process.env.EDEN_SCREEN = path;
  const errors: string[] = [];
  const oldError = console.error;
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
  try {
    const { buildPartner } = await import(`./build.ts?screen-test=${Date.now()}`);
    const model = { id: "m", chat: async () => Promise.reject(new Error("unused")) };
    const embedder = { id: "e", embed: async (texts: string[]) => texts.map(() => [0]) };
    buildPartner({
      sources: async () => [new StaticSource("s", "S", [])],
      models: { semantic: embedder, reader: null, cards: model, cardsRetry: null, usdPerTenantDay: 1 },
      queryPlanner: "off",
      engine: { intent: false, sync: false, pushCandidates: 0 },
    });
  } finally {
    console.error = oldError;
    delete process.env.EDEN_SCREEN;
  }
  expect(errors).toEqual([]);
});
