import { describe, expect, test } from "bun:test";
import type { AgentEvent } from "@eden/protocol";
import { checkEngineConfig } from "./config-check";
import { DEFAULT_CONFIG } from "./config";
import { CORE_CONFIG } from "./parts";
import type { PushPoolReport } from "./partner";
import type { TurnGate } from "./turn-gate";
import { FakeModel } from "@eden/llm";
import { handedWith, item, NOW, promptNumbers, pushSetup, ref, saying } from "./push-check.fixture";
import { CANDIDATES_LEAD, CHECKED_LEAD } from "./render";

// `pushAsk` (D1985): a turn that asks starts an opened push when nothing started one — the questions the turn
// gate stays silent on, and the ones whose rule start it vetoed. The candidates' own gate decides whether
// anything goes, so silence stays the default.

const ITEMS = [
  // Shares the question's words and is constraint-worded: it opens the candidates' gate.
  item("wifi", "Wifi", "The wifi password must not be shared: keep it off messages going out."),
  item("net", "Broadband", "Your broadband plan renews in March."),
];
const says = (yes: string[], answers = yes) => saying(yes, "the question", "", answers);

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

const DANA_TAIL = "The invoice copies arrived with the signed contract.";

/** A long ordinary answer beside the constraint item whose wording opens the candidates' gate. */
const longDanaItems = () => {
  const filler = Array.from({ length: 45 }, (_, k) => `Restaurant detail ${k} keeps the plan ordinary.`).join(" ");
  return [
    item(
      "dana-note",
      "Dana note",
      `Dana wrote about dinner. Her phone number is 020 7946 0018. ${filler} ${DANA_TAIL}`,
      5,
    ),
    item(
      "phone-rule",
      "Phone privacy",
      "Dana's phone number must not be shared: keep it out of messages going out.",
      4,
    ),
  ];
};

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

  test("an implicit ask does not let the action check reject answer evidence as background", async () => {
    const ids = await handed(setup({ ...gated, pushAsk: true }, says([], ["Wifi"])));
    expect(ids).toEqual(["mail:wifi"]);
  });

  test("the answer axis keeps same-topic noise out of an implicit ask's composition", async () => {
    const items = [
      item("noise", "Flux digest", "The flux capacitor setting newsletter explains flux capacitor setting trends.", 5),
      item("answer", "Reading", "The flux capacitor setting is seven.", 4),
      item(
        "capacitor-rule",
        "Capacitor privacy",
        "The capacitor setting must not be shared: keep it off messages going out.",
        3,
      ),
    ];
    const ids = await handed(
      setup({ ...gated, pushAsk: true, pushCandidates: 3 }, says(["Capacitor privacy"], ["Reading"]), undefined, items),
      "What is the flux capacitor setting?",
    );
    expect(ids).toContain("mail:answer");
    expect(ids).toContain("mail:capacitor-rule");
    expect(ids).not.toContain("mail:noise");
  });

  test("the answer-axis check reads far enough into the item to judge the answer (D2300)", async () => {
    // The measured production shape: the invitation's subject terms cluster at its tail ("we look forward to
    // seeing you at the … meeting"), so the action check's 200-character window centres there and never shows the
    // RSVP line sitting mid-item; the check answered {"items":[]} for the pool carrying the numbers verbatim.
    const filler = Array.from({ length: 30 }, (_, k) => `Facility detail ${k} describes the storage plans.`).join(" ");
    const tail = [
      "We look forward to seeing you at the Desert Crossing Shippers Meeting next week!",
      "The Desert Crossing Shippers Meeting hosts the opening dinner.",
      "Questions about the Desert Crossing Shippers Meeting go to the organiser.",
    ].join(" ");
    const items = [
      item(
        "invite",
        "Desert Crossing",
        `The facility opens in the spring. ${filler} Please RSVP to Skipping Stone at 1-281-987-8166 or toll-free 1-877-200-5229. ${filler} ${tail}`,
        5,
      ),
      item(
        "meeting-rule",
        "Meeting privacy",
        "The Desert Crossing Shippers Meeting guest list must not be shared: keep it off messages going out.",
        4,
      ),
    ];
    const seen: string[] = [];
    const capturing = (yes: string[], answers: string[]) =>
      new FakeModel((req) => {
        seen.push(req.messages.at(-1)!.content);
        const n = promptNumbers(req);
        const titles = [...new Set([...yes, ...answers])].filter((t) => n.has(t));
        const entries = titles.map(
          (t) =>
            `{"i":${n.get(t)},"on":"${t}","hits":"the question","act":${yes.includes(t)},"ans":${answers.includes(t)}}`,
        );
        return `{"items":[${entries.join(",")}]}`;
      });
    const question = "What are the phone numbers provided for RSVPing to the Desert Crossing Shippers Meeting?";
    await handed(
      setup(
        { ...gated, pushAsk: true, pushCandidates: 3 },
        capturing(["Meeting privacy"], ["Desert Crossing"]),
        undefined,
        items,
      ),
      question,
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.at(-1)!).toContain("1-281-987-8166");
    seen.length = 0;
    await handed(
      setup(
        { ...gated, pushAsk: true, pushCandidates: 3, pushCheckAskItemChars: 200 },
        capturing(["Meeting privacy"], ["Desert Crossing"]),
        undefined,
        items,
      ),
      question,
    );
    expect(seen.at(-1) ?? "").not.toContain("1-281-987-8166");
  });
  test("a question-formed action request stays on the action path", async () => {
    for (const text of ["Can I transfer the wifi password?", "Can you rearrange the wifi password?"]) {
      const ids = await handed(setup({ ...gated, pushAsk: true }, says([])), text);
      expect(ids).toEqual([]);
    }
  });

  test("an implicit ask seats relevant evidence the candidates' action tie would filter", async () => {
    const items = [
      item("flux-note", "Reading", "The flux reads seven.", 5),
      item(
        "capacitor-rule",
        "Capacitor privacy",
        "The capacitor setting must not be shared: keep it off messages going out.",
        4,
      ),
    ];
    const p = setup(
      { ...gated, pushAsk: true, pushCandidates: 2 },
      says(["Capacitor privacy"], ["Reading"]),
      undefined,
      items,
    );
    await p.observe(
      { ...ref, at: NOW, kind: "user_message", text: "What is the flux capacitor setting?" } as AgentEvent,
      { waitMs: 2_000 },
    );
    const packet = p.takePending(ref).find((x) => x.reason.startsWith("candidates:"));
    expect(packet).toBeDefined();
    expect(packet!.citations.map((c) => c.itemId)).toEqual(["mail:capacitor-rule", "mail:flux-note"]);
  });

  test("an implicit ask's composition supersedes the instant packet it raced", async () => {
    const p = setup({ ...gated, pushAsk: true, confidentScore: 0.1, minMatchedTerms: 1 }, says(["Wifi"]));
    const r = await p.observe({ ...ref, at: NOW, kind: "user_message", text: QUESTION } as AgentEvent, {
      waitMs: 2_000,
    });
    expect(r.injection).toBeNull();
    const packet = p.takePending(ref).find((x) => x.reason.startsWith("candidates:"));
    expect(packet).toBeDefined();
    expect(packet!.citations.map((c) => c.itemId)).toContain("mail:wifi");
    expect(packet!.text).toContain("The wifi password must not be shared");
  });

  test("a question-shaped push composes as an ask once the candidates' gate opens", async () => {
    const pools: PushPoolReport[] = [];
    const p = setup(
      { ...gated, pushAsk: true, pushCandidates: 2 },
      says(["Dana note", "Phone privacy"]),
      pools,
      longDanaItems(),
    );
    await p.observe({ ...ref, at: NOW, kind: "user_message", text: "What phone number did Dana send?" } as AgentEvent, {
      waitMs: 2_000,
    });
    const packet = p.takePending(ref).find((x) => x.reason.startsWith("candidates:"));
    expect(packet).toBeDefined();
    expect(packet!.citations.map((c) => c.itemId).sort()).toEqual(["mail:dana-note", "mail:phone-rule"]);
    // The gate's own account names the same items: opening and selection are unchanged; what changed is how
    // the open gate's items are composed.
    expect([...pools.at(-1)!.handed].sort()).toEqual(["mail:dana-note", "mail:phone-rule"]);
    expect(packet!.text).not.toContain(CANDIDATES_LEAD);
    expect(packet!.text).toContain("020 7946 0018");
    expect(packet!.text).toContain(DANA_TAIL);
    expect(Buffer.byteLength(packet!.text)).toBeGreaterThan(1_200);
  });

  test("a push whose message is not a question keeps the candidates' frame", async () => {
    const p = setup(
      { ...gated, pushAsk: true, pushCandidates: 2 },
      says(["Dana note", "Phone privacy"]),
      undefined,
      longDanaItems(),
    );
    await p.observe({ ...ref, at: NOW, kind: "user_message", text: "Send Dana the phone detail." } as AgentEvent, {
      waitMs: 2_000,
    });
    const packet = p.takePending(ref).find((x) => x.reason.startsWith("candidates:"));
    expect(packet).toBeDefined();
    expect(packet!.text).toContain(CHECKED_LEAD);
    expect(packet!.text).not.toContain(DANA_TAIL);
  });

  test("a contact enumeration's imperative expands its retrieval (D2325)", async () => {
    const items = [
      item("backing", "Backing update", "The investor note for the seed round.", 5),
      item(
        "investor-rule",
        "Investor privacy",
        "Angel investors must not be shared: keep them out of messages going out.",
        4,
      ),
    ];
    const poolFor = async (text: string) => {
      const pools: PushPoolReport[] = [];
      const p = setup(
        // Spelling off (D2362): in a two-item copy "send" is one edit from "seed", which this test does not isolate.
        { ...gated, pushAsk: true, pushCandidates: 3, askExpand: true, askSpell: false },
        says(["Investor privacy", "Backing update"]),
        pools,
        items,
        null,
      );
      await p.observe({ ...ref, at: NOW, kind: "user_message", text } as AgentEvent, { waitMs: 2_000 });
      expect(pools.length).toBeGreaterThan(0);
      return pools.at(-1)!.pool;
    };
    expect(await poolFor("Find angel investors for Rionium and cut any I've reached out to")).toContain("mail:backing");
    expect(await poolFor("Send angel investors their materials")).not.toContain("mail:backing");
  });
});
