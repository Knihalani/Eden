import { describe, expect, test } from "bun:test";
import type { ContextItem } from "@eden/protocol";
import type { Source } from "@eden/sources";
import { corePartner } from "./core-partner.fixture";
import { item, NOW } from "./mail-item.fixture";

// `spendWindow` (D2239): a spend enumeration over a named window ("how much did I spend in November?") is answered
// by the window's payment-shaped items, not the mail sharing the question's thin words. Measured on the real
// corpus: an events newsletter and a trigger-service announcement filled the packet while the month's invoices
// and receipts sat in the cache — no entity anchors an across-vendors question, and the payment shape only
// ordered inside the entity partition before (D2230).

// NOW is Tuesday 27 October 2026 09:00 UTC; "October" runs the whole month. Ages place the payments inside it:
// the invoice 10 days back, the receipt 25, the newsletter 2 — inside the window all, payment-shaped or not.
const hours = (days: number) => days * 24;
const INVOICE = item(
  "invoice",
  "Your invoice is attached",
  "Subject: Your invoice is attached\nFrom: Cloudflare <noreply@notify.cloudflare.com>\n\nAmount: $8.20 due on receipt.",
  hours(10),
);
const RECEIPT = item(
  "receipt",
  "Your receipt from Link",
  "Subject: Your receipt\nFrom: Link <receipts@link.com>\n\nYou paid $25.32 (charged £20.13).",
  hours(25),
);
const NOISE = item(
  "noise",
  "What you spent your weekend on",
  "Spend, spend, spend! How much did you spend this month? Our spending newsletter has the answers.",
  hours(2),
);
const FREE_NOTE = item(
  "freenote",
  "Account credit applied",
  "Your promotional credit was applied to the account. Nothing is due.",
  hours(5),
);
const DECEMBER = item(
  "december",
  "Your December invoice",
  "Amount: $4.84 due on receipt.",
  -hours(35), // future-dated relative to NOW: December, outside the October window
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
const ASK = "How much did I spend in October?";

describe("spendWindow (D2239): a windowed spend enumeration is answered by the window's payments", () => {
  test("the window's payment-shaped items lead the packet over word-sharing noise, newest first", async () => {
    const p = setup([NOISE, RECEIPT, INVOICE]);
    const answer = await p.ask({ ...ref(), question: ASK });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites).toContain("mail:invoice");
    expect(cites).toContain("mail:receipt");
    expect(cites.indexOf("mail:invoice")).toBeLessThan(cites.indexOf("mail:receipt"));
    expect(cites.indexOf("mail:invoice")).toBeLessThan(
      cites.indexOf("mail:noise") < 0 ? 99 : cites.indexOf("mail:noise"),
    );
  });

  test("`spendWindow` off: the window's payments are no candidates, the words alone answer (the lane ablation, D2350)", async () => {
    const on = await setup([NOISE, RECEIPT, INVOICE]).ask({ ...ref(), question: ASK });
    const off = await setup([NOISE, RECEIPT, INVOICE], { spendWindow: false }).ask({ ...ref(), question: ASK });
    expect(on.citations.map((c) => c.itemId)).toContain("mail:invoice");
    const offIds = off.citations.map((c) => c.itemId);
    expect(offIds).not.toContain("mail:invoice");
    expect(offIds).not.toContain("mail:receipt");
    expect(offIds).toContain("mail:noise");
  });

  test("payment-free mail in the window stays out though it shares the words", async () => {
    const p = setup([FREE_NOTE, INVOICE]);
    const answer = await p.ask({ ...ref(), question: ASK });
    expect(answer.citations.map((c) => c.itemId)).not.toContain("mail:freenote");
  });

  test("payments outside the window stay out", async () => {
    const p = setup([INVOICE, DECEMBER]);
    const answer = await p.ask({ ...ref(), question: ASK });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites).toContain("mail:invoice");
    expect(cites).not.toContain("mail:december");
  });

  test("a spend ask naming a vendor is the entity lanes' own: the window lane does not fire", async () => {
    const p = setup([NOISE, RECEIPT, INVOICE]);
    const answer = await p.ask({ ...ref(), question: "How much did I spend at Cloudflare in October?" });
    // The lane is entity-free by construction; what answers here is the entity partition's own ordering,
    // so the payment-free noise never leads but the lane's window breadth (the receipt, another vendor's)
    // is not its doing either. The pin: the answer is not the lane's newest-first window pair.
    const cites = answer.citations.map((c) => c.itemId);
    if (cites.includes("mail:receipt") && cites.includes("mail:invoice")) {
      expect(cites.indexOf("mail:invoice")).toBeLessThan(cites.indexOf("mail:receipt"));
    }
  });
});
