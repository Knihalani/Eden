import { expect, test } from "bun:test";
import { NOISE_JUDGMENT_CAP, recordNoiseJudgment } from "./noise-judgments";

const key = (prefix: string, i: number) => `${prefix}-${i}`;

test("an evicted verdict leaves no stale protection behind", () => {
  const judgments = new Map<string, number>();
  const verdicted = new Set<string>();
  for (let i = 0; i < NOISE_JUDGMENT_CAP; i++) recordNoiseJudgment(judgments, verdicted, key("v", i), 0.02, true);
  recordNoiseJudgment(judgments, verdicted, "v-new", 0.02, true);
  expect(judgments.size).toBe(NOISE_JUDGMENT_CAP);
  expect(judgments.has("v-0")).toBe(false);
  expect(verdicted.has("v-0")).toBe(false);
  expect(verdicted.has("v-new")).toBe(true);
});

test("reader corrections outlive machine judgments under eviction", () => {
  const judgments = new Map<string, number>();
  const verdicted = new Set<string>();
  recordNoiseJudgment(judgments, verdicted, "reader", 0.02, true);
  for (let i = 0; i < NOISE_JUDGMENT_CAP; i++) recordNoiseJudgment(judgments, verdicted, key("m", i), 0.2, false);
  expect(judgments.size).toBe(NOISE_JUDGMENT_CAP);
  expect(judgments.has("reader")).toBe(true);
  expect(verdicted.has("reader")).toBe(true);
  expect(judgments.has("m-0")).toBe(false);
  expect(judgments.has(`m-${NOISE_JUDGMENT_CAP - 1}`)).toBe(true);
});

test("clean verdicts count toward the judgment cap", () => {
  const judgments = new Map<string, number>();
  const verdicted = new Set<string>();
  for (let i = 0; i < NOISE_JUDGMENT_CAP; i++) recordNoiseJudgment(judgments, verdicted, key("m", i), 0.2, false);
  recordNoiseJudgment(judgments, verdicted, "clean-reader", 0.98, true);
  expect(judgments.size).toBe(NOISE_JUDGMENT_CAP);
  expect(judgments.get("clean-reader")).toBe(0.98);
  expect(verdicted.has("clean-reader")).toBe(true);
  expect(judgments.has("m-0")).toBe(false);
});
