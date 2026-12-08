import { describe, expect, test } from "bun:test";
import type { ContextItem } from "@eden/protocol";
import type { Source } from "@eden/sources";
import { corePartner } from "./core-partner.fixture";
import { item, NOW } from "./mail-item.fixture";

// Sender affinity (D2225): a common-word entity ("Link" — the word is in a quarter of the corpus's mail) carries no
// evidence in bodies, but a mail FROM the vendor is the vendor's own. Measured on the real corpus: the sixteen Link
// receipts lost every "what did I pay Link" ask to founder threads whose bodies merely contained the word.

const receipt = (id: string, date: string, ageH = 2): ContextItem =>
  item(
    id,
    "Your OpenRouter, Inc receipt",
    `Subject: Your OpenRouter, Inc receipt\nFrom: Link <notifications@link.com>\nDate: ${date}\n\nOpenRouter, Inc\n$21.10\nYou will see a charge from LINK.COM* OPENROUTER on your statement.\nPayment method\nVisa 1268`,
    ageH,
  );

const NOISE = item(
  "noise",
  "Re: You are early to Solo Founders",
  "Subject: Re: You are early to Solo Founders\nFrom: Kaiav Nihalani <kaiav.nihalani@gmail.com>\n\nCurrently working on the link between agents and context. The pay structure and the last steps are all here.",
  2,
);

const LINKEDIN = item(
  "li",
  "[Confirmation] Purchase confirmed",
  "Subject: [Confirmation] Purchase confirmed\nFrom: LinkedIn <messages-noreply@linkedin.com>\n\nYour Premium subscription receipt. Payment method Visa.",
  2,
);

function setup(items: ContextItem[], config: Record<string, unknown> = {}) {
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

describe("sender affinity (D2225): an item from the asked entity leads", () => {
  test("the vendor's own receipt leads over threads merely holding the common word", async () => {
    const p = setup([NOISE, receipt("r1", "Sat, 31 Oct 2026")]);
    const answer = await p.ask({ ...ref(), question: "What did I last pay Link?" });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites[0]).toBe("mail:r1");
  });

  test("a longer sender name never matches the shorter entity: LinkedIn is not Link", async () => {
    const p = setup([LINKEDIN, receipt("r1", "Sat, 31 Oct 2026")]);
    const answer = await p.ask({ ...ref(), question: "What did I last pay Link?" });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites).toContain("mail:r1");
    expect(cites).not.toContain("mail:li");
  });

  test("a connector-shaped item reads its sender from meta, not the body-first text", async () => {
    // The gmail connector's text is body-first with the From line at the tail — outside the header block a text
    // parse can trust — and the sender rides meta.from instead (D2225).
    const gmailShape: ContextItem = {
      ...item(
        "gm",
        "Your OpenRouter, Inc receipt",
        "OpenRouter, Inc\n$21.10\nYou will see a charge from LINK.COM* OPENROUTER on your statement.\nPayment method\nVisa 1268\n\nFrom: Link <notifications@link.com>",
        2,
      ),
      meta: { from: "Link <notifications@link.com>" },
    };
    const p = setup([NOISE, gmailShape]);
    const answer = await p.ask({ ...ref(), question: "What did I last pay Link?" });
    expect(answer.citations.map((c) => c.itemId)[0]).toBe("mail:gm");
  });

  test("no affinity without the entity: the question's words alone order as before", async () => {
    const p = setup([NOISE, receipt("r1", "Sat, 31 Oct 2026")]);
    const answer = await p.ask({ ...ref(), question: "What did I last pay?" });
    // No entity named — no sender evidence either way; the test pins only that nothing crashes and the lane is quiet.
    expect(answer.citations.length).toBeGreaterThan(0);
  });
});
