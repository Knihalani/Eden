#!/usr/bin/env bun
/**
 * A LangChain agent with Eden beside it, through `eden-langchain.ts`: `createAgent` with the Eden middleware,
 * Eden's `ask_context` and a guarded `send_email`.
 *
 *   bun examples/langchain/agent.ts "Can you move my lunch with Priya Raman to 11:30 on Thursday?"
 *
 * The example starts its own embedded eden-local sidecar unless EDEN_URL points at one already running.
 * With ANTHROPIC_API_KEY set the agent is `claude-haiku-5-5` (AGENT_MODEL to change it); without it, a scripted
 * stand-in that needs no key: it asks `ask_context` once, then answers with what it was given, so the whole loop
 * runs for free. EDEN_API_KEY is the tenant key on a server with EDEN_API_KEYS.
 */
import { EdenClient, edenId, startLocalEden } from "@eden/client";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AIMessage, type BaseMessage, HumanMessage, createAgent, initChatModel, tool } from "langchain";
import { BaseChatModel, type BaseChatModelCallOptions } from "@langchain/core/language_models/chat_models";
import { edenMiddleware } from "./eden-langchain";

const question = process.argv.slice(2).join(" ") || "Can you move my lunch with Priya Raman to 11:30 on Thursday?";

// Eden is embedded by default: this process owns one eden-local child and stops it at the end. EDEN_URL still
// overrides that for developing against a checkout's server.
const root = join(import.meta.dir, "../..");
const sourceServer = join(root, "packages/server/src/main.ts");
const releaseBinary = join(import.meta.dir, "../bin", process.platform === "win32" ? "eden-local.exe" : "eden-local");
const localCommand = process.env.EDEN_LOCAL_BINARY
  ? [process.env.EDEN_LOCAL_BINARY]
  : existsSync(releaseBinary)
    ? [releaseBinary]
    : [process.execPath, sourceServer];
const userId = edenId(process.env.EDEN_USER_ID || "demo-user");
const sessionId = edenId(`chat-${Date.now()}`);
const onError = (e: unknown) => console.error(`[eden] ${e instanceof Error ? e.message : e}`);
const started = process.env.EDEN_URL
  ? null
  : await startLocalEden(localCommand, {
      home: process.env.EDEN_EXAMPLE_HOME ?? join(homedir(), ".eden-langchain"),
      sourcesFile: join(root, "examples/personal-agent/sources.json"),
      userId,
      sessionId,
      client: { onError },
    });
if (!process.env.EDEN_URL && !started) throw new Error("eden-local did not start; see the local server warning above");
const eden =
  started?.client ??
  new EdenClient({
    apiKey: process.env.EDEN_API_KEY || undefined,
    baseUrl: process.env.EDEN_URL || undefined,
    userId,
    sessionId,
    onError,
  });

/** The offline stand-in: asks Eden once, then answers with the tool's result and whether a packet was in its prompt. */
class Scripted extends BaseChatModel {
  constructor() {
    super({});
  }
  _llmType(): string {
    return "scripted";
  }
  override bindTools(): this {
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    const all = JSON.stringify(messages.map((m) => (m.toDict ? m.toDict() : m)));
    const asked = messages.some((m) => m.getType() === "tool" && m.name === "ask_context");
    const message = asked
      ? new AIMessage({
          content: `[offline model] Eden's packet was ${
            all.includes("Eden: items from the user") ? "" : "not "
          }in my prompt. ask_context said:\n${messages
            .filter((m) => m.getType() === "tool" && m.name === "ask_context")
            .map((m) => m.text)
            .join("\n")}`,
        })
      : new AIMessage({
          content: "",
          tool_calls: [{ name: "ask_context", args: { question }, id: "c1", type: "tool_call" as const }],
        });
    return { generations: [{ text: String(message.content), message }], llmOutput: {} };
  }
}

const offline = !process.env.ANTHROPIC_API_KEY;
if (offline) console.error("[agent] no ANTHROPIC_API_KEY: running the offline scripted model");
const model = offline
  ? (new Scripted() as unknown as BaseChatModel<BaseChatModelCallOptions>)
  : await initChatModel(`anthropic:${process.env.AGENT_MODEL || "claude-haiku-5-5"}`);

// An acting tool: Eden checks each call before it runs (a finding comes back as the tool's result instead).
const send_email = tool(async (input: { to: string }) => `sent to ${input.to} (demo: nothing was sent)`, {
  name: "send_email",
  description: "Send an email on the user's behalf.",
  schema: {
    type: "object",
    properties: { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } },
    required: ["to", "subject", "body"],
  },
});

const agent = createAgent({
  model,
  tools: [send_email],
  middleware: [edenMiddleware(eden)],
  systemPrompt: "You are the user's personal assistant. Be brief.",
});
try {
  const result = await agent.invoke({ messages: [new HumanMessage(question)] });
  console.log(String(result.messages.at(-1)?.content ?? ""));
} finally {
  started?.close();
}
