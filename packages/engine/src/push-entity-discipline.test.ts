import { describe, expect, test } from "bun:test";
import type { AgentEvent, ContextItem } from "@eden/protocol";
import type { Source } from "@eden/sources";
import { corePartner } from "./core-partner.fixture";
import type { ContextPartner } from "./partner";
import { CORE_CONFIG } from "./parts";
import { item, NOW } from "./mail-item.fixture";

// D2216: where no model judgment reads the pool — the candidates' push makes no reader call — candidates holding
// the request's entity lead in their existing order. Measured on the real corpus: entity-free noise sharing the
// question's common words outranked the vendor's own invoices, and the candidates packet never reached them.

const REQUEST = "What did I last pay DigitalOcean Support? Give the amount.";

/** The vendor's own invoices hold the whole entity; the noise threads hold only its common words. */
const INVOICE = item(
  "inv",
  "Your DigitalOcean invoice",
  "Your DigitalOcean Support invoice for October is available. Amount due: $42.00, payable on receipt.",
  3,
);
const NOISE = item(
  "noise",
  "Paying it forward",
  "What did you pay for the support you got? Give back: the amount matters less than the thanks.",
  2,
);

function setup(items: ContextItem[], config: Partial<typeof CORE_CONFIG> = {}) {
  const source: Source = {
    id: "mail",
    kind: "test",
    description: "Mail",
    search: async () => items,
  };
  return corePartner({
    sources: async () => [source],
    now: () => NOW,
    config: {
      // The candidates' shape: no reader and no checker, so no model judgment reads the pool downstream.
      askReader: false,
      readerPush: false,
      pushCandidates: 3,
      pushCheck: false,
      confidentScore: 99,
      fallbackMatchedTerms: 99,
      ...config,
    },
  });
}

const ref = () => ({ tenantId: "t", userId: "u1", sessionId: "s1" });
const say = (p: ContextPartner, text: string) =>
  p.observe({ ...ref(), at: NOW, kind: "user_message", text } as AgentEvent, { waitMs: 2_000 });

describe("the candidates' entity discipline (D2216)", () => {
  test("the ask's answer cites the entity-holding item ahead of noise sharing the question's common words", async () => {
    const p = setup([NOISE, INVOICE]);
    const answer = await p.ask({ ...ref(), question: REQUEST });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites).toContain("mail:inv");
    expect(cites).toContain("mail:noise");
    expect(cites.indexOf("mail:inv")).toBeLessThan(cites.indexOf("mail:noise"));
  });

  test("nothing leaves the pool: an entity-free item that bears on the words still answers", async () => {
    const p = setup([INVOICE, NOISE]);
    const answer = await p.ask({ ...ref(), question: REQUEST });
    expect(answer.citations.map((c) => c.itemId)).toContain("mail:noise");
  });
});
