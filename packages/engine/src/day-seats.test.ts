import { describe, expect, test } from "bun:test";
import { hear, ids, querySetup, say, timedItem, NOW, ref } from "./timed-query.fixture";
import { createHash } from "node:crypto";
import { Budget, type Embedder } from "@eden/llm";
import { SourceMap } from "@eden/graph";
import { ItemCache } from "./cache";
import { DEFAULT_CONFIG } from "./config";
import { ContextPartner } from "./partner";
import { SemanticIndex } from "./semantic";
import type { Source } from "@eden/sources";

/*
 * D1978: the lookup seats the day's items too — `rank` took its day candidates from `timed` (an item's `meta.start`
 * day), which an item whose day lives only in its text ("every weekday 09:30", "Thursday 16:15") never has. With the
 * seats read through `dated` (covers, names, recurrence), an availability ask on a named day hands what the day
 * holds, however the item writes it.
 *
 * Items only reach the ItemCache once a lookup has searched their source, so each test opens with a priming turn
 * that pulls the fixture in, then drops anything it pushed.
 */

const item = timedItem("cal");
const setup = querySetup("cal", "Calendar");

/** A repeating morning standup whose day exists only in its text: no `meta.start`, no named date. */
const STANDUP = item("standup", "Standup", "Team standup, every weekday 9:30-9:45.");
/** An event that starts, for contrast: `timed` already seats this one. */
const REVIEW = item("review", "Design review", "Design review with the team.", 24, "2026-11-19T14:00:00");

describe("day seats (D1978): the lookup seats the items a named day holds", () => {
  test('"is Thursday free?" hands the recurring weekday standup (its day lives only in its text)', async () => {
    const p = setup([STANDUP, REVIEW]);
    // Priming turn pulls the fixture into the cache.
    await say(p, "what meetings do I have?");
    const o = await say(p, "is Thursday morning free?");
    expect(ids(p, o)).toContain("cal:standup");
    expect(ids(p, o)).toContain("cal:review");
  });

  test("an item naming a different day stays out of the free-ask", async () => {
    const WEEKEND = item("market", "Farmers market", "Farmers market, every Saturday 8:00-13:00.");
    const p = setup([STANDUP, WEEKEND]);
    await say(p, "what meetings do I have?");
    // Thursday 2026-11-19 is not a Saturday: only the standup covers it.
    const o = await say(p, "am I free on Thursday?");
    expect(ids(p, o)).toContain("cal:standup");
    expect(ids(p, o)).not.toContain("cal:market");
  });

  test("a day nothing holds stays silent on the free-ask", async () => {
    const p = setup([STANDUP]);
    await say(p, "what meetings do I have?");
    // Sunday 2026-11-22: the weekday standup does not cover it.
    const o = await say(p, "is Sunday free?");
    expect(ids(p, o)).toHaveLength(0);
  });
});

/** The recurring weekday pickup that named 16:30 in the last turn — not itself the clash. */
const PICKUP = item(
  "pickup",
  "School pick-up: Leo",
  "Weekdays 15:15, St Mary's Primary. Thursday: football club until 16:30.",
);
/** A one-off 1:1 whose day and time live only in a bare weekday and a written clock. */
const ONE_ON_ONE = item("oneonone", "1:1 with manager", "1:1 with manager, Thursday 16:15-17:00.");

describe("clash carry (D1979): a clash at the time just said hands the bare-weekday event it hits", () => {
  test('"a clash at that time?" resolves the span from the last turn and hands the overlapping item', async () => {
    const p = setup([PICKUP, ONE_ON_ONE]);
    // `ids` drains pending injections, so earlier turns' pushes are flushed here.
    ids(p, await say(p, "can I pick Leo up on Thursday?"));
    ids(p, await hear(p, "Football club runs until 16:30 on Thursday."));
    const o = await say(p, "do I have a clash at that time?");
    expect(ids(p, o)).toContain("cal:oneonone");
    // The pickup's own clock (15:15–16:30) ends at the asked time, not inside it.
    expect(ids(p, o)).not.toContain("cal:pickup");
  });

  test("a bare-weekday item whose clock misses the asked time stays silent", async () => {
    const LATE = item("gym", "Gym", "Gym with Sam, Thursday 19:15-20:00.");
    const p = setup([PICKUP, LATE]);
    ids(p, await say(p, "can I pick Leo up on Thursday?"));
    ids(p, await hear(p, "Football club runs until 16:30 on Thursday."));
    const o = await say(p, "do I have a clash at that time?");
    expect(ids(p, o)).toHaveLength(0);
  });

  test("a dated item on another week is not a clash for this one", async () => {
    // Same words as ONE_ON_ONE but meta.start on the following Thursday: the weekday in its
    // text cannot pull next week's 1:1 into this week's clash ask.
    const NEXT = item(
      "nextone",
      "1:1 with manager",
      "1:1 with manager, Thursday 16:15-17:00.",
      24,
      "2026-11-26T16:15:00Z",
    );
    const p = setup([NEXT]);
    ids(p, await say(p, "can I pick Leo up on Thursday?"));
    ids(p, await hear(p, "Football club runs until 16:30 on Thursday."));
    const o = await say(p, "do I have a clash at that time?");
    expect(ids(p, o)).toHaveLength(0);
  });

  test("a free-ask still does not list a bare-weekday item (class 3 stays out of the day listing)", async () => {
    const p = setup([ONE_ON_ONE]);
    await say(p, "what meetings do I have?");
    const o = await say(p, "is Thursday morning free?");
    expect(ids(p, o)).toHaveLength(0);
  });
});


describe("verdict gates: verdict-confirmed noise loses day-lane promotion", () => {
  class OrthogonalEmbedder implements Embedder {
    readonly id = "orth";
    // Query and items near-orthogonal: dense cosines hug zero so the dense lane is inert and the day
    // lane is the only insertion path — a uniform embedder instead dense-seats every item identically
    // (measured: the noise item seats regardless of its verdict) and the test stops measuring the lane
    // it means to.
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map((t) => {
        if (t.includes("Thursday") || t.includes("thursday")) return [1, 0];
        if (t.includes("standup")) return [0, 1];
        return [0.7, 0.7];
      });
    }
  }

  const build = (weight: number | undefined) => {
    const NOISE = item("noisy", "Team sync", "Team standup, every weekday 9:30-9:45.");
    const noiseKey = createHash("sha256")
      .update(NOISE.title)
      .update("\n")
      .update(NOISE.text)
      .digest("hex")
      .slice(0, 24);
    const source: Source = {
      id: "cal",
      kind: "test",
      description: "Calendar",
      search: async () => [NOISE],
    };
    return new ContextPartner({
      sources: async () => [source],
      sourceMap: new SourceMap(),
      cache: new ItemCache(),
      budget: new Budget(),
      model: null,
      now: () => NOW,
      semantic: new SemanticIndex(new OrthogonalEmbedder(), {
        noiseWeight: (_s, hash) => (hash === noiseKey ? weight : undefined),
      }),
      config: { ...DEFAULT_CONFIG },
    });
  };

  test("a noise-verdicted recurring item gains no day-lane seat", async () => {
    // The same two-tier justice as the memory lane (#1205): weights below 0.25 exist only because the
    // reader judged the item, and the judgment ends insertion-lane promotion — the lane INSERTS ahead
    // of organic competition, so no amount of demotion inside it can undo a seating. Organic scoring
    // is untouched (demote never ban): this only closes the insertion. Pinned as the single-item
    // contrast — this item has no lexical or dense path to the query, so the lane is its only seat.
    const p = build(0.05);
    await say(p, "what meetings do I have?");
    // The priming turn's citations pend into the next turn's collection; drain them or the negative
    // assertion measures the prime instead of the gate.
    p.takePending(ref());
    const o = await say(p, "is Thursday morning free?");
    expect(ids(p, o)).toHaveLength(0);
  });

  test("the same item unverdicted seats through the day lane — the contrast is the verdict", async () => {
    const p = build(undefined);
    await say(p, "what meetings do I have?");
    p.takePending(ref());
    const o = await say(p, "is Thursday morning free?");
    expect(ids(p, o)).toContain("cal:noisy");
  });
});
