import { expect, test } from "bun:test";
import { MAX_SEEN, rememberCopyCount, rememberReported } from "./surface";

test("rememberReported bounds hook dedupe keys oldest-first", () => {
  const seen = new Set<string>();
  for (let i = 0; i <= MAX_SEEN; i++) expect(rememberReported(seen, `k${i}`)).toBe(true);
  expect(seen.size).toBe(MAX_SEEN);
  expect(seen.has("k0")).toBe(false);
  expect(seen.has(`k${MAX_SEEN}`)).toBe(true);
  expect(rememberReported(seen, `k${MAX_SEEN}`)).toBe(false);
  expect(seen.size).toBe(MAX_SEEN);
});

test("rememberCopyCount bounds transcript copy counts oldest-first", () => {
  const counts = new Map<string, number>();
  for (let i = 0; i <= MAX_SEEN; i++) rememberCopyCount(counts, `c${i}`, i + 1);
  expect(counts.size).toBe(MAX_SEEN);
  expect(counts.has("c0")).toBe(false);
  expect(counts.get(`c${MAX_SEEN}`)).toBe(MAX_SEEN + 1);
});
