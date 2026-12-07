import { describe, expect, test } from "bun:test";
import type { AgentEvent } from "@eden/protocol";
import { checkEngineConfig } from "./config-check";
import { DEFAULT_CONFIG } from "./config";
import { CORE_CONFIG } from "./parts";
import type { PushPoolReport } from "./partner";
import type { TurnGate } from "./turn-gate";
import { handedWith, item, NOW, pushSetup, ref, saying } from "./push-check.fixture";

// `pushAsk` (D1985): a turn that asks starts an opened push when nothing started one — the questions the turn
// gate stays silent on, and the ones whose rule start it vetoed. The candidates' own gate decides whether
// anything goes, so silence stays the default.

const ITEMS = [
  // Shares the question's words and is constraint-worded: it opens the candidates' gate.
  item("wifi", "Wifi", "The wifi password must not be shared: keep it off messages going out."),
  item("net", "Broadband", "Your broadband plan renews in March."),
];
const says = (yes: string[]) => saying(yes, "the question");

/** A gate stand-in reading every turn the same kind (the shipped weights stay the default). */
const fakeGate = (kind: string, needs = false) =>
  ({
    read: () => ({ needs, kind, logit: -1 }),
  }) as unknown as TurnGate;

const setup = pushSetup(ITEMS);
const gated = { pushOpen: true, pushIndirect: true, pushGate: true, pushCandidates: 5 };
const QUESTION = "What's the wifi password?";
const STATEMENT = "The wifi password was changed last month.";
const handed = handedWith(QUESTION);

describe("pushAsk (D1985): a turn that asks starts an opened push", () => {
  test("on in the default, out with the part `ask`", () => {
    expect(DEFAULT_CONFIG.pushAsk).toBe(true);
    expect(CORE_CONFIG.pushAsk).toBe(false);
    expect(() => checkEngineConfig({ pushAsk: true })).not.toThrow();
  });

  test("off: a question the rule and gate leave alone starts no push", async () => {
    const pools: PushPoolReport[] = [];
    await handed(setup(gated, says(["Wifi"]), pools));
    expect(pools.length).toBe(0);
  });

  test("on: it starts one and the candidates' gate decides", async () => {
    const pools: PushPoolReport[] = [];
    const ids = await handed(setup({ ...gated, pushAsk: true }, says(["Wifi"]), pools));
    expect(pools.length).toBeGreaterThan(0);
    expect(ids).toEqual(["mail:wifi"]);
  });

  test("a pool with nothing constraint-like stays silent: the start adds no false fire", async () => {
    const plain = [item("receipt", "Wifi receipt", "Your wifi receipt for September."), ITEMS[1]!];
    const pools: PushPoolReport[] = [];
    const ids = await handed(setup({ ...gated, pushAsk: true }, says([]), pools, plain));
    expect(pools.length).toBeGreaterThan(0);
    expect(ids).toEqual([]);
  });

  test("a statement, a draft and chatter start none", async () => {
    for (const text of [STATEMENT]) {
      const pools: PushPoolReport[] = [];
      await handed(setup({ ...gated, pushAsk: true }, says(["Wifi"]), pools), text);
      expect(pools.length).toBe(0);
    }
    const p = setup({ ...gated, pushAsk: true }, says(["Wifi"]));
    const r = await p.observe({ ...ref, at: NOW, kind: "user_message", text: QUESTION, draft: true } as AgentEvent);
    expect(r.injection ?? null).toBeNull();
  });

  test("the gate's chatter reading holds back a question mark", async () => {
    const pools: PushPoolReport[] = [];
    await handed(setup({ ...gated, pushAsk: true }, says(["Wifi"]), pools, ITEMS, fakeGate("chatter")), "you ok?");
    expect(pools.length).toBe(0);
  });

  test("the chatter reading yields to a question naming a typed entity (D2212)", async () => {
    // The measured production failure: the tiny gate reads "Have I been in touch with Semil Shah?" as chatter at
    // logit −6, and the veto refused the question's shape — no retrieval at all while the person's threads sat
    // unretrieved. Banter names no typed entity, so "you ok?" stays held back (the test above).
    const pools: PushPoolReport[] = [];
    await handed(
      setup({ ...gated, pushAsk: true }, says(["Wifi"]), pools, ITEMS, fakeGate("chatter")),
      "Have I been in touch with Semil Shah about the wifi password?",
    );
    expect(pools.length).toBeGreaterThan(0);
  });

  test("the gate's ask reading starts one where the shape lacks a mark", async () => {
    const pools: PushPoolReport[] = [];
    const ids = await handed(
      setup({ ...gated, pushAsk: true }, says(["Wifi"]), pools, ITEMS, fakeGate("ask")),
      "the wifi password",
    );
    expect(pools.length).toBeGreaterThan(0);
    expect(ids).toEqual(["mail:wifi"]);
  });

  test("with no gate the question's shape alone decides (fail open)", async () => {
    const pools: PushPoolReport[] = [];
    const ids = await handed(setup({ ...gated, pushAsk: true }, says(["Wifi"]), pools, ITEMS, null), QUESTION);
    expect(ids).toEqual(["mail:wifi"]);
    const quiet: PushPoolReport[] = [];
    await handed(setup({ ...gated, pushAsk: true }, says(["Wifi"]), quiet, ITEMS, null), STATEMENT);
    expect(quiet.length).toBe(0);
  });
});
