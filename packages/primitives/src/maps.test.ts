import { describe, expect, test } from "bun:test";
import { capLimit, capOldest } from "./maps";

describe("capLimit", () => {
  test("normalizes fractional, negative, NaN and infinite caps without disabling Infinity", () => {
    expect(capLimit(2.9)).toBe(2);
    expect(capLimit(-1)).toBe(0);
    expect(capLimit(NaN)).toBe(0);
    expect(capLimit(Infinity)).toBe(Infinity);
  });
});

describe("capOldest", () => {
  const filled = () => new Map(Array.from({ length: 4 }, (_, i) => [`k${i}`, i]));

  test("fractional caps act as their floor", () => {
    const map = filled();
    capOldest(map, 2.9);
    expect([...map.keys()]).toEqual(["k2", "k3"]);
  });

  test("negative and NaN caps empty the map instead of hanging or disabling the cap", () => {
    for (const max of [-1, Number.NaN, -Infinity]) {
      const map = filled();
      capOldest(map, max);
      expect(map.size).toBe(0);
    }
  });

  test("positive infinity is an explicit uncapped bound", () => {
    const map = filled();
    capOldest(map, Infinity);
    expect(map.size).toBe(4);
  });
});
