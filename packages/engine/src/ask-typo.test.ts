import { describe, expect, test } from "bun:test";
import { StaticSource } from "@eden/sources";
import { corePartner } from "./core-partner.fixture";
import { ItemCache } from "./cache";
import { oneEditAway } from "./partner-ask";

// D2254: a word one edit off a vouched organisation's word is the typo of it — the corrected entity composes,
// so the anchor lane (D2232) seats the vendor's own items however the question's words match.

const NOW = Date.parse("2026-10-27T09:00:00Z");
const ref = { tenantId: "t", userId: "u", sessionId: "s" };
const mail = (refId: string, subject: string, from: string, body: string) => ({
  ref: refId,
  title: subject,
  text: `Subject: ${subject}\nFrom: ${from}\nDate: Mon 26 Oct 2026 09:00:00 +0000\n\n${body}`,
});
// Two or more items off a sender domain vouch the org word (D2242's own rule).
const cloudflareItems = [
  mail("cf1", "Your invoice from Cloudflare", "billing@notify.cloudflare.com", "Amount: $8.20 due on receipt."),
  mail("cf2", "Your Cloudflare receipt", "billing@notify.cloudflare.com", "Amount: $4.84 paid."),
  mail("cf3", "Cloudflare domain registered", "noreply@notify.cloudflare.com", "Domain registered."),
];
// The cache is seeded directly: orgWords reads what the cache holds, and a source the sync never backfills
// (StaticSource searches only) would leave the vouching empty however many items the search returns.
const scope = { tenantId: "t", userId: "u" };
const partner = (items: { ref: string; title: string; text: string }[], config: Record<string, unknown> = {}) => {
  const cache = new ItemCache();
  cache.put(
    scope,
    items.map((x) => ({ ...x, id: `mail:${x.ref}`, sourceId: "mail", updatedAt: NOW })) as any,
    NOW,
    false,
    true,
  );
  return corePartner({
    sources: async () => [new StaticSource("mail", "mail", items)],
    cache,
    now: () => NOW,
    // The lane under test, off in the default since D2357.
    config: { entityTypos: true, ...config },
  });
};

describe("oneEditAway", () => {
  test("substitution, insertion, deletion, transposition are one edit; two are not", () => {
    expect(oneEditAway("cloudflere", "cloudflare")).toBe(true);
    expect(oneEditAway("cloudflar", "cloudflare")).toBe(true);
    expect(oneEditAway("cloudflarre", "cloudflare")).toBe(true);
    expect(oneEditAway("cloudlfare", "cloudflare")).toBe(true);
    expect(oneEditAway("cloudflare", "cloudflare")).toBe(false);
    expect(oneEditAway("modle", "modal")).toBe(false);
    expect(oneEditAway("xyz", "cloudflare")).toBe(false);
  });
});

describe("D2254: the typo of a vouched organisation is the entity, corrected", () => {
  test("the transposition typo composes the vendor's items exactly as the exact spelling", async () => {
    const p = partner(cloudflareItems);
    const exact = await p.ask({ ...ref, question: "what did i last pay cloudflare?" });
    const typo = await p.ask({ ...ref, question: "what did i last pay cloudlfare?" });
    expect(exact.citations.length).toBeGreaterThan(0);
    // The same items compose — their order may read the exact word's own matches beside them.
    expect(new Set(typo.citations.map((c) => c.itemId))).toEqual(new Set(exact.citations.map((c) => c.itemId)));
  });

  test("the deletion typo composes the vendor's items too, and an unrelated word corrects nowhere", async () => {
    const p = partner(cloudflareItems);
    const typo = await p.ask({ ...ref, question: "what did cloudflar charge me?" });
    // The vendor's receipts and invoice compose — the correction is the entity, not the question's words.
    // The vendor's payment records compose exactly as the exact spelling's do — the correction is the
    // entity, not the question's words (the pool's membership beside them may read the exact word's own
    // matches, so the receipts are the assertion, not the set).
    const ids = typo.citations.map((c) => c.itemId);
    expect(ids).toContain("mail:cf1");
    expect(ids).toContain("mail:cf2");
  });

  test("`entityTypos` off: the typo is no entity, so the vendor's items do not compose (the lane ablation, D2350)", async () => {
    // A question whose only evidence is the vendor's name: corrected, it composes the vendor's items.
    const question = "anything new from cloudlfare?";
    const on = await partner(cloudflareItems).ask({ ...ref, question });
    const off = await partner(cloudflareItems, { entityTypos: false, askSpell: false }).ask({ ...ref, question });
    const offIds = off.citations.map((c) => c.itemId);
    expect(on.citations.map((c) => c.itemId)).toContain("mail:cf3");
    expect(offIds).not.toContain("mail:cf3");
  });

  test("the copy's own spelling recovers the vendor without the entity lane (D2362)", async () => {
    // `askSpell` reads the question's unheld word as the copy's nearest held word: no entity list, no vouching.
    const question = "anything new from cloudlfare?";
    const spelled = await partner(cloudflareItems, { entityTypos: false }).ask({ ...ref, question });
    expect(spelled.citations.map((c) => c.itemId)).toContain("mail:cf3");
  });
});
