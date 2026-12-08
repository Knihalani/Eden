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

// D2228: the sender's evidence reads the same subsumption correction the entity flag does (D2216). The expansion of
// a multi-word entity grows its lone common-word fragments ("cloud" of "Impossible Cloud GmbH"), the entity hit's
// filter drops them — and the unfiltered list reached the sender match anyway, so every cloud vendor's own mail
// (Google Cloud, GCP, Cyso Cloud) wore the sender bonus built for the one vendor the request names. Measured on the
// real corpus: "what did I last pay Impossible Cloud GmbH?" filled its answer with cloud-programme threads, every
// one sender-flagged through the fragment, the vendor's receipt ranked behind them all.
describe("the sender match reads the subsumption correction (D2228)", () => {
  const IC_RECEIPT = item(
    "icr",
    "Your receipt from Impossible Cloud GmbH",
    "Subject: Your receipt from Impossible Cloud GmbH #2648-3270\nFrom: Impossible Cloud GmbH <invoice@stripe.com>\nDate: Sun, 1 Nov 2026\n\nReceipt from Impossible Cloud GmbH €7.99 Paid on November 1, 2026.",
    2,
  );
  const GC_NOISE = item(
    "gcn",
    "Working with Google on a program",
    "Subject: Re: Working with Google on a program for founders\nFrom: Google Cloud Startup Support <startups@google.com>\n\nThanks for the call about the cloud credits program. What did you pay for the support you got?",
    2,
  );

  test("a sender holding only the entity's fragment word is not the vendor: Google Cloud is not Impossible Cloud", async () => {
    const p = setup([GC_NOISE, IC_RECEIPT]);
    const answer = await p.ask({ ...ref(), question: "What did I last pay Impossible Cloud GmbH?" });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites).toContain("mail:icr");
    expect(cites.indexOf("mail:icr")).toBeLessThan(cites.indexOf("mail:gcn") === -1 ? 99 : cites.indexOf("mail:gcn"));
  });
});
