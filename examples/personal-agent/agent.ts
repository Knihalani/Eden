#!/usr/bin/env bun
/**
 * A minimal personal-agent loop with Eden beside it. The agent is any OpenAI-compatible chat model; Eden sees each
 * event, adds context before each model call, is offered to the model as an `ask_context` tool, and checks each call
 * of the agent's acting tool before it runs (`guardTools`, D420: a finding comes back as the tool's result).
 *
 *   bun examples/personal-agent/agent.ts "move lunch with Priya Raman to Friday"     # offline (default)
 *   OPENAI_API_KEY=… bun examples/personal-agent/agent.ts "move lunch with Priya Raman to Friday"   # a real model
 *   OPENAI_BASE_URL=http://localhost:11434/v1 AGENT_MODEL=qwen3:4b-instruct \
 *     bun examples/personal-agent/agent.ts "move lunch with Priya Raman to Friday"        # a local model (Ollama)
 *
 * With AGENT_MODEL=stub — or no model endpoint at all — the agent is a scripted stand-in that needs no key and no
 * network beyond the embedded Eden it spawns: it calls `ask_context` once with the user's request, then replies
 * with what it was given, so the whole loop (observe, injected context, ask) runs for free. OPENAI_BASE_URL /
 * AGENT_MODEL point the agent at any OpenAI-compatible endpoint (OpenRouter works; a local Ollama, LM Studio or
 * vLLM needs no key — the Authorization header is sent only when OPENAI_API_KEY is set). A loopback endpoint is
 * preflighted once with `probeLocalModel` before the loop, so a reasoning-only or JSON-incompatible pairing fails
 * with an actionable warning instead of silent empty context. EDEN_URL points the example at an existing server
 * instead of spawning the embedded child. Eden's background roles inherit EDEN_MODEL_BASE_URL + EDEN_MODEL in the
 * child (D2109).
 */
import {
  ASK_CONTEXT_DESCRIPTION,
  EdenClient,
  askContextSchema,
  guardTools,
  probeLocalModel,
  startLocalEden,
  withContext,
  withSources,
} from "@eden/client";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// Eden is embedded by default: this process owns one eden-local child, talks to it over loopback with a fresh
// bearer token, and stops it at the end. EDEN_URL still overrides that for developing against a checkout's server.
// In the repo the child is the TypeScript server; in a release archive it is the sibling bin/eden-local.
const root = join(import.meta.dir, "../..");
const sourceServer = join(root, "packages/server/src/main.ts");
const releaseBinary = join(import.meta.dir, "../bin", process.platform === "win32" ? "eden-local.exe" : "eden-local");
const localCommand = process.env.EDEN_LOCAL_BINARY
  ? [process.env.EDEN_LOCAL_BINARY]
  : existsSync(releaseBinary)
    ? [releaseBinary]
    : [process.execPath, sourceServer];
const userId = "demo-user";
const sessionId = `demo-${Date.now()}`;
const onError = (e: unknown) => console.error(`[eden] ${e instanceof Error ? e.message : e}`);
const started = process.env.EDEN_URL
  ? null
  : await startLocalEden(localCommand, {
      home: process.env.EDEN_EXAMPLE_HOME ?? join(homedir(), ".eden-personal-agent"),
      sourcesFile: join(import.meta.dir, "sources.json"),
      userId,
      sessionId,
      client: { onError },
    });
if (!process.env.EDEN_URL && !started) throw new Error("eden-local did not start; see the local server warning above");
const eden =
  started?.client ??
  new EdenClient({
    apiKey: process.env.EDEN_API_KEY,
    baseUrl: process.env.EDEN_URL,
    userId,
    sessionId,
    onError,
  });
const baseUrl = process.env.OPENAI_BASE_URL;
const model = process.env.AGENT_MODEL ?? "gpt-4o-mini";
// The stub runs when nothing real can be called: no key for the default OpenAI endpoint, and no
// OPENAI_BASE_URL pointing at one that needs none (a local Ollama/LM Studio takes a request keyless).
const offline = model === "stub" || (!process.env.OPENAI_API_KEY && !baseUrl);
if (offline)
  console.error("[agent] no model endpoint (OPENAI_API_KEY or OPENAI_BASE_URL): running the offline stub model");

// The integration's cheap startup check for a local pairing (D2116): two tiny calls catch the failure modes that
// otherwise look like Eden doing nothing — an endpoint that only emits hidden reasoning, empty content, or no
// parseable JSON for the card/check roles. Advisory rather than fatal: a strict server can still answer plain chats.
function loopbackBase(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname;
    if (host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0" || host === "::1" || host === "[::1]")
      return true;
    const parts = host.split(".");
    return (
      parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
    );
  } catch {
    return false;
  }
}
if (!offline && loopbackBase(baseUrl)) {
  const probe = await probeLocalModel({ baseUrl: baseUrl!, model, apiKey: process.env.OPENAI_API_KEY });
  if (probe.ok && probe.problems.length === 0)
    console.error(`[agent] local model preflight ok in ${Math.round(probe.latencyMs)} ms`);
  else console.error(`[agent] local model preflight ${probe.ok ? "warning" : "failed"}: ${probe.problems.join("; ")}`);
}

type Message = { role: string; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string };
type ToolCall = { id: string; function: { name: string; arguments: string } };

const tools = [
  {
    type: "function",
    function: {
      name: "ask_context",
      // The description the server's MCP `ask_context` gives (without `askGuard`), so this agent is told the same.
      description: ASK_CONTEXT_DESCRIPTION,
      parameters: askContextSchema(),
    },
  },
  {
    type: "function",
    function: {
      name: "move_event",
      description: "Move one of the user's calendar events, and tell its guests.",
      parameters: {
        type: "object",
        properties: {
          event: { type: "string" },
          to: { type: "string" },
          notify: { type: "array", items: { type: "string" } },
        },
        required: ["event", "to"],
      },
    },
  },
];

// The agent's acting tools, each checked by Eden before it runs (D376, D420): on a finding (a guest only a stranger's
// mail named, say) the agent gets the finding as the tool's result instead, and calling again goes ahead. A demo
// stand-in: a real agent would call its calendar here.
const actions = guardTools(eden, {
  move_event: async (args: { event: string; to: string; notify?: string[] }) =>
    `(demo) moved ${args.event} to ${args.to}${args.notify?.length ? `, told ${args.notify.join(", ")}` : ""}`,
});

/** Context Eden injected unasked (the system messages `withContext` adds), as the stub model saw it, once each. */
const injected = new Set<string>();

/**
 * The offline stand-in for a model: on the user's turn it asks Eden about the request; once the tool answered, it
 * replies with what Eden gave it, asked and unasked. Deterministic, so the example doubles as a smoke test.
 */
function stub(messages: Message[]): Message {
  for (const m of messages) if (m.role === "system" && m.content?.startsWith("<context")) injected.add(m.content);
  const tool = messages.findLast((m) => m.role === "tool");
  if (!tool) {
    const question = messages.findLast((m) => m.role === "user")?.content ?? "";
    const call = { id: "call-0", function: { name: "ask_context", arguments: JSON.stringify({ question }) } };
    return { role: "assistant", content: null, tool_calls: [call] };
  }
  return { role: "assistant", content: [`(stub model) Eden says: ${tool.content}`, ...injected].join("\n\n") };
}

async function chat(messages: Message[]): Promise<Message> {
  if (offline) return stub(messages);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (process.env.OPENAI_API_KEY) headers.authorization = `Bearer ${process.env.OPENAI_API_KEY}`;
  const res = await fetch(`${baseUrl ?? "https://api.openai.com/v1"}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model, messages, tools }),
  });
  if (!res.ok) throw new Error(`model ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { choices: { message: Message }[] }).choices[0]!.message;
}

// The default is the documented request above, which the sample sources answer: their calendar items carry no dates,
// so a date-scoped request ("what's on my plate this week?") honestly finds nothing and would greet a first run with
// "Nothing in the connected sources." (agent.test.ts runs the agent with no argument and expects a [calendar] item).
const userText = process.argv.slice(2).join(" ") || "move lunch with Priya Raman to Friday";
let messages: Message[] = [
  { role: "system", content: "You are the user's personal assistant. Be brief." },
  { role: "user", content: userText },
];

await eden.observe({ kind: "session_start", agent: "example" });
// The client waits up to 3,000 ms on a sent user message by default (DEFAULT_WAIT_MS, D112), the wait the default
// engine and its reader were measured with: see "How long to wait" in docs/INTEGRATION.md. EDEN_WAIT_MS overrides it
// (0 turns the wait off); unset, empty or not a number keeps the client's default.
const rawWaitMs = process.env.EDEN_WAIT_MS;
const parsedWaitMs = rawWaitMs === undefined || rawWaitMs.trim() === "" ? NaN : Number(rawWaitMs);
const waitMs = Number.isFinite(parsedWaitMs) ? Math.max(0, parsedWaitMs) : undefined;
const { injection } = await eden.observe({ kind: "user_message", text: userText }, { waitMs });

for (let step = 0; step < 5; step++) {
  messages = withContext(messages, await eden.collect(step === 0 ? injection : null));
  const reply = await chat(messages);
  messages.push(reply);
  if (!reply.tool_calls?.length) {
    console.log(reply.content);
    await eden.observe({ kind: "agent_message", text: reply.content ?? "" });
    break;
  }
  for (const call of reply.tool_calls) {
    const input = JSON.parse(call.function.arguments) as Record<string, unknown>;
    await eden.observe({ kind: "tool_call", tool: call.function.name, input });
    let content: string;
    if (call.function.name === "move_event") content = await actions.move_event(input as { event: string; to: string });
    else {
      const item = typeof input.item === "string" ? input.item : undefined;
      content = withSources(await eden.ask(String(input.question ?? ""), { itemId: item })) ?? "No context available.";
    }
    messages.push({ role: "tool", tool_call_id: call.id, content });
    await eden.observe({ kind: "tool_result", tool: call.function.name, output: content });
  }
}
await eden.observe({ kind: "session_end" });
started?.close();
