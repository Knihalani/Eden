import { describe, expect, test } from "bun:test";
import { SourceMap } from "@eden/graph";
import { Budget } from "@eden/llm";
import type { AgentEvent } from "@eden/protocol";
import { StaticSource, type Source } from "@eden/sources";
import { ItemCache } from "./cache";
import { ContextPartner, type PartnerDeps } from "./partner";
import { DEFAULT_CONFIG } from "./config";
import { stripFormInstructions } from "./probes";

// D2185: a reply-shape instruction ("Answer in one sentence.", "Tell me briefly.") is about the answer's form,
// never its content — nothing in it names anything a source could hold. Left in, its words read as acting
// imperatives and dilute every term score, and a question carrying one went silently unanswered.

describe("stripFormInstructions (D2185)", () => {
  test("a trailing form instruction goes, the question stays", () => {
    expect(stripFormInstructions("When is mum's birthday? Answer in one sentence.")).toBe("When is mum's birthday?");
    expect(stripFormInstructions("When is mum's birthday? Tell me briefly.")).toBe("When is mum's birthday?");
    expect(stripFormInstructions("Book the Lisbon train for Friday. Keep it short.")).toBe(
      "Book the Lisbon train for Friday.",
    );
  });

  test("a sentence with a content word is kept whole", () => {
    expect(stripFormInstructions("Tell me the details of the trip")).toBe("Tell me the details of the trip");
    expect(stripFormInstructions("What is the sentence in the contract about?")).toBe(
      "What is the sentence in the contract about?",
    );
  });

  test("a bare question is untouched", () => {
    expect(stripFormInstructions("When is mum's birthday?")).toBe("When is mum's birthday?");
  });

  test("an alphanumeric identifier is content, never form vocabulary", () => {
    expect(stripFormInstructions("Show me BRIEF-123")).toBe("Show me BRIEF-123");
    expect(stripFormInstructions("Summarize the brief in short form")).toBe("Summarize the brief in short form");
  });

  test("a bare number stays neutral but does not strip content", () => {
    expect(stripFormInstructions("When is the meeting? Answer in 3 sentences.")).toBe("When is the meeting?");
  });

  test("line breaks and spacing of kept sentences survive", () => {
    const text = "I went to the store on the 15th.\nWhat's on my calendar on the 15th?";
    expect(stripFormInstructions(text)).toBe(text);
    const stripped = "Book the train.\nKeep it short.";
    expect(stripFormInstructions(stripped)).toBe("Book the train.");
  });
});

const scope = { tenantId: "t", userId: "u1", sessionId: "s1" };
let clock = 1_700_000_000_000;
const ev = (e: Record<string, unknown>) => ({ ...scope, at: clock++, ...e }) as AgentEvent;

const notes = new StaticSource("notes", "The user's notes", [
  {
    ref: "family",
    title: "family.md",
    text: "Mum's birthday is March 14. She wants the blue scarf from the market in Lisbon.",
  },
]);

function partner(extra: Partial<PartnerDeps> = {}, sources: Source[] = [notes]) {
  return new ContextPartner({
    sources: async () => sources,
    sourceMap: new SourceMap(),
    cache: new ItemCache(),
    budget: new Budget(),
    model: null,
    ...extra,
    config: { ...DEFAULT_CONFIG, ...extra.config },
  });
}

describe("form instructions in a request (D2185)", () => {
  test("a question with a trailing form instruction is answered like the bare question", async () => {
    for (const text of [
      "When is mum's birthday?",
      "When is mum's birthday? Answer in one sentence.",
      "When is mum's birthday? Tell me briefly.",
      "When is mum's birthday and what does she want? Answer in one sentence.",
    ]) {
      const p = partner();
      // Warm the user's cache first (the sidecar syncs at boot in production; here the first sight starts it).
      await p.observe(ev({ kind: "user_message", text: "hello", sessionId: "warm" }), { waitMs: 500 });
      await Bun.sleep(50);
      const r = await p.observe(ev({ kind: "user_message", text }), { waitMs: 2_000 });
      expect(r.injection?.citations.map((c) => c.itemId) ?? []).toContain("notes:family");
    }
  });

  test("a question naming nothing of the user's stays silent either way", async () => {
    for (const text of ["What is the capital of France?", "What is the capital of France? Be concise."]) {
      const p = partner();
      const r = await p.observe(ev({ kind: "user_message", text }), { waitMs: 2_000 });
      expect(r.injection ?? null).toBeNull();
    }
  });
});

test("a numeric range in a reply-length instruction is neutral too (D2185 review)", () => {
  expect(stripFormInstructions("When is x? Answer in 2-3 sentences.")).toBe("When is x?");
  // An identifier with digits is never reply-shape vocabulary, hyphenated or not.
  expect(stripFormInstructions("Tell me about the BRIEF-123 incident.")).toBe("Tell me about the BRIEF-123 incident.");
  // A range that is the content, not the measure of a length unit, is never neutral: the request survives.
  expect(stripFormInstructions("Show me lines 10-20.")).toBe("Show me lines 10-20.");
  expect(stripFormInstructions("Read lines 10-20 of the file.")).toBe("Read lines 10-20 of the file.");
  // A parenthesised range is meta-commentary on the length, as neutral as the measure before the unit.
  expect(stripFormInstructions("What is on today? Answer in a few sentences (2-3).")).toBe("What is on today?");
});
