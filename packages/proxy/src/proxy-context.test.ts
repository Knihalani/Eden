import { afterAll, describe, expect, test } from "bun:test";
import { buildPartner, createHandler } from "@eden/server";
import { StaticSource } from "@eden/sources";
import { createProxy } from "./proxy";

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
