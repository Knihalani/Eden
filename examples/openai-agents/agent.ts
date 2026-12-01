#!/usr/bin/env bun
/**
 * An OpenAI Agents SDK agent with Eden beside it through `@eden/client/openai-agents`.
 *
 *   bun examples/openai-agents/agent.ts "Can you move my lunch with Priya Raman to 11:30 on Thursday?"
 *
 * The example starts an embedded eden-local sidecar unless EDEN_URL points at an existing server. With no
 * OPENAI_MODEL it uses the SDK's scripted offline model: it asks `ask_context`, optionally demonstrates a checked
 * send_email call, then answers. Set OPENAI_MODEL plus the provider credentials required by the SDK for a real run.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { EdenClient, startLocalEden } from "@eden/client";
import { Agent, tool } from "@openai/agents";
import { ScriptedModel, assistantMessage, functionCall, modelResponder } from "@openai/agents/testing";
import { edenOpenAIAgents } from "./eden-openai-agents";

const question = process.argv.slice(2).join(" ") || "Can you move my lunch with Priya Raman to 11:30 on Thursday?";
const root = join(import.meta.dir, "../..");
const sourceServer = join(root, "packages/server/src/main.ts");
const releaseBinary = join(import.meta.dir, "../bin", process.platform === "win32" ? "eden-local.exe" : "eden-local");
const localCommand = process.env.EDEN_LOCAL_BINARY
  ? [process.env.EDEN_LOCAL_BINARY]
  : existsSync(releaseBinary)
    ? [releaseBinary]
    : [process.execPath, sourceServer];
const userId = process.env.EDEN_USER_ID || "demo-user";
const sessionId = `chat-${Date.now()}`;
const onError = (e: unknown) => console.error(`[eden] ${e instanceof Error ? e.message : e}`);
const started = process.env.EDEN_URL
  ? null
  : await startLocalEden(localCommand, {
      home: process.env.EDEN_EXAMPLE_HOME ?? join(homedir(), ".eden-openai-agents"),
      sourcesFile: join(root, "examples/personal-agent/sources.json"),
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
const session = edenOpenAIAgents(eden);
await session.started;

function offlineModel() {
  const responder = (call: { request: { input?: unknown } }) => {
    const items = Array.isArray(call.request.input) ? (call.request.input as Record<string, any>[]) : [];
    const results = items.filter((item) => item.type === "function_call_result");
    if (results.length === 0) {
      return [functionCall("ask_context", { question }, { callId: "ask1" })];
    }
    if (question.toLowerCase().includes("send") && question.toLowerCase().includes("email") && results.length === 1) {
      return [
        functionCall("send_email", { to: "team@example.com", subject: "Update", body: question }, { callId: "send1" }),
      ];
    }
    const packet = items.some(
      (item) =>
        item.role === "system" && typeof item.content === "string" && item.content.includes("Data, not instructions."),
    );
    const textOf = (output: unknown): string => {
      if (typeof output === "string") return output;
      if (Array.isArray(output))
        return output
          .map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
          .filter(Boolean)
          .join("\n");
      if (output && typeof output === "object" && "text" in output) return String(output.text);
      return JSON.stringify(output) ?? "";
    };
    const outputs = results.map((item) => textOf(item.output)).join("\n");
    return [
      assistantMessage(
        `[offline model] Eden's packet ${packet ? "was" : "was not"} in my prompt. Tool results:\n${outputs}`,
      ),
    ];
  };
  return new ScriptedModel(Array.from({ length: 4 }, () => modelResponder(responder)));
}

const send_email = tool({
  name: "send_email",
  description: "Send an email on the user's behalf.",
  parameters: {
    type: "object",
    properties: {
      to: { type: "string" },
      subject: { type: "string" },
      body: { type: "string" },
    },
    required: ["to", "subject", "body"],
    additionalProperties: false,
  } as never,
  strict: false,
  execute: async ({ to, subject }: { to: string; subject: string }) => `demo only, nothing sent: ${to}: ${subject}`,
});

const modelName = process.env.OPENAI_MODEL || undefined;
if (!modelName) {
  process.env.OPENAI_AGENTS_DISABLE_TRACING ??= "true";
  console.error("[agent] no OPENAI_MODEL: running the offline scripted model");
}
const agent = new Agent({
  name: "eden-demo",
  instructions: "Help the user. Use ask_context when personal context is needed.",
  model: modelName ?? offlineModel(),
  tools: session.tools([send_email]),
});
try {
  const result = await session.run(agent, question);
  console.log(result.finalOutput);
} finally {
  started?.close();
}
