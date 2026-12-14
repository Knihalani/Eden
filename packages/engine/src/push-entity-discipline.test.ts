import { describe, expect, test } from "bun:test";
import { Budget } from "@eden/llm";
import type { AgentEvent, ContextItem } from "@eden/protocol";
import type { Source } from "@eden/sources";
import { corePartner } from "./core-partner.fixture";
import type { ContextPartner } from "./partner";
import { CORE_CONFIG } from "./parts";
import { item, NOW } from "./mail-item.fixture";
import { AskReader, type ReaderInput, type ReaderMaker } from "./reader";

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
      // The entity discipline under test, over the coverage-only score it was built on (both off since D2360).
      entityLead: true,
      askLexBlend: 0,
      groundedLead: true,
      staleSibling: true,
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

// D2227: the discipline reads whether the reader will READ, not whether it is wired — `readAsk` returns before any
// call for a question-shaped cue (no imperative, asks no blockers), so the production shape (askReader configured,
// a reader present) still has no model judgment downstream of a plain ask_context question, and lane seats outrank
// the entity evidence exactly as where no reader exists. Measured on the real corpus: "what did I last pay
// Impossible Cloud GmbH?" handed the answer five cloud-programme threads and never the vendor's own receipt, with
// three different models failing identically — model-independent because no model is ever asked.
describe("the entity discipline reads the reader's reading, not its wiring (D2227)", () => {
  function readerSetup() {
    const source: Source = {
      id: "mail",
      kind: "test",
      description: "Mail",
      search: async () => [NOISE, INVOICE],
    };
    const maker = new RecordingReader();
    const partner = corePartner({
      sources: async () => [source],
      now: () => NOW,
      config: {
        // The production shape: the reader configured and present, candidates off, no checker.
        entityLead: true,
        askReader: true,
        askReaderWaitMs: 2_000,
        pushCandidates: 0,
        pushCheck: false,
        confidentScore: 99,
        fallbackMatchedTerms: 99,
      },
      reader: new AskReader({ maker, budget: new Budget(), now: () => NOW }),
    });
    return { partner, maker };
  }

  test("a question-shaped ask cites the entity-holding item first even with the reader wired", async () => {
    const { partner } = readerSetup();
    const answer = await partner.ask({ ...ref(), question: REQUEST });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites).toContain("mail:inv");
    expect(cites.indexOf("mail:inv")).toBeLessThan(cites.indexOf("mail:noise"));
  });

  test("the reader is never called for the question shape, so nothing it holds overrides the discipline", async () => {
    const { partner, maker } = readerSetup();
    await partner.ask({ ...ref(), question: REQUEST });
    expect(maker.calls.length).toBe(0);
  });
});

class RecordingReader implements ReaderMaker {
  calls: ReaderInput[] = [];
  async read(input: ReaderInput) {
    this.calls.push(input);
    return { bears: [], costUsd: 0, usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 } };
  }
}

describe("the payment shape within the discipline (D2230)", () => {
  const RECEIPT = item(
    "receipt",
    "Your DigitalOcean invoice",
    "Your DigitalOcean Support invoice. Amount due: $42.00, payable on receipt.",
    400,
  );
  const CODE = item(
    "code",
    "Your DigitalOcean Support verification code",
    "Your DigitalOcean Support verification code is 488 123. It expires in ten minutes.",
    2,
  );

  test("a payment ask cites the payment-shaped entity item ahead of the vendor's newer payment-free mail", async () => {
    const p = setup([CODE, RECEIPT]);
    const answer = await p.ask({ ...ref(), question: "What did I last pay DigitalOcean Support?" });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites).toContain("mail:receipt");
    expect(cites.indexOf("mail:receipt")).toBeLessThan(cites.indexOf("mail:code"));
  });

  test("`paymentOrder` off: the payment ask keeps the plain newest-first ordering (the lane ablation, D2350)", async () => {
    const on = await setup([CODE, RECEIPT]).ask({ ...ref(), question: "What did I last pay DigitalOcean Support?" });
    const off = await setup([CODE, RECEIPT], { paymentOrder: false }).ask({
      ...ref(),
      question: "What did I last pay DigitalOcean Support?",
    });
    const onIds = on.citations.map((c) => c.itemId);
    const offIds = off.citations.map((c) => c.itemId);
    expect(onIds.indexOf("mail:receipt")).toBeLessThan(onIds.indexOf("mail:code"));
    // The temporal-last ordering predates the payment lane and stays: the vendor's newer mail leads.
    expect(offIds.indexOf("mail:code")).toBeLessThan(offIds.indexOf("mail:receipt"));
  });

  test("a comparative cost ask shapes payment-first though it names neither temporal nor payment verb (D2236)", async () => {
    const p = setup([CODE, RECEIPT]);
    const answer = await p.ask({ ...ref(), question: "Is DigitalOcean Support expensive?" });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites).toContain("mail:receipt");
    expect(cites.indexOf("mail:receipt")).toBeLessThan(cites.indexOf("mail:code"));
  });

  test("a non-payment temporal ask keeps the plain newest-first ordering", async () => {
    const p = setup([RECEIPT, CODE]);
    const answer = await p.ask({ ...ref(), question: "What was the last mail from DigitalOcean Support?" });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites).toContain("mail:code");
    expect(cites.indexOf("mail:code")).toBeLessThan(cites.indexOf("mail:receipt"));
  });
});

describe("the sender position within the payment shape (D2234)", () => {
  // Both payment-shaped, both entity-bearing, but only one is the vendor's own mail: the sender position is the
  // evidence the body cannot fake, and it leads though the noise is newer.
  const VENDOR_RECEIPT = item(
    "vreceipt",
    "Your DigitalOcean receipt",
    "Subject: Your DigitalOcean receipt\nFrom: DigitalOcean Support <support@digitalocean.com>\n\nYour DigitalOcean Support receipt. Amount: $42.00.",
    400,
  );
  const NOISE_SALE = item(
    "nsale",
    "DigitalOcean support stories: 20% off",
    "Paying for DigitalOcean Support stories? Our sale: everything $9.99 today only.",
    2,
  );

  test("the vendor's own payment mail leads payment-shaped noise though the noise is newer", async () => {
    const p = setup([NOISE_SALE, VENDOR_RECEIPT]);
    const answer = await p.ask({ ...ref(), question: "What did I last pay DigitalOcean Support?" });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites).toContain("mail:vreceipt");
    expect(cites.indexOf("mail:vreceipt")).toBeLessThan(cites.indexOf("mail:nsale"));
  });
});

describe("the multi-entity round-robin (D2266)", () => {
  // Both vendors' invoices hold the question's words, but DigitalOcean's hold more of them: coverage ordering seats
  // both of its invoices ahead of Cloudflare's, the round-robin each vendor's best first.
  const DO1 = item(
    "do1",
    "DigitalOcean invoice: droplets",
    "DigitalOcean invoice. What did you pay? $12.00 for droplets.",
    3,
  );
  const DO2 = item(
    "do2",
    "DigitalOcean invoice: volumes",
    "DigitalOcean invoice. What did you pay? $4.00 for volumes.",
    4,
  );
  const CF1 = item("cf1", "Cloudflare invoice", "Cloudflare invoice. Amount: $8.20.", 5);
  // Unrelated mail, so a word two invoices share is still rare evidence beside the one only Cloudflare's holds.
  const FILLER = Array.from({ length: 12 }, (_, i) => item(`f${i}`, `Garden note ${i}`, `Tomatoes, row ${i}.`, 6 + i));
  const QUESTION = "What did I pay DigitalOcean and Cloudflare?";

  test("each entity's best leads before any entity's second; `entityRoundRobin` off keeps the score order", async () => {
    const on = await setup([DO1, DO2, CF1, ...FILLER]).ask({ ...ref(), question: QUESTION });
    const off = await setup([DO1, DO2, CF1, ...FILLER], { entityRoundRobin: false }).ask({
      ...ref(),
      question: QUESTION,
    });
    const onIds = on.citations.map((c) => c.itemId);
    const offIds = off.citations.map((c) => c.itemId);
    expect(onIds.indexOf("mail:cf1")).toBe(1);
    // Off (the lane ablation, D2350): the higher-scored vendor's items both lead.
    expect(offIds.indexOf("mail:cf1")).toBe(2);
  });
});
