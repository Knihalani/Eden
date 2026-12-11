import { afterAll, describe, expect, test } from "bun:test";
import { SourceMap } from "@eden/graph";
import { buildPartner, createHandler } from "@eden/server";
import { StaticSource } from "@eden/sources";
import { createProxy, type ProxyOptions } from "./proxy";

// D2258: the instant path's packet for a cue the waited composition answered is noise read first. Measured on
// the production shape: "what meetings do I have this week?" placed the lexical instant block ahead of the
// candidates block that seated the week's actual events, and the model answered from the first block it read.

const KEY = "k_proxy_noise_0123456789ab";
const sources = new StaticSource("calendar", "The user's calendar", [
  { ref: "evt-priya", title: "Lunch with Priya Raman", text: "Thursday 12:30 at Dishoom, confirmed" },
  {
    ref: "evt-noise",
    title: "Priya Raman newsletter mention",
    text: "Priya Raman wrote a newsletter about lunch spots",
  },
]);
const sourceMap = new SourceMap();
const partner = buildPartner({ sources: async () => [sources], model: null, sourceMap });
const eden = Bun.serve({ port: 0, fetch: createHandler(partner, { keys: new Map([[KEY, "acme"]]), dev: false }) });
const seen: any[] = [];
const upstream = Bun.serve({
  port: 0,
  async fetch(req) {
    seen.push(JSON.parse(await req.text()));
    return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
  },
});
afterAll(() => {
  eden.stop(true);
  upstream.stop(true);
  partner.stopSync();
});

const proxyFor = (options: Partial<ProxyOptions> = {}) =>
  createProxy({
    upstream: `${upstream.url.href}v1`,
    edenUrl: eden.url.href,
    edenApiKey: KEY,
    waitMs: 1500,
    ...options,
  });
const chat = (proxy: (r: Request) => Promise<Response>, body: unknown, headers: Record<string, string>) =>
  proxy(
    new Request("http://proxy/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer sk-upstream", "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );

describe("D2258: the instant packet drops where the waited composition answered its cue", () => {
  test("the upstream request carries one context block, not the instant noise ahead of the composition", async () => {
    const proxy = proxyFor();
    await chat(
      proxy,
      {
        model: "m",
        messages: [
          { role: "system", content: "You are helpful." },
          { role: "user", content: "What time is lunch with Priya Raman?" },
        ],
      },
      { "x-eden-user-id": "u-noise", "x-eden-session": "s-noise-1" },
    );
    const got = seen.at(-1);
    const sys = (got?.messages ?? [])
      .filter((m: any) => m.role === "system")
      .map((m: any) => String(m.content))
      .join("\n");
    const blocks = sys.split('<context src="the user').length - 1;
    // Before the drop: two blocks — the instant lexical one (the newsletter noise ahead) then the candidates.
    expect(blocks).toBeLessThanOrEqual(1);
  });

  test("a grounded lane's packet drops as instant noise beside the same cue's composition", async () => {
    const inj = (id: string, reason: string, text: string) => ({
      id,
      tenantId: "acme",
      userId: "u-grounded-noise",
      sessionId: "s-grounded-noise",
      mode: "proactive",
      text,
      reason,
      score: 1,
      createdAt: Date.now(),
      citations: [],
    });
    const fakeEden = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/v1/events") {
          return Response.json({
            injection: inj("instant", "grounded-subject:cue:same", "instant noise"),
            pending: true,
          });
        }
        if (path === "/v1/pending") {
          return Response.json({ injections: [inj("composed", "candidates:cue:same", "composed evidence")] });
        }
        return Response.json({});
      },
    });
    try {
      const proxy = proxyFor({
        edenUrl: fakeEden.url.href,
        waitMs: 10,
        speculate: false,
      });
      await chat(
        proxy,
        {
          model: "m",
          messages: [
            { role: "system", content: "You are helpful." },
            { role: "user", content: "What is the plan?" },
          ],
        },
        { "x-eden-user-id": "u-grounded-noise", "x-eden-session": "s-grounded-noise" },
      );
      const sys = (seen.at(-1)?.messages ?? [])
        .filter((m: any) => m.role === "system")
        .map((m: any) => String(m.content))
        .join("\n");
      expect(sys).toContain("composed evidence");
      expect(sys).not.toContain("instant noise");
    } finally {
      fakeEden.stop(true);
    }
  });
});
