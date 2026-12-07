import { describe, expect, test } from "bun:test";
import { adaptVector } from "./semantic";
import { MASS_DISTRIBUTION, trainAdapter, type TrainingPair } from "./adapter-train";

/** Tiny deterministic vector maker: clustered directions with jitter, dim 16. */
function makeVec(direction: number[], jitter: number, seed: number): number[] {
  let s = seed;
  const rand = () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648 - 0.5;
  };
  return direction.map((d) => d + rand() * jitter);
}

function norm(x: readonly number[]): number[] {
  const n = Math.sqrt(x.reduce((a, b) => a + b * b, 0)) || 1;
  return x.map((v) => v / n);
}

function cos(a: readonly number[], b: readonly number[]): number {
  const an = norm(a);
  const bn = norm(b);
  return an.reduce((s, v, i) => s + v * bn[i]!, 0);
}

describe("trainAdapter", () => {
  // Fixture: two fact directions (personal items) and one noise direction. Queries sit near their
  // fact but not on it — the register gap the adapter is measured to close. Dim 16, rank 4 keeps
  // the test at a few hundred milliseconds.
  const dim = 16;
  const factDir = (ix: number) => Array.from({ length: dim }, (_, i) => (i === ix ? 1 : 0));
  const noiseDir = Array.from({ length: dim }, (_, i) => (i >= 8 && i < 12 ? 0.5 : 0.02));

  function fixture() {
    const pairs: TrainingPair[] = [];
    for (let f = 0; f < 4; f++) {
      const positive = norm(makeVec(factDir(f), 0.15, f * 7 + 1));
      const query = norm(makeVec(factDir(f), 0.55, f * 13 + 2)); // loose query register
      pairs.push({ query, positive });
    }
    const negatives = Array.from({ length: 10 }, (_, k) => norm(makeVec(noiseDir, 0.2, k * 3 + 5)));
    return { pairs, negatives };
  }

  test("widens positive-vs-negative cosine margins from a thin start", async () => {
    const { pairs, negatives } = fixture();
    const before = pairs.map((p, i) => {
      const negMax = Math.max(...negatives.map((n) => cos(p.query, n)));
      return cos(p.query, p.positive) - negMax;
    });
    const adapter = await trainAdapter(pairs, negatives, { rank: 4, steps: 400, seed: 1 });
    const after = pairs.map((p) => {
      const qa = norm(adaptVector(p.query, adapter.Uq, adapter.Vq));
      const pa = norm(adaptVector(p.positive, adapter.Ui, adapter.Vi));
      const negMax = Math.max(...negatives.map((n) => cos(qa, norm(adaptVector(n, adapter.Ui, adapter.Vi)))));
      return cos(qa, pa) - negMax;
    });
    const meanBefore = before.reduce((a, b) => a + b, 0) / before.length;
    const meanAfter = after.reduce((a, b) => a + b, 0) / after.length;
    expect(meanAfter).toBeGreaterThan(meanBefore + 0.3);
    expect(meanAfter).toBeGreaterThan(0.3);
  });

  test("keeps unrelated positives ordered below the paired positive", async () => {
    const { pairs, negatives } = fixture();
    const adapter = await trainAdapter(pairs, negatives, { rank: 4, steps: 400, seed: 1 });
    for (const p of pairs) {
      const qa = norm(adaptVector(p.query, adapter.Uq, adapter.Vq));
      const paired = cos(qa, norm(adaptVector(p.positive, adapter.Ui, adapter.Vi)));
      for (const other of pairs) {
        if (other === p) continue;
        const unpaired = cos(qa, norm(adaptVector(other.positive, adapter.Ui, adapter.Vi)));
        expect(paired).toBeGreaterThan(unpaired);
      }
    }
  });

  test("is deterministic for a fixed seed", async () => {
    const { pairs, negatives } = fixture();
    const a = await trainAdapter(pairs, negatives, { rank: 4, steps: 50, seed: 3 });
    const b = await trainAdapter(pairs, negatives, { rank: 4, steps: 50, seed: 3 });
    expect(a.Uq).toEqual(b.Uq);
    expect(a.Vi).toEqual(b.Vi);
  });

  test("rejects empty training data", async () => {
    expect(trainAdapter([], [[1, 0]], { rank: 2, steps: 1 })).rejects.toThrow();
    expect(trainAdapter([{ query: [1, 0], positive: [0, 1] }], [], { rank: 2, steps: 1 })).rejects.toThrow();
  });
});

describe("MASS_DISTRIBUTION", () => {
  test("matches automated and boilerplate phrasing", () => {
    expect(MASS_DISTRIBUTION.test("Please do not reply to this email")).toBe(true);
    expect(MASS_DISTRIBUTION.test("click here to unsubscribe")).toBe(true);
    expect(MASS_DISTRIBUTION.test("This email and any attachments are confidential")).toBe(true);
  });

  test("leaves personal writing alone", () => {
    expect(MASS_DISTRIBUTION.test("the Bristol move is cancelled, we are staying in Bath")).toBe(false);
    expect(MASS_DISTRIBUTION.test("your dental plan renews in March")).toBe(false);
  });
});

describe("trainAdapter hard negatives", () => {
  // Within-class-confusable fixture: every fact shares the personal-class direction and differs only
  // in a small unique component — the measured real-corpus shape that compresses under mass-dist-only
  // training. Queries sit near their fact's unique component.
  const dim = 16;
  function confusableFixture() {
    const personal = Array.from({ length: dim }, (_, i) => (i < 6 ? 0.8 : 0.02));
    const pairs: TrainingPair[] = [];
    for (let f = 0; f < 4; f++) {
      const dir = personal.map((v, i) => v + (i === 6 + f ? 0.9 : 0));
      const positive = norm(makeVec(dir, 0.08, f * 7 + 1));
      const query = norm(makeVec(dir, 0.3, f * 13 + 2));
      pairs.push({ query, positive });
    }
    const noiseDir = Array.from({ length: dim }, (_, i) => (i >= 12 ? 0.6 : 0.02));
    const negatives = Array.from({ length: 10 }, (_, k) => norm(makeVec(noiseDir, 0.2, k * 3 + 5)));
    return { pairs, negatives };
  }

  function correctFirst(
    adapter: { Uq: number[][]; Vq: number[][]; Ui: number[][]; Vi: number[][] },
    pairs: TrainingPair[],
  ) {
    let wins = 0;
    for (const p of pairs) {
      const qa = norm(adaptVector(p.query, adapter.Uq, adapter.Vq));
      const paired = cos(qa, norm(adaptVector(p.positive, adapter.Ui, adapter.Vi)));
      let best = -2;
      for (const other of pairs) {
        if (other === p) continue;
        best = Math.max(best, cos(qa, norm(adaptVector(other.positive, adapter.Ui, adapter.Vi))));
      }
      if (paired > best) wins++;
    }
    return wins;
  }

  test("within-class hard negatives sharpen query-conditional ordering", async () => {
    const { pairs, negatives } = confusableFixture();
    const plain = await trainAdapter(pairs, negatives, { rank: 4, steps: 400, seed: 1 });
    const hard = await trainAdapter(pairs, negatives, { rank: 4, steps: 400, seed: 1, hardPerStep: 3 });
    const plainWins = correctFirst(plain, pairs);
    const hardWins = correctFirst(hard, pairs);
    expect(hardWins).toBeGreaterThanOrEqual(plainWins);
    expect(hardWins).toBe(pairs.length);
  });
});
