import { expect, test } from "bun:test";
import {
  capNoiseJudgments,
  NOISE_JUDGMENT_CAP,
  noiseJudgmentStore,
  noiseWeightFrom,
  recordNoiseJudgment,
} from "./noise-judgments";

const key = (prefix: string, i: number) => `${prefix}-${i}`;

test("an evicted verdict leaves no stale protection behind", () => {
  const store = noiseJudgmentStore();
  for (let i = 0; i < NOISE_JUDGMENT_CAP; i++) recordNoiseJudgment(store, key("v", i), 0.02, true);
  recordNoiseJudgment(store, "v-new", 0.02, true);
  expect(store.judgments.size).toBe(NOISE_JUDGMENT_CAP);
  expect(store.judgments.has("v-0")).toBe(false);
  expect(store.verdicted.has("v-0")).toBe(false);
  expect(store.verdicted.has("v-new")).toBe(true);
});

test("reader corrections outlive machine judgments under eviction", () => {
  const store = noiseJudgmentStore();
  recordNoiseJudgment(store, "reader", 0.02, true);
  for (let i = 0; i < NOISE_JUDGMENT_CAP; i++) recordNoiseJudgment(store, key("m", i), 0.2, false);
  expect(store.judgments.size).toBe(NOISE_JUDGMENT_CAP);
  expect(store.judgments.has("reader")).toBe(true);
  expect(store.verdicted.has("reader")).toBe(true);
  expect(store.judgments.has("m-0")).toBe(false);
  expect(store.judgments.has(`m-${NOISE_JUDGMENT_CAP - 1}`)).toBe(true);
});

test("clean verdicts count toward the judgment cap", () => {
  const store = noiseJudgmentStore();
  for (let i = 0; i < NOISE_JUDGMENT_CAP; i++) recordNoiseJudgment(store, key("m", i), 0.2, false);
  recordNoiseJudgment(store, "clean-reader", 0.98, true);
  expect(store.judgments.size).toBe(NOISE_JUDGMENT_CAP);
  expect(store.judgments.get("clean-reader")).toBe(0.98);
  expect(store.verdicted.has("clean-reader")).toBe(true);
  expect(store.judgments.has("m-0")).toBe(false);
});

test("journal replay evicts once after tombstones and rewrites", () => {
  const store = noiseJudgmentStore();
  recordNoiseJudgment(store, "reader", 0.02, true, false);
  for (let i = 0; i < NOISE_JUDGMENT_CAP; i++) recordNoiseJudgment(store, key("m", i), 0.2, false, false);
  for (let i = 0; i < NOISE_JUDGMENT_CAP; i++) recordNoiseJudgment(store, key("m", i), 1, false, false);
  capNoiseJudgments(store);
  expect(store.judgments.size).toBe(1);
  expect(store.judgments.get("reader")).toBe(0.02);
  expect(store.verdicted.has("reader")).toBe(true);
});

test("screen judgments floor at the uncertain band's edge, verdicts bury", () => {
  // Deep-noise scores: a verdict sinks to the burial floor, a screen judgment holds at 0.25.
  expect(noiseWeightFrom(0.001, true)).toBeCloseTo(0.05, 5);
  expect(noiseWeightFrom(0.001, false)).toBeCloseTo(0.25, 5);
  expect(noiseWeightFrom(0.02, false)).toBeCloseTo(0.25, 5);
  // Above the floor the continuous odds rule both: gentle shading near the middle.
  expect(noiseWeightFrom(0.4, false)).toBeCloseTo((0.4 / 0.6) ** 0.75, 5);
  expect(noiseWeightFrom(0.4, true)).toBeCloseTo((0.4 / 0.6) ** 0.75, 5);
  // Seamless at the even-odds point and clamped above it.
  expect(noiseWeightFrom(0.5, false)).toBeCloseTo(1, 5);
  expect(noiseWeightFrom(0.98, true)).toBe(1);
});
