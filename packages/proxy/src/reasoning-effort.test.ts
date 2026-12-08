import { describe, expect, test } from "bun:test";
import { injectDisableThinking, injectReasoningEffort } from "./proxy";

describe("injectReasoningEffort (D2215)", () => {
  test("inserts the effort into a body that names none, every other byte the caller's own", () => {
    const raw = `{"model":"m","messages":[{"role":"user","content":"hi"}],"big":9007199254740993}`;
    const out = injectReasoningEffort(raw, "low")!;
    expect(out).toBe(
      `{"reasoning_effort":"low","model":"m","messages":[{"role":"user","content":"hi"}],"big":9007199254740993}`,
    );
    // The caller's large integer survives byte for byte (D653).
    expect(out).toContain("9007199254740993");
    expect(JSON.parse(out).reasoning_effort).toBe("low");
  });

  test("the caller's own reasoning_effort wins", () => {
    expect(injectReasoningEffort(`{"reasoning_effort":"high","model":"m"}`, "low")).toBeNull();
    expect(injectReasoningEffort(`{"model":"m","reasoning_effort":"minimal"}`, "low")).toBeNull();
  });

  test("whitespace before the first key is kept", () => {
    const out = injectReasoningEffort(`{ "model": "m" }`, "low")!;
    expect(out).toBe(`{"reasoning_effort":"low", "model": "m" }`);
    expect(JSON.parse(out).model).toBe("m");
  });

  test("an empty object takes the key with no comma", () => {
    expect(JSON.parse(injectReasoningEffort(`{}`, "low")!).reasoning_effort).toBe("low");
  });

  test("fails open on what does not scan as one object", () => {
    expect(injectReasoningEffort("not json", "low")).toBeNull();
    expect(injectReasoningEffort(`{"unclosed`, "low")).toBeNull();
    expect(injectReasoningEffort(`[1,2]`, "low")).toBeNull();
  });

  test("an effort needing escapes is a proper JSON string", () => {
    const out = injectReasoningEffort(`{"model":"m"}`, 'we"ird')!;
    expect(JSON.parse(out).reasoning_effort).toBe('we"ird');
  });
});

describe("injectDisableThinking (D2244)", () => {
  test("inserts the kwargs into a body that names neither key, every other byte the caller's own", () => {
    const raw = `{"model":"m","messages":[{"role":"user","content":"hi"}],"big":9007199254740993}`;
    const out = injectDisableThinking(raw)!;
    expect(out).toBe(
      `{"chat_template_kwargs":{"enable_thinking":false},"model":"m","messages":[{"role":"user","content":"hi"}],"big":9007199254740993}`,
    );
    expect(out).toContain("9007199254740993");
    expect(JSON.parse(out).chat_template_kwargs.enable_thinking).toBe(false);
  });

  test("the caller's own keys win", () => {
    expect(injectDisableThinking(`{"chat_template_kwargs":{"enable_thinking":true}}`)).toBeNull();
    expect(injectDisableThinking(`{"enable_thinking":true,"model":"m"}`)).toBeNull();
  });

  test("an empty object takes the key with no comma", () => {
    expect(JSON.parse(injectDisableThinking(`{}`)!).chat_template_kwargs.enable_thinking).toBe(false);
  });

  test("fails open on what does not scan as one object", () => {
    expect(injectDisableThinking("not json")).toBeNull();
    expect(injectDisableThinking(`[1,2]`)).toBeNull();
  });
});
