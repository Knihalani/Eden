import { describe, expect, test } from "bun:test";
import { tupleKey } from "./keys";

describe("tupleKey", () => {
  test("embedded separator bytes cannot move field boundaries", () => {
    expect(tupleKey(["a\0x", "b", ""])).not.toBe(tupleKey(["a", "x\0b", ""]));
    expect(tupleKey(["i\0x", "t", "", "4", "5"])).not.toBe(tupleKey(["i", "x\0t", "", "4", "5"]));
    expect(tupleKey(["", "x"])).not.toBe(tupleKey(["x", ""]));
  });

  test("the same tuple encodes the same key", () => {
    expect(tupleKey(["role", "text", "id", "calls"])).toBe(tupleKey(["role", "text", "id", "calls"]));
    expect(tupleKey([])).toBe("");
  });
});
