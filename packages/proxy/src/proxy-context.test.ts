import { afterAll, describe, expect, test } from "bun:test";
import { buildPartner, createHandler } from "@eden/server";
import { StaticSource } from "@eden/sources";
import { compileContextMessages } from "./context-compiler";
import { createProxy, fromAnthropic, fromResponses, toAnthropic, toResponses } from "./proxy";

// D2194: the proxy compacts bulky old tool output before upstream while keeping the active turn whole.

const KEY = "k_proxy_context_0123456789";
const partner = buildPartner({ sources: async () => [new StaticSource("empty", "Empty", [])], model: null });
const eden = Bun.serve({ port: 0, fetch: createHandler(partner, { keys: new Map([[KEY, "acme"]]), dev: false }) });
const seen: { body: any }[] = [];
const upstream = Bun.serve({
  port: 0,
  async fetch(req) {
    seen.push({ body: await req.json() });
    return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
  },
});
afterAll(() => {
  eden.stop(true);
  upstream.stop(true);
  partner.stopSync();
});

const post = async (proxy: (r: Request) => Promise<Response>, messages: unknown[]) => {
  const res = await proxy(
    new Request("http://proxy/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer sk-upstream",
        "content-type": "application/json",
        "x-eden-user-id": "compact-user",
        "x-eden-session-id": "compact-session",
      },
      body: JSON.stringify({ model: "m", messages }),
    }),
  );
  expect(res.status).toBe(200);
};

describe("proxy context compilation (D2194)", () => {
  test("Anthropic signed-thinking replies are never compacted, however long their text", () => {
    const long = `analysis ${"r".repeat(5_000)}`;
    const messages = [
      { role: "user", content: "q" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "chain", signature: "sig123" },
          { type: "text", text: long },
        ],
      },
      { role: "assistant", content: "consumed" },
      { role: "user", content: "next" },
    ];
    const view = fromAnthropic(messages)!;
    const keyOf = (m: { role?: unknown; content?: unknown; tool_call_id?: unknown }) =>
      `${String(m.role)}:${String(m.tool_call_id)}:${String(m.content)}`;
    const compiled = compileContextMessages(
      view.messages,
      { budgetTokens: 50, protectMessages: 0 },
      { rewrites: new Map() },
      keyOf,
    );
    // The normalized assistant message is ineligible: no compaction marker, original bytes preserved.
    const assistants = compiled.messages.filter((m) => m.role === "assistant");
    for (const a of assistants) expect(String(a.content)).not.toContain("[Eden context compaction:");
  });

  test("pure-text Anthropic replies compact while citation-bearing ones do not", () => {
    const long = `analysis ${"r".repeat(5_000)}`;
    const withCitations = [
      { role: "user", content: "q" },
      {
        role: "assistant",
        content: [{ type: "text", text: long, citations: [{ type: "web", url: "https://x" }] }],
      },
      { role: "assistant", content: "consumed" },
      { role: "user", content: "next" },
    ];
    const keyOf = (m: { role?: unknown; content?: unknown }) => `${String(m.role)}:${String(m.content)}`;
    const ineligible = compileContextMessages(
      fromAnthropic(withCitations)!.messages,
      { budgetTokens: 50, protectMessages: 0 },
      { rewrites: new Map() },
      keyOf,
    );
    expect(ineligible.compacted).toBe(0);
    const pure = [
      { role: "user", content: "q" },
      { role: "assistant", content: [{ type: "text", text: long }] },
      { role: "assistant", content: "consumed" },
      { role: "user", content: "next" },
    ];
    const eligible = compileContextMessages(
      fromAnthropic(pure)!.messages,
      { budgetTokens: 50, protectMessages: 0 },
      { rewrites: new Map() },
      keyOf,
    );
    expect(eligible.compacted).toBe(1);
    expect(String(eligible.messages[1]!.content)).toContain("[Eden context compaction:");
  });

  test("native Responses output messages are never compacted into an invalid shape", () => {
    const long = `analysis ${"r".repeat(5_000)}`;
    const items = [
      { type: "message", role: "user", content: "q" },
      {
        type: "message",
        id: "msg_123",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: long, annotations: [] }],
      },
      { type: "message", role: "assistant", content: "consumed" },
      { type: "message", role: "user", content: "next" },
    ];
    const view = fromResponses(items)!;
    const keyOf = (m: { role?: unknown; content?: unknown }) => `${String(m.role)}:${String(m.content)}`;
    const compiled = compileContextMessages(
      view.messages,
      { budgetTokens: 50, protectMessages: 0 },
      { rewrites: new Map() },
      keyOf,
    );
    const assistants = compiled.messages.filter((m) => m.role === "assistant");
    expect(assistants.some((a) => String(a.content).includes("[Eden context compaction:"))).toBe(false);
  });

  test("compacted Responses tool output keeps its native item and call id", () => {
    const long = `BEGIN ${"noise\n".repeat(300)} END`;
    const items = [
      { type: "message", role: "user", content: "inspect" },
      { type: "function_call_output", call_id: "call_1", output: long },
      { type: "message", role: "user", content: "what now?" },
    ];
    const view = fromResponses(items)!;
    const state = { rewrites: new Map() };
    const keyOf = (m: { role?: unknown; content?: unknown; tool_call_id?: unknown }) =>
      `${String(m.role)}:${String(m.tool_call_id)}:${String(m.content)}`;
    const compiled = compileContextMessages(
      view.messages,
      { budgetTokens: 50, toolChars: 400, protectMessages: 0 },
      state,
      keyOf,
    );
    expect(compiled.changed).toBe(true);
    const out = toResponses(view, compiled.messages) as Record<string, unknown>[];
    expect(out[1]).toMatchObject({ type: "function_call_output", call_id: "call_1" });
    expect(String(out[1]!.output)).toContain("[Eden context compaction:");
  });

  test("compacted Anthropic tool output stays in its tool_result block", () => {
    const long = `BEGIN ${"noise\n".repeat(300)} END`;
    const original = [
      { role: "user", content: "inspect" },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: long }] },
      { role: "user", content: "what now?" },
    ];
    const view = fromAnthropic(original);
    const state = { rewrites: new Map() };
    const keyOf = (m: { role?: unknown; content?: unknown; tool_call_id?: unknown }) =>
      `${String(m.role)}:${String(m.tool_call_id)}:${String(m.content)}`;
    const compiled = compileContextMessages(
      view.messages,
      { budgetTokens: 50, toolChars: 400, protectMessages: 0 },
      state,
      keyOf,
    );
    expect(compiled.changed).toBe(true);
    const out = toAnthropic(original, view, compiled.messages) as { content: Record<string, unknown>[] }[];
    expect(out).not.toBeNull();
    const block = out[1]!.content[0]!;
    expect(block).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1" });
    expect(String(block.content)).toContain("[Eden context compaction:");
  });

  test("compacting an Anthropic tool result keeps its image parts", () => {
    const long = `SHOT ${"pixels\n".repeat(300)} END`;
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBOR" } };
    const original = [
      { role: "user", content: "look" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "shot", input: {} }] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: long }, image] }],
      },
      { role: "assistant", content: "I see a screenshot with mostly noise." },
      { role: "user", content: "what do you see?" },
    ];
    const view = fromAnthropic(original);
    const keyOf = (m: { role?: unknown; content?: unknown; tool_call_id?: unknown }) =>
      `${String(m.role)}:${String(m.tool_call_id)}:${String(m.content)}`;
    const compiled = compileContextMessages(
      view.messages,
      { budgetTokens: 50, toolChars: 400, protectMessages: 0 },
      { rewrites: new Map() },
      keyOf,
    );
    expect(compiled.compacted).toBe(1);
    const out = toAnthropic(original, view, compiled.messages) as typeof original;
    const inner = (out[2]!.content as Record<string, unknown>[])[0]!.content as Record<string, unknown>[];
    expect(String(inner[0]!.text)).toContain("Eden context compaction");
    expect(inner[1]).toEqual(image);
  });

  test("parallel Anthropic tool results in one message are each compacted in place", () => {
    const longA = `A ${"noise-a\n".repeat(300)} END-A`;
    const longB = `B ${"noise-b\n".repeat(300)} END-B`;
    const original = [
      { role: "user", content: "run both" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_a", name: "read", input: {} },
          { type: "tool_use", id: "toolu_b", name: "read", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_a", content: longA },
          { type: "tool_result", tool_use_id: "toolu_b", content: longB },
        ],
      },
      { role: "assistant", content: "both reads are in." },
      { role: "user", content: "what now?" },
    ];
    const view = fromAnthropic(original);
    const keyOf = (m: { role?: unknown; content?: unknown; tool_call_id?: unknown }) =>
      `${String(m.role)}:${String(m.tool_call_id)}:${String(m.content)}`;
    const compiled = compileContextMessages(
      view.messages,
      { budgetTokens: 50, toolChars: 400, protectMessages: 0 },
      { rewrites: new Map() },
      keyOf,
    );
    expect(compiled.compacted).toBe(2);
    const out = toAnthropic(original, view, compiled.messages) as typeof original;
    const results = (out[2]!.content as Record<string, unknown>[]).filter((b) => b.type === "tool_result");
    expect(results).toHaveLength(2);
    for (const r of results) {
      expect(String(r.content)).toContain("Eden context compaction");
      expect(String(r.content).length).toBeLessThan(600);
    }
    expect(results[0]).toMatchObject({ tool_use_id: "toolu_a" });
    expect(results[1]).toMatchObject({ tool_use_id: "toolu_b" });
  });

  test("tool compaction before Anthropic thinking leaves every signed thinking block untouched", () => {
    const long = `BEGIN ${"noise\n".repeat(300)} END`;
    const thinking1 = { type: "thinking", thinking: "first", signature: "sig-1" };
    const thinking2 = { type: "thinking", thinking: "second", signature: "sig-2" };
    const original = [
      { role: "user", content: "inspect" },
      { role: "assistant", content: [thinking1, { type: "tool_use", id: "toolu_1", name: "read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: long }] },
      { role: "assistant", content: [thinking2, { type: "text", text: "answer" }] },
      { role: "user", content: "continue" },
    ];
    const view = fromAnthropic(original);
    const state = { rewrites: new Map() };
    const keyOf = (m: { role?: unknown; content?: unknown; tool_call_id?: unknown }) =>
      `${String(m.role)}:${String(m.tool_call_id)}:${String(m.content)}`;
    const compiled = compileContextMessages(
      view.messages,
      { budgetTokens: 50, toolChars: 400, protectMessages: 0 },
      state,
      keyOf,
    );
    expect(compiled.changed).toBe(true);
    const out = toAnthropic(original, view, compiled.messages) as typeof original;
    expect(out[1]!.content[0]).toEqual(thinking1);
    expect(out[3]!.content[0]).toEqual(thinking2);
    expect((out[2]!.content as Record<string, unknown>[])[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "toolu_1",
    });
  });

  test("old tool bulk is compacted once, the tail is whole, and the compiled prefix stays stable", async () => {
    const proxy = createProxy({
      upstream: `${upstream.url.href}v1`,
      edenUrl: eden.url.href,
      edenApiKey: KEY,
      waitMs: 10,
      speculate: false,
      context: { budgetTokens: 100, toolChars: 500, protectMessages: 2 },
    });
    const long = `BEGIN ${"log line\n".repeat(400)} END`;
    const firstTurn = [
      { role: "system", content: "instructions" },
      { role: "user", content: "inspect the build" },
      { role: "assistant", content: "I will inspect it." },
      { role: "tool", content: long },
      { role: "assistant", content: "The failure is near the end." },
      { role: "user", content: "summarise it" },
    ];
    await post(proxy, firstTurn);
    const first = seen.at(-1)!.body.messages;
    expect(String(first[3].content)).toContain("[Eden context compaction:");
    expect(String(first[3].content).length).toBeLessThan(1_000);
    expect(first[0]).toEqual(firstTurn[0]);
    expect(first.at(-1)).toEqual(firstTurn.at(-1));

    const secondTurn = [
      ...firstTurn,
      { role: "assistant", content: "summary" },
      { role: "user", content: "next step?" },
    ];
    await post(proxy, secondTurn);
    const second = seen.at(-1)!.body.messages;
    expect(second.slice(0, first.length)).toEqual(first);
    expect(second.at(-1)).toEqual(secondTurn.at(-1));
  });
});

describe("schema pruning (opt-in)", () => {
  const mkMessages = (turns: number) => {
    const msgs: any[] = [{ role: "system", content: "sys" }];
    for (let i = 0; i < turns; i++) {
      msgs.push({ role: "user", content: `question ${i}` });
      msgs.push({
        role: "assistant",
        content: "ans",
        tool_calls: [{ id: `c${i}`, type: "function", function: { name: "read_file", arguments: "{}" } }],
      });
      msgs.push({ role: "tool", tool_call_id: `c${i}`, content: "data" });
    }
    return msgs;
  };
  const tools = () => [
    { type: "function", function: { name: "read_file", description: "reads", parameters: {} } },
    { type: "function", function: { name: "write_file", description: "writes", parameters: {} } },
    { type: "function", function: { name: "deploy", description: "deploys", parameters: {} } },
  ];
  const postWithTools = async (
    proxy: (r: Request) => Promise<Response>,
    messages: unknown[],
    toolList: unknown[],
    user = "prune-user",
  ) => {
    const res = await proxy(
      new Request("http://proxy/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer sk-upstream",
          "content-type": "application/json",
          "x-eden-user-id": user,
          "x-eden-session-id": "prune-session",
        },
        body: JSON.stringify({ model: "m", messages, tools: toolList }),
      }),
    );
    expect(res.status).toBe(200);
  };
  test("never-called tools drop past the turn threshold, called and named ones stay", async () => {
    seen.length = 0;
    const proxy = createProxy({
      upstream: `http://localhost:${upstream.port}`,
      edenUrl: `http://localhost:${eden.port}`,
      edenApiKey: KEY,
      schemaPruneTurns: 3,
    });
    const msgs = mkMessages(5);
    msgs.push({ role: "user", content: "now use deploy please" });
    await postWithTools(proxy as any, msgs, tools());
    const names = seen.at(-1)!.body.tools.map((t: any) => t.function.name);
    expect(names).toContain("read_file");
    expect(names).toContain("deploy");
    expect(names).not.toContain("write_file");
  });
  test("nothing prunes below the turn threshold", async () => {
    seen.length = 0;
    const proxy = createProxy({
      upstream: `http://localhost:${upstream.port}`,
      edenUrl: `http://localhost:${eden.port}`,
      edenApiKey: KEY,
      schemaPruneTurns: 30,
    });
    await postWithTools(proxy as any, mkMessages(5), tools());
    expect(seen.at(-1)!.body.tools).toHaveLength(3);
  });
  test("provider-run tools are never pruned", async () => {
    seen.length = 0;
    const proxy = createProxy({
      upstream: `http://localhost:${upstream.port}`,
      edenUrl: `http://localhost:${eden.port}`,
      edenApiKey: KEY,
      schemaPruneTurns: 3,
    });
    await postWithTools(proxy as any, mkMessages(5), [...tools(), { type: "web_search" }]);
    const types = seen.at(-1)!.body.tools.map((t: any) => t.type);
    expect(types).toContain("web_search");
  });
  test("a forced tool_choice keeps its target even when never called", async () => {
    seen.length = 0;
    const proxy = createProxy({
      upstream: `http://localhost:${upstream.port}`,
      edenUrl: `http://localhost:${eden.port}`,
      edenApiKey: KEY,
      schemaPruneTurns: 3,
    });
    const res = await proxy(
      new Request("http://proxy/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer sk-upstream",
          "content-type": "application/json",
          "x-eden-user-id": "prune-user",
          "x-eden-session-id": "prune-session",
        },
        body: JSON.stringify({
          model: "m",
          messages: [...mkMessages(5), { role: "user", content: "proceed" }],
          tools: tools(),
          tool_choice: { type: "function", function: { name: "deploy" } },
        }),
      }),
    );
    expect(res.status).toBe(200);
    const names = seen.at(-1)!.body.tools.map((t: any) => t.function.name);
    expect(names).toContain("deploy");
  });
  test("required tool_choice with nothing eligible prunes nothing", async () => {
    seen.length = 0;
    const proxy = createProxy({
      upstream: `http://localhost:${upstream.port}`,
      edenUrl: `http://localhost:${eden.port}`,
      edenApiKey: KEY,
      schemaPruneTurns: 3,
    });
    const msgs: any[] = [{ role: "system", content: "sys" }];
    for (let i = 0; i < 5; i++) msgs.push({ role: "user", content: `q${i}` }, { role: "assistant", content: "a" });
    const idle = [
      { type: "function", function: { name: "write_file", description: "w", parameters: {} } },
      { type: "function", function: { name: "deploy", description: "d", parameters: {} } },
    ];
    const res = await proxy(
      new Request("http://proxy/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer sk-upstream",
          "content-type": "application/json",
          "x-eden-user-id": "prune-user",
          "x-eden-session-id": "prune-session",
        },
        body: JSON.stringify({ model: "m", messages: msgs, tools: idle, tool_choice: "required" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(seen.at(-1)!.body.tools).toHaveLength(2);
  });
  test("Anthropic format: trailing tool_result user messages do not hide the user's own words", async () => {
    seen.length = 0;
    const proxy = createProxy({
      upstream: `http://localhost:${upstream.port}`,
      edenUrl: `http://localhost:${eden.port}`,
      edenApiKey: KEY,
      schemaPruneTurns: 2,
    });
    const messages = [
      { role: "user", content: "question one" },
      { role: "user", content: "please use deploy for this" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "read_file", input: {} }],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "data" }] },
    ];
    const aTools = [
      { name: "read_file", description: "reads", input_schema: {} },
      { name: "write_file", description: "writes", input_schema: {} },
      { name: "deploy", description: "deploys", input_schema: {} },
    ];
    const res = await proxy(
      new Request("http://proxy/v1/messages", {
        method: "POST",
        headers: {
          authorization: "Bearer sk-upstream",
          "content-type": "application/json",
          "x-eden-user-id": "prune-user",
          "x-eden-session-id": "prune-session",
        },
        body: JSON.stringify({ model: "m", messages, tools: aTools, max_tokens: 100 }),
      }),
    );
    expect(res.status).toBe(200);
    const names = seen.at(-1)!.body.tools.map((t: any) => t.name);
    expect(names).toContain("read_file");
    expect(names).toContain("deploy");
    expect(names).not.toContain("write_file");
  });
  test("Responses format: user-named and custom-called tools survive, never-called drop", async () => {
    seen.length = 0;
    const proxy = createProxy({
      upstream: `http://localhost:${upstream.port}`,
      edenUrl: `http://localhost:${eden.port}`,
      edenApiKey: KEY,
      schemaPruneTurns: 3,
    });
    const input = [
      { role: "user", content: [{ type: "input_text", text: "first question" }] },
      { type: "function_call", call_id: "c1", name: "read_file", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "data" },
      { type: "custom_tool_call", call_id: "c2", name: "scratchpad", input: "notes" },
      { type: "custom_tool_call_output", call_id: "c2", output: "ok" },
      { role: "user", content: [{ type: "input_text", text: "second question" }] },
      { role: "user", content: [{ type: "input_text", text: "now use deploy please" }] },
    ];
    const rTools = [
      { type: "function", name: "read_file", description: "reads", parameters: {} },
      { type: "function", name: "write_file", description: "writes", parameters: {} },
      { type: "function", name: "deploy", description: "deploys", parameters: {} },
      { type: "custom", name: "scratchpad", description: "freeform" },
    ];
    const res = await proxy(
      new Request("http://proxy/v1/responses", {
        method: "POST",
        headers: {
          authorization: "Bearer sk-upstream",
          "content-type": "application/json",
          "x-eden-user-id": "prune-user",
          "x-eden-session-id": "prune-session",
        },
        body: JSON.stringify({ model: "m", input, tools: rTools }),
      }),
    );
    expect(res.status).toBe(200);
    const names = seen.at(-1)!.body.tools.map((t: any) => t.name);
    expect(names).toContain("read_file");
    expect(names).toContain("deploy");
    expect(names).toContain("scratchpad");
    expect(names).not.toContain("write_file");
  });
  test("a frozen prune never churns: re-admitted evidence does not restore the tool", async () => {
    seen.length = 0;
    const proxy = createProxy({
      upstream: `http://localhost:${upstream.port}`,
      edenUrl: `http://localhost:${eden.port}`,
      edenApiKey: KEY,
      schemaPruneTurns: 3,
    });
    const first = mkMessages(5);
    await postWithTools(proxy as any, first, tools(), "freeze-user");
    expect(seen.at(-1)!.body.tools.map((t: any) => t.function.name)).not.toContain("write_file");
    // Later history shows write_file being called after all. The frozen decision still drops it: re-adding it
    // would rewrite the tools array again and forfeit the provider's cache for the whole prompt a second time.
    const second = [
      ...first,
      {
        role: "assistant",
        content: "writing",
        tool_calls: [{ id: "w1", type: "function", function: { name: "write_file", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "w1", content: "ok" },
      { role: "user", content: "and now?" },
    ];
    await postWithTools(proxy as any, second, tools(), "freeze-user");
    expect(seen.at(-1)!.body.tools.map((t: any) => t.function.name)).not.toContain("write_file");
  });
  test("frozen decisions apply even when visible turns drop below the threshold", async () => {
    seen.length = 0;
    const proxy = createProxy({
      upstream: `http://localhost:${upstream.port}`,
      edenUrl: `http://localhost:${eden.port}`,
      edenApiKey: KEY,
      schemaPruneTurns: 3,
    });
    await postWithTools(proxy as any, mkMessages(5), tools(), "slide-user");
    expect(seen.at(-1)!.body.tools).toHaveLength(1);
    // The client compacts its history down to one visible user turn. The frozen decision still applies:
    // restoring the full list would rewrite the prompt's front bytes a second time.
    await postWithTools(
      proxy as any,
      [
        { role: "system", content: "sys" },
        { role: "user", content: "short now" },
      ],
      tools(),
      "slide-user",
    );
    expect(seen.at(-1)!.body.tools).toHaveLength(1);
  });
  test("headerless sessions with different openings never share a freeze", async () => {
    seen.length = 0;
    const proxy = createProxy({
      upstream: `http://localhost:${upstream.port}`,
      edenUrl: `http://localhost:${eden.port}`,
      edenApiKey: KEY,
      schemaPruneTurns: 3,
    });
    // First conversation freezes write_file away. No session header at all.
    const convoA = mkMessages(5);
    const res1 = await proxy(
      new Request("http://proxy/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer sk-upstream",
          "content-type": "application/json",
          "x-eden-user-id": "shared-user",
        },
        body: JSON.stringify({ model: "m", messages: convoA, tools: tools() }),
      }),
    );
    expect(res1.status).toBe(200);
    expect(seen.at(-1)!.body.tools).toHaveLength(1);
    // A different conversation for the same user, also headerless, opening differently and USING write_file.
    const convoB: any[] = [{ role: "system", content: "sys" }];
    for (let i = 0; i < 5; i++) {
      convoB.push({ role: "user", content: `different opening ${i}` });
      convoB.push({
        role: "assistant",
        content: "ans",
        tool_calls: [{ id: `w${i}`, type: "function", function: { name: "write_file", arguments: "{}" } }],
      });
      convoB.push({ role: "tool", tool_call_id: `w${i}`, content: "ok" });
    }
    await proxy(
      new Request("http://proxy/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer sk-upstream",
          "content-type": "application/json",
          "x-eden-user-id": "shared-user",
        },
        body: JSON.stringify({ model: "m", messages: convoB, tools: tools() }),
      }),
    );
    expect(seen.at(-1)!.body.tools.map((t: any) => t.function.name)).toContain("write_file");
  });
  test("anthropic-style any tool_choice never forwards an empty list", async () => {
    seen.length = 0;
    const proxy = createProxy({
      upstream: `http://localhost:${upstream.port}`,
      edenUrl: `http://localhost:${eden.port}`,
      edenApiKey: KEY,
      schemaPruneTurns: 3,
    });
    const msgs: any[] = [{ role: "system", content: "sys" }];
    for (let i = 0; i < 5; i++) msgs.push({ role: "user", content: `q${i}` }, { role: "assistant", content: "a" });
    const idle = [
      { type: "function", function: { name: "write_file", description: "w", parameters: {} } },
      { type: "function", function: { name: "deploy", description: "d", parameters: {} } },
    ];
    const res = await proxy(
      new Request("http://proxy/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer sk-upstream",
          "content-type": "application/json",
          "x-eden-user-id": "any-user",
          "x-eden-session-id": "any-session",
        },
        body: JSON.stringify({ model: "m", messages: msgs, tools: idle, tool_choice: { type: "any" } }),
      }),
    );
    expect(res.status).toBe(200);
    expect(seen.at(-1)!.body.tools).toHaveLength(2);
  });
  test("a tool the user names returns from the freeze, once and permanently", async () => {
    seen.length = 0;
    const proxy = createProxy({
      upstream: `http://localhost:${upstream.port}`,
      edenUrl: `http://localhost:${eden.port}`,
      edenApiKey: KEY,
      schemaPruneTurns: 3,
    });
    await postWithTools(proxy as any, mkMessages(5), tools(), "named-user");
    expect(seen.at(-1)!.body.tools.map((t: any) => t.function.name)).not.toContain("write_file");
    // The user explicitly asks for the pruned tool: correctness outranks cache stability, so it returns.
    const asking = [...mkMessages(5), { role: "user", content: "please use write_file now" }];
    await postWithTools(proxy as any, asking, tools(), "named-user");
    expect(seen.at(-1)!.body.tools.map((t: any) => t.function.name)).toContain("write_file");
    // And it stays: leaving the frozen set was permanent, so the tools array does not churn turn to turn.
    await postWithTools(proxy as any, mkMessages(6), tools(), "named-user");
    const last = seen.at(-1)!.body.tools.map((t: any) => t.function.name);
    expect(last).toContain("write_file");
    expect(last).not.toContain("deploy");
  });
  test("Responses string input names a frozen tool back into the list", async () => {
    seen.length = 0;
    const proxy = createProxy({
      upstream: `http://localhost:${upstream.port}`,
      edenUrl: `http://localhost:${eden.port}`,
      edenApiKey: KEY,
      schemaPruneTurns: 2,
    });
    const rTools = [
      { type: "function", name: "read_file", description: "reads", parameters: {} },
      { type: "function", name: "write_file", description: "writes", parameters: {} },
    ];
    const postR = async (input: unknown) => {
      const res = await proxy(
        new Request("http://proxy/v1/responses", {
          method: "POST",
          headers: {
            authorization: "Bearer sk-upstream",
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "m", conversation: "conv_str", input, tools: rTools }),
        }),
      );
      expect(res.status).toBe(200);
    };
    await postR([
      { role: "user", content: "first" },
      { type: "function_call", call_id: "c1", name: "read_file", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "ok" },
      { role: "user", content: "second" },
    ]);
    expect(seen.at(-1)!.body.tools.map((t: any) => t.name)).not.toContain("write_file");
    // A plain-string follow-up in the same conversation names the pruned tool: it returns.
    await postR("please use write_file now");
    expect(seen.at(-1)!.body.tools.map((t: any) => t.name)).toContain("write_file");
  });
  test("no schemaPruneTurns means nothing is ever pruned", async () => {
    seen.length = 0;
    const proxy = createProxy({
      upstream: `http://localhost:${upstream.port}`,
      edenUrl: `http://localhost:${eden.port}`,
      edenApiKey: KEY,
    });
    await postWithTools(proxy as any, mkMessages(9), tools());
    expect(seen.at(-1)!.body.tools).toHaveLength(3);
  });
});

describe("usage measurement", () => {
  test("anthropic non-streaming usage reports cache read and write tokens", async () => {
    const usageSeen: any[] = [];
    const usageUpstream = Bun.serve({
      port: 0,
      async fetch() {
        return Response.json({
          type: "message",
          usage: {
            input_tokens: 1000,
            output_tokens: 50,
            cache_creation_input_tokens: 800,
            cache_read_input_tokens: 150,
          },
        });
      },
    });
    try {
      const proxy = createProxy({
        upstream: `http://localhost:${usageUpstream.port}`,
        edenUrl: `http://localhost:${eden.port}`,
        edenApiKey: KEY,
        onUsage: (r) => usageSeen.push(r),
      });
      const res = await proxy(
        new Request("http://proxy/v1/messages", {
          method: "POST",
          headers: {
            "x-api-key": "k",
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
            "x-eden-user-id": "u1",
            "x-eden-session-id": "s1",
          },
          body: JSON.stringify({ model: "m", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }),
        }),
      );
      await res.text();
      expect(usageSeen).toHaveLength(1);
      expect(usageSeen[0]).toMatchObject({
        route: "anthropic",
        inputTokens: 1000,
        outputTokens: 50,
        cacheReadTokens: 150,
        cacheWriteTokens: 800,
        userId: "u1",
        sessionId: "s1",
      });
    } finally {
      usageUpstream.stop(true);
    }
  });
  test("openai streaming usage rides the final chunk", async () => {
    const usageSeen: any[] = [];
    const streamUpstream = Bun.serve({
      port: 0,
      async fetch() {
        const enc = new TextEncoder();
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
              c.enqueue(
                enc.encode(
                  'data: {"usage":{"prompt_tokens":500,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":400}}}\n\n',
                ),
              );
              c.enqueue(enc.encode("data: [DONE]\n\n"));
              c.close();
            },
          }),
          { headers: { "content-type": "Text/Event-Stream; charset=utf-8" } },
        );
      },
    });
    try {
      const proxy = createProxy({
        upstream: `http://localhost:${streamUpstream.port}`,
        edenUrl: `http://localhost:${eden.port}`,
        edenApiKey: KEY,
        onUsage: (r) => usageSeen.push(r),
      });
      const res = await proxy(
        new Request("http://proxy/v1/chat/completions", {
          method: "POST",
          headers: {
            authorization: "Bearer k",
            "content-type": "application/json",
            "x-eden-user-id": "u2",
            "x-eden-session-id": "s2",
          },
          body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }),
        }),
      );
      const text = await res.text();
      expect(text).toContain("[DONE]");
      expect(usageSeen).toHaveLength(1);
      expect(usageSeen[0]).toMatchObject({ inputTokens: 500, outputTokens: 20, cacheReadTokens: 400 });
    } finally {
      streamUpstream.stop(true);
    }
  });
  test("response bytes pass through untouched while measured", async () => {
    const usageSeen: any[] = [];
    const exact = '{"id":"x","usage":{"input_tokens":10,"output_tokens":5}}';
    const exactUpstream = Bun.serve({
      port: 0,
      async fetch() {
        return new Response(exact, { headers: { "content-type": "application/json" } });
      },
    });
    try {
      const proxy = createProxy({
        upstream: `http://localhost:${exactUpstream.port}`,
        edenUrl: `http://localhost:${eden.port}`,
        edenApiKey: KEY,
        onUsage: (r) => usageSeen.push(r),
      });
      const res = await proxy(
        new Request("http://proxy/v1/messages", {
          method: "POST",
          headers: {
            "x-api-key": "k",
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
            "x-eden-user-id": "u3",
            "x-eden-session-id": "s3",
          },
          body: JSON.stringify({ model: "m", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }),
        }),
      );
      expect(await res.text()).toBe(exact);
      expect(usageSeen).toHaveLength(1);
    } finally {
      exactUpstream.stop(true);
    }
  });
  test("a headerless session is attributed from the body's own user field", async () => {
    const usageSeen: any[] = [];
    const u = Bun.serve({
      port: 0,
      async fetch() {
        return Response.json({ usage: { prompt_tokens: 10, completion_tokens: 2 } });
      },
    });
    try {
      const proxy = createProxy({
        upstream: `http://localhost:${u.port}`,
        edenUrl: `http://localhost:${eden.port}`,
        edenApiKey: KEY,
        onUsage: (r) => usageSeen.push(r),
      });
      const res = await proxy(
        new Request("http://proxy/v1/chat/completions", {
          method: "POST",
          headers: { authorization: "Bearer k", "content-type": "application/json" },
          body: JSON.stringify({ model: "m", user: "body-user", messages: [{ role: "user", content: "hi" }] }),
        }),
      );
      await res.text();
      expect(usageSeen[0].userId).toBe("body-user");
    } finally {
      u.stop(true);
    }
  });
  test("a stream longer than the tap's memory still reports its final usage", async () => {
    const usageSeen: any[] = [];
    const u = Bun.serve({
      port: 0,
      async fetch() {
        const enc = new TextEncoder();
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(
                enc.encode(
                  'data: {"type":"message_start","message":{"usage":{"input_tokens":900,"cache_read_input_tokens":700}}}\n\n',
                ),
              );
              // Two megabytes of content push the flat prefix past any cap; the output count rides the end.
              const filler = `data: ${JSON.stringify({ type: "content_block_delta", delta: { text: "x".repeat(100_000) } })}\n\n`;
              for (let i = 0; i < 22; i++) c.enqueue(enc.encode(filler));
              c.enqueue(enc.encode('data: {"type":"message_delta","usage":{"output_tokens":321}}\n\n'));
              c.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    try {
      const proxy = createProxy({
        upstream: `http://localhost:${u.port}`,
        edenUrl: `http://localhost:${eden.port}`,
        edenApiKey: KEY,
        onUsage: (r) => usageSeen.push(r),
      });
      const res = await proxy(
        new Request("http://proxy/v1/messages", {
          method: "POST",
          headers: {
            "x-api-key": "k",
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
            "x-eden-user-id": "u9",
            "x-eden-session-id": "s9",
          },
          body: JSON.stringify({
            model: "m",
            max_tokens: 8,
            stream: true,
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      );
      await res.text();
      expect(usageSeen).toHaveLength(1);
      expect(usageSeen[0]).toMatchObject({ inputTokens: 900, outputTokens: 321, cacheReadTokens: 700 });
    } finally {
      u.stop(true);
    }
  });
  test("an in-stream anthropic error reports no usage", async () => {
    const usageSeen: any[] = [];
    const u = Bun.serve({
      port: 0,
      async fetch() {
        const enc = new TextEncoder();
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(
                enc.encode(
                  'data: {"type":"message_start","message":{"usage":{"input_tokens":500,"cache_read_input_tokens":100}}}\n\n',
                ),
              );
              c.enqueue(enc.encode('data: {"type":"error","error":{"type":"overloaded_error","message":"x"}}\n\n'));
              c.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    try {
      const proxy = createProxy({
        upstream: `http://localhost:${u.port}`,
        edenUrl: `http://localhost:${eden.port}`,
        edenApiKey: KEY,
        onUsage: (r) => usageSeen.push(r),
      });
      const res = await proxy(
        new Request("http://proxy/v1/messages", {
          method: "POST",
          headers: {
            "x-api-key": "k",
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
            "x-eden-user-id": "ue",
            "x-eden-session-id": "se",
          },
          body: JSON.stringify({
            model: "m",
            max_tokens: 8,
            stream: true,
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      );
      await res.text();
      expect(usageSeen).toHaveLength(0);
    } finally {
      u.stop(true);
    }
  });
  test("a terminal event larger than any window still reports, and the bytes pass through whole", async () => {
    const usageSeen: any[] = [];
    const imageText = "x".repeat(1_200_000);
    const u = Bun.serve({
      port: 0,
      async fetch() {
        const enc = new TextEncoder();
        return new Response(
          new ReadableStream({
            start(c) {
              // One giant terminal event, its opening long past the first megabyte.
              for (let i = 0; i < 15; i++)
                c.enqueue(
                  enc.encode(
                    `data: ${JSON.stringify({ type: "response.output_item.done", item: { text: imageText } })}\n\n`,
                  ),
                );
              const completed = {
                type: "response.completed",
                response: {
                  output: imageText,
                  usage: { input_tokens: 2000, output_tokens: 400, input_tokens_details: { cached_tokens: 1500 } },
                },
              };
              c.enqueue(enc.encode(`data: ${JSON.stringify(completed)}\n\n`));
              c.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    try {
      const proxy = createProxy({
        upstream: `http://localhost:${u.port}`,
        edenUrl: `http://localhost:${eden.port}`,
        edenApiKey: KEY,
        onUsage: (r) => usageSeen.push(r),
      });
      const res = await proxy(
        new Request("http://proxy/v1/responses", {
          method: "POST",
          headers: {
            authorization: "Bearer k",
            "content-type": "application/json",
            "x-eden-user-id": "ub",
            "x-eden-session-id": "sb",
          },
          body: JSON.stringify({ model: "m", stream: true, input: "hi" }),
        }),
      );
      const text = await res.text();
      expect(text.length).toBeGreaterThan(1_200_000);
      expect(usageSeen).toHaveLength(1);
      expect(usageSeen[0]).toMatchObject({ inputTokens: 2000, outputTokens: 400, cacheReadTokens: 1500 });
    } finally {
      u.stop(true);
    }
  });
});
