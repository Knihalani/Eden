import { expect, test } from "bun:test";
import { BUCKETS, bucketOf, itemId } from "./ids";

test("bucketOf (D992) is stable, 16 bits, separates tenant from user, and spreads users evenly", () => {
  expect(bucketOf("acme", "u1")).toBe(bucketOf("acme", "u1"));
  expect(bucketOf("acme", "u1")).not.toBe(bucketOf("acme", "u2"));
  expect(bucketOf("a", "bc")).not.toBe(bucketOf("ab", "c"));
  // Pinned: a change here moves every persisted file and every user's process (a format change, D992).
  expect([bucketOf("acme", "u1"), bucketOf("t", "")]).toEqual([56551, 32831]);
  const counts = new Uint32Array(16);
  for (let u = 0; u < 160_000; u++) {
    const b = bucketOf("t", `user-${u}`);
    expect(b >= 0 && b < BUCKETS).toBe(true);
    counts[b >> 12]!++;
  }
  for (const c of counts) expect(Math.abs(c - 10_000)).toBeLessThan(500);
});

test("itemId is injective across source ids that contain a colon", () => {
  // The historical form is unchanged wherever the source id has no colon: every persisted id stays valid.
  expect(itemId("slack", "C1/123")).toBe("slack:C1/123");
  // The colliding pair of the audit: source a ref b:c against source a:b ref c, both valid isId names.
  expect(itemId("a", "b:c")).not.toBe(itemId("a:b", "c"));
  expect(itemId("a:b", "c")).toBe("|a:b|c");
  // An escaped id can never coincide with a plain one: no valid source id begins with '|'.
  expect(itemId("a:b", "c").startsWith("|")).toBe(true);
  expect(itemId("x", "|a:b|c".slice(1))).not.toBe(itemId("a:b", "c"));
  // Among escaped ids the first two pipes delimit the source id exactly (source ids hold no pipe).
  expect(itemId("a:b", "c")).not.toBe(itemId("a", "b|c"));
  expect(itemId("a:b", "")).not.toBe(itemId("a:b".slice(0, 1), "b|"));
});
