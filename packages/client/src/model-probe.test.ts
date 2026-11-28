import { describe, expect, test } from "bun:test";
import { probeLocalModel, type LocalModelProbeOptions } from "./model-probe";

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function chatBody(content: string, extra: Record<string, unknown> = {}) {
  return { choices: [{ message: { role: "assistant", content, ...extra } }] };
}

function options(fetch: LocalModelProbeOptions["fetch"]): LocalModelProbeOptions {
  return { baseUrl: "http://localhost:11434/v1", model: "qwen3:4b-instruct", fetch };
}

describe("probeLocalModel", () => {
  test("a normal endpoint answers content and parseable JSON", async () => {
    const seen: string[] = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      seen.push(String(JSON.parse(String(init?.body)).response_format?.type ?? "plain"));
      return response(chatBody(seen.length === 1 ? "yes" : '{"ok":true}'));
    }) as unknown as typeof fetch;
    const r = await probeLocalModel(options(fetcher));
    expect(r).toMatchObject({ ok: true, content: true, reasoningOnly: false, json: true, jsonModeRejected: false });
    expect(r.problems).toEqual([]);
    expect(seen).toEqual(["plain", "json_object"]);
  });

  test("a hybrid reasoning model that returns no content is not ok and names the fix", async () => {
    const fetcher = (async () => response(chatBody("", { reasoning: "thinking hard" }))) as unknown as typeof fetch;
    const r = await probeLocalModel(options(fetcher));
    expect(r.ok).toBe(false);
    expect(r.reasoningOnly).toBe(true);
    expect(r.json).toBe(null);
    expect(r.problems.join(" ")).toContain("instruct/non-thinking");
  });

  test("OpenAI-style reasoning_content is named as hidden reasoning too", async () => {
    const fetcher = (async () => response(chatBody("", { reasoning_content: "working" }))) as unknown as typeof fetch;
    const result = await probeLocalModel({ ...options(fetcher), model: "hybrid" });
    expect(result.reasoningOnly).toBe(true);
    expect(result.problems.join(" ")).toContain("instruct/non-thinking");
  });

  test("a JSON-mode rejection is reported without response text", async () => {
    let calls = 0;
    const fetcher = (async () => {
      calls++;
      return calls === 1 ? response(chatBody("yes")) : response({ error: "secret bearer echoed" }, 400);
    }) as unknown as typeof fetch;
    const r = await probeLocalModel(options(fetcher));
    expect(r.ok).toBe(true);
    expect(r.json).toBe(false);
    expect(r.jsonModeRejected).toBe(true);
    expect(r.problems.join(" ")).toContain("response_format");
    expect(r.problems.join(" ")).not.toContain("secret");
  });

  test("a response body timeout is reported as a timeout", async () => {
    const stalled = {
      ok: true,
      status: 200,
      json: async () => {
        throw new DOMException("timed out", "TimeoutError");
      },
    } as unknown as Response;
    const fetcher = (async () => stalled) as unknown as typeof fetch;
    const r = await probeLocalModel(options(fetcher));
    expect(r.problems.join(" ")).toContain("no answer within");
    expect(r.problems.join(" ")).not.toContain("no chat choice");
  });

  test("transport failure and a bad base URL are data, not throws", async () => {
    const fetcher = (async () => {
      throw new Error("connect failed");
    }) as unknown as typeof fetch;
    const down = await probeLocalModel(options(fetcher));
    expect(down.ok).toBe(false);
    expect(down.problems.join(" ")).toContain("cannot reach");
    const bad = await probeLocalModel({ ...options(fetcher), baseUrl: "notaurl" });
    expect(bad.ok).toBe(false);
    expect(bad.problems[0]).toContain("not an http(s) URL");
    const credentialish = await probeLocalModel({
      ...options(fetcher),
      baseUrl: "http:/me:secret@example.test/?token=hush",
    });
    expect(credentialish.problems.join(" ")).not.toMatch(/secret|hush|example\.test/);
  });
});
