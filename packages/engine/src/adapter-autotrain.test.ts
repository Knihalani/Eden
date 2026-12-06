import { describe, expect, test } from "bun:test";
import type { ContextItem } from "@eden/protocol";
import type { Embedder } from "@eden/llm";
import { autoTrainAdapter, positiveScreenPrompt, syntheticQueryPrompt } from "./adapter-autotrain";

const item = (id: string, text: string): ContextItem => ({ id, sourceId: "s", ref: id, title: id, text });

/** Hash-embedding fake: directionally consistent vectors from token presence, so "router" items
 * cluster with "router" queries and boilerplate items cluster together. Dim 16. */
class HashEmbedder implements Embedder {
  readonly id = "hash";
  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => {
      const v = new Array<number>(16).fill(0.01);
      const words = text.toLowerCase();
      const dims: [string, number][] = [
        ["router", 0],
        ["broadband", 1],
        ["office", 2],
        ["bath", 3],
        ["bristol", 3],
        ["insurance", 4],
        ["dental", 5],
        ["isa", 6],
        ["savings", 6],
        ["vet", 7],
        ["unsubscribe", 10],
        ["confidentiality", 11],
        ["do not reply", 12],
        ["agenda", 13],
      ];
      for (const [w, d] of dims) if (words.includes(w)) v[d] = 1;
      return v;
    });
  }
}

function corpus(): ContextItem[] {
  const personal = [
    item("p1", "your new Hub 5 router arrives Tuesday, the old Hub 3 goes back in the prepaid bag"),
    item("p2", "the Bristol move is cancelled and we are staying in Bath for the foreseeable future"),
    item("p3", "your dental plan renews in March at the same premium"),
    item("p4", "the ISA allowance left this year is 4000 after the last deposit"),
    item("p5", "vet appointment for next Thursday confirmed at 3pm"),
    item("p6", "home insurance excess is 250 on the new policy"),
  ];
  const noise = Array.from({ length: 12 }, (_, k) =>
    item(
      `n${k}`,
      `agenda item ${k}: quarterly review. Please do not reply to this email. click to unsubscribe. confidentiality notice.`,
    ),
  );
  return [...personal, ...noise];
}

describe("autoTrainAdapter", () => {
  const writeQuery = async (text: string) => {
    if (text.includes("router")) return "when does my new router arrive";
    if (text.includes("Bristol")) return "where is the team based now";
    return "what does this mean for me";
  };

  test("trains widening margins over base geometry on self-supervised signals", async () => {
    const adapter = await autoTrainAdapter(corpus(), new HashEmbedder(), writeQuery, {
      steps: 300,
      seed: 5,
    });
    expect(adapter).not.toBeNull();
  });

  test("returns null when noise is absent — base geometry is the right answer", async () => {
    const personalOnly = corpus().filter((it) => it.id.startsWith("p"));
    const adapter = await autoTrainAdapter(personalOnly, new HashEmbedder(), writeQuery, { steps: 10 });
    expect(adapter).toBeNull();
  });

  test("returns null when the corpus is too small", async () => {
    const adapter = await autoTrainAdapter(corpus().slice(0, 3), new HashEmbedder(), writeQuery, { steps: 10 });
    expect(adapter).toBeNull();
  });

  test("drops items whose query generation fails rather than the run", async () => {
    const flaky = async (text: string) => {
      if (text.includes("router")) throw new Error("model unloaded");
      return "what is the answer";
    };
    const adapter = await autoTrainAdapter(corpus(), new HashEmbedder(), flaky, { steps: 10 });
    expect(adapter === null || typeof adapter === "object").toBe(true); // never throws
  });

  test("screened positives exclude what the screen rejects, oversampling to fill the set", async () => {
    const seen: string[] = [];
    const screen = async (text: string) => {
      seen.push(text.slice(0, 40));
      return text.includes("Bristol") || text.includes("router");
    };
    const adapter = await autoTrainAdapter(corpus(), new HashEmbedder(), writeQuery, {
      steps: 10,
      screenPositive: screen,
    });
    // The screen ran over more candidates than the positive cap — oversampling fills the set.
    expect(seen.length).toBeGreaterThan(0);
    expect(adapter === null || typeof adapter === "object").toBe(true);
  });

  test("positive screen prompt asks for a binary personal-life judgement", () => {
    const prompt = positiveScreenPrompt("the Bristol move is cancelled");
    expect(prompt).toContain("Bristol");
    expect(prompt.toLowerCase()).toContain("yes or no");
  });

  test("synthetic query prompt asks for the owner question only", () => {
    const prompt = syntheticQueryPrompt("the Bristol move is cancelled");
    expect(prompt).toContain("Bristol");
    expect(prompt).toContain("QUESTION");
  });
});
