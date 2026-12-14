import { describe, expect, test } from "bun:test";
import { SourceMap } from "@eden/graph";
import { Budget } from "@eden/llm";
import type { ContextItem, AgentEvent } from "@eden/protocol";
import type { Source } from "@eden/sources";
import { ItemCache } from "./cache";
import { DEFAULT_CONFIG } from "./config";
import { ContextPartner } from "./partner";
import { NOW, ref } from "./timed-query.fixture";

/*
 * carry (D2255): an entity-swapping follow-up asks the same question of a new subject — "and what about
 * Cloudflare?" after "what did I last pay Link?" is the payment question again. The frame carries (the
 * request's terms less its entities' words); the prior entities and the delivered items' terms do not —
 * they are the old subject's. Measured on the real corpus: the sparse follow-up seated the vendor's
 * coverage-heavy noise where the exact question seats its receipts.
 */

const item = (id: string, title: string, text: string): ContextItem => ({
  id: `mail:${id}`,
  sourceId: "mail",
  ref: id,
  title,
  text,
  updatedAt: NOW - 48 * 3_600_000,
});

const LINK_RECEIPT = item(
  "l1",
  "Your receipt from Link",
  "Subject: Your receipt from Link\nFrom: Link <receipts@link.com>\n\nYou paid $25.32 (charged £20.13).",
);
const CF_INVOICE = item(
  "c1",
  "Your invoice from Cloudflare",
  "Subject: Your invoice from Cloudflare\nFrom: billing@notify.cloudflare.com\n\nAmount: $4.84 due on receipt.",
);

function spySetup(items: ContextItem[], config: Partial<typeof DEFAULT_CONFIG> = {}) {
  const searches: string[] = [];
  const source: Source = {
    id: "mail",
    kind: "test",
    description: "Mail",
    search: async (q: unknown) => {
      searches.push(typeof q === "string" ? q : JSON.stringify(q));
      return items;
    },
  };
  const p = new ContextPartner({
    sources: async () => [source],
    sourceMap: new SourceMap(),
    cache: new ItemCache(),
    budget: new Budget(),
    model: null,
    now: () => NOW,
    config: { ...DEFAULT_CONFIG, ...config },
  });
  return { p, searches };
}

const say = (p: ContextPartner, text: string) =>
  p.observe({ ...ref(), at: NOW, kind: "user_message", text } as AgentEvent, { waitMs: 1_500 });

describe("carry (D2255): an entity-swapping follow-up inherits the question's frame, not its subject", () => {
  test('"and what about Cloudflare?" searches with the payment frame of the Link question', async () => {
    const { p, searches } = spySetup([LINK_RECEIPT, CF_INVOICE]);
    await say(p, "what did I last pay Link?");
    p.takePending(ref());
    const before = searches.length;
    await say(p, "and what about Cloudflare?");
    p.takePending(ref());
    const followupSearches = searches.slice(before).join("\n").toLowerCase();
    // The frame carries: the follow-up's lookup reads "pay" though the typing never said it.
    expect(followupSearches).toContain("pay");
    // The old subject does not carry: "link" is the prior question's entity, not this one's.
    expect(followupSearches).not.toContain("link");
  });

  test("`frameCarry` off: the follow-up is read as the bare entity (the lane ablation, D2350)", async () => {
    const { p, searches } = spySetup([LINK_RECEIPT, CF_INVOICE], { frameCarry: false });
    await say(p, "what did I last pay Link?");
    p.takePending(ref());
    const before = searches.length;
    await say(p, "and what about Cloudflare?");
    p.takePending(ref());
    const followupSearches = searches.slice(before).join("\n").toLowerCase();
    expect(followupSearches).toContain("cloudflare");
    expect(followupSearches).not.toContain("pay");
  });

  test("a follow-up naming the same entity swaps nothing out", async () => {
    const { p, searches } = spySetup([LINK_RECEIPT, CF_INVOICE]);
    await say(p, "what did I last pay Link?");
    p.takePending(ref());
    const before = searches.length;
    await say(p, "and what about the Link invoice?");
    p.takePending(ref());
    // The entity is already the subject's own: the lookup still reads its frame, and nothing breaks.
    expect(searches.length).toBeGreaterThan(before);
  });
});
