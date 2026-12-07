import { describe, expect, test } from "bun:test";
import { hashParts, nextCopy, rememberSeen } from "./conversation";

describe("bounded conversation keys", () => {
  test("rememberSeen drops the oldest key past its bound", () => {
    const seen = new Map<string, number>();
    for (let i = 0; i < 4_001; i++) expect(rememberSeen(seen, `k${i}`)).toBe(true);
    expect(seen.size).toBe(4_000);
    expect(seen.has("k0")).toBe(false);
    expect(seen.has("k4000")).toBe(true);
    expect(rememberSeen(seen, "k4000")).toBe(false);
  });

  test("nextCopy counts copies without retaining more than its bound", () => {
    const copies = new Map<string, number>();
    expect(nextCopy(copies, "same")).toBe(1);
    expect(nextCopy(copies, "same")).toBe(2);
    for (let i = 0; i < 4_000; i++) nextCopy(copies, `k${i}`);
    expect(copies.size).toBe(4_000);
    expect(copies.has("same")).toBe(false);
  });
});

describe("tuple message keys", () => {
  test("separator bytes inside fields cannot alias two tuples", () => {
    expect(hashParts(["a\0x", "b"])).not.toBe(hashParts(["a", "x\0b"]));
    expect(hashParts(["same", "tuple"])).toBe(hashParts(["same", "tuple"]));
  });
});
