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
      // The entity discipline under test (off in the default since D2360).
      entityLead: true,
      ...config,
    },
  });
}

const ref = () => ({ tenantId: "t", userId: "u1", sessionId: "s1" });

describe("sender rarity (D2296): a corpus-common sender's bonus scales with what its evidence is worth", () => {
  // Measured on a 675-mail corpus: the mailbox owner's own name, borne by 80% of items, rode the flat sender
  // bonus past the unique mail matching eight of the question's nine terms — noise from the owner with three
  // common words outranked the answer. Beside the question's rare terms the owner's evidence is worth nothing.
  const owner = "Watson, Kimberly <kimberly.watson@example.com>";
  const ownerMail = (id: string, text: string, ageH = 2): ContextItem =>
    item(id, "A note from Kimberly", `Subject: A note from Kimberly\nFrom: ${owner}\n\n${text}`, ageH);
  const filler = Array.from({ length: 8 }, (_, k) =>
    ownerMail(
      `f${k}`,
      "Kimberly Watson here with the weekly office update on filings and scheduling for the team.",
      3 + k,
    ),
  );
  const NOISE_OWNED = ownerMail("owned", "I am beginning to pursue it, as we discussed — David will know more.", 2);
  const ANSWER = item(
    "answer",
    "FW: Pemex/Enron/KMI LOI",
    "Subject: FW: Pemex/Enron/KMI LOI\nFrom: Matney, David <david_matney@kindermorgan.example>\n\nKim, sorry I have not replied. In my absence I will see if Bruce Page can pursue getting the LOI to you. Our attorney is still on vacation.",
    4,
  );
  test("the rare-term answer leads over owner-sent noise sharing the question's common words", async () => {
    const p = setup([...filler, NOISE_OWNED, ANSWER]);
    const answer = await p.ask({
      ...ref(),
      question: "Who is David Matney considering to pursue getting the LOI to Kimberly Watson in his absence?",
    });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites[0]).toBe("mail:answer");
  });
  test("a rare sender's own mail keeps the full bonus beside a rare request", async () => {
    // The vendor the bonus was built for (D2225): the entity is the rarest evidence the question has, and its
    // own mail leads as before.
    const p = setup([...filler, NOISE_OWNED, ANSWER, receipt("r1", "Sat, 31 Oct 2026")]);
    const answer = await p.ask({ ...ref(), question: "What did I last pay Link?" });
    expect(answer.citations.map((c) => c.itemId)[0]).toBe("mail:r1");
  });
});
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
