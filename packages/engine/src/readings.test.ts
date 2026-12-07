import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { tupleKey, type ContextItem } from "@eden/protocol";
import { isPacked, packItem } from "./packed-text";
import { itemReadings, timesOf } from "./partner";
import { rng } from "./rng.fixture";

/*
 * D1885: an item's version (its title and text hashed) and its times (`timesOf`) are read once per item object, and
 * again when a plain item's text or title changes in place. Every answer must be what reading it afresh gives.
 */

const expectedVersion = (it: ContextItem) =>
  Number.parseInt(
    createHash("sha256")
      .update(tupleKey([it.title, it.text]))
      .digest("hex")
      .slice(0, 13),
    16,
  );

const PIECES = ["Lunch moved to 3pm", "on 4 Oct", "Tuesday 9:30", "the freeze holds", "Zoë signs on Friday", "12 Nov"];
const text = (r: () => number, n: number) =>
  Array.from({ length: n }, () => PIECES[Math.floor(r() * PIECES.length)]!).join(". ");

describe("an item's version and times, once per item object (D1885)", () => {
  test("plain and packed items, edited in place or not, read as fresh", () => {
    const r = rng(1885);
    const items: ContextItem[] = [];
    for (let i = 0; i < 400; i++) {
      const it: ContextItem = { id: `m:${i}`, sourceId: "mail", ref: String(i), title: text(r, 1), text: text(r, 60) };
      // Over `MIN_PACK_CHARS`, so half are held deflated as the cache holds them.
      items.push(r() < 0.5 ? packItem(it) : it);
    }
    expect(items.filter(isPacked).length).toBeGreaterThan(100);
    for (let step = 0; step < 5_000; step++) {
      const it = items[Math.floor(r() * items.length)]!;
      // A packed item's text is a fixed getter; a plain one's may be edited in place.
      if (!isPacked(it) && r() < 0.1) it.text = text(r, 1 + Math.floor(r() * 60));
      if (r() < 0.05) it.title = text(r, 1);
      expect(itemReadings.versionOf(it)).toBe(expectedVersion(it));
      expect(itemReadings.timesOfItem(it)).toEqual(timesOf(it));
    }
  });
});

test("newline-bearing item fields cannot alias one item version into another", () => {
  const first: ContextItem = { id: "a", sourceId: "mail", ref: "a", title: "x\ny", text: "z" };
  const second: ContextItem = { id: "b", sourceId: "mail", ref: "b", title: "x", text: "y\nz" };
  expect(itemReadings.versionOf(first)).not.toBe(itemReadings.versionOf(second));
});
