/**
 * Eden in a Pi session — `~/.pi/agent/extensions/eden/index.ts` (or `pi -e eden.ts`).
 *
 * The extension does all of docs/INTEGRATION.md's obligations from Pi's extension API:
 *  - `session_start` when a session opens (D755);
 *  - each new message reported as `user_message` / `agent_message` / `tool_call` / `tool_result` from the `context`
 *    hook (the latest user message waits for its lookup; everything else waits 0);
 *  - packets placed as a leading text block on the user message they answer — mid-turn packets as a trailing
 *    message — and kept in place on later calls (D336, capped, keyed by content hash + copy number);
 *  - `ask_context` registered so the agent can pull context; never reported, never checked;
 *  - acting tool calls checked before they run (`tool_call`), a `finding` blocking the call with the held finding
 *    as its reason (the held result is reported like a tool_result the agent saw);
 *  - held or blocked results reported via `tool_execution_end` too, since a blocked call never reaches
 *    `tool_result`;
 *  - fails open always (D14): Eden down or erroring never stops Pi.
 *
 * Where Eden lives (D856-style): `EDEN_URL` (with `EDEN_API_KEY`/`EDEN_TENANT_ID`, `EDEN_USER_ID`) picks a hosted
 * Eden; otherwise the bundled `eden-local` binary is spawned — found at `EDEN_LOCAL_BINARY`, this extension's own
 * `bin/eden-local`, or `<pi-home>/plugins/eden/bin/eden-local` — with `EDEN_SOURCES_FILE` /
 * `EDEN_USER_SOURCES_FILE` for sources (a `~/.pi/eden/sources.json` is picked up automatically).
 */

import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import {
  ASK_CONTEXT_DESCRIPTION,
  createLocalSurface,
  edenId,
  heldResult,
  rememberReported,
  textOf,
  withSources,
  type Injection,
  type SurfaceSession,
  type TextBlock,
} from "@eden/client";

type Block = TextBlock & { name?: string; id?: string; arguments?: unknown };
type PiMessage = {
  role?: string;
  content?: string | Block[];
  toolCallId?: string;
  toolName?: string;
  id?: string;
};

const ASK = "ask_context";

function keyOf(m: PiMessage): string {
  const calls = (Array.isArray(m.content) ? m.content : []).filter((b) => b?.type === "toolCall");
  const parts = [
    m.role ?? "?",
    textOf(m.content),
    m.toolCallId ?? "",
    ...(m.id ? [m.id] : []),
    ...calls.map((c) => `${c.name ?? ""}:${c.id ?? ""}`),
  ];
  return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
}

function eventsOf(m: PiMessage): {
  kind: string;
  text?: string;
  tool?: string;
  input?: unknown;
  output?: string;
  isError?: boolean;
  draft?: boolean;
}[] {
  const text = textOf(m.content);
  switch (m.role) {
    case "user":
      return text ? [{ kind: "user_message", text }] : [];
    case "assistant": {
      const out: ReturnType<typeof eventsOf> = [];
      if (text) out.push({ kind: "agent_message", text });
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type === "toolCall" && b.name && b.name !== ASK) {
          out.push({ kind: "tool_call", tool: b.name, input: b.arguments ?? {} });
        }
      }
      return out;
    }
    case "toolResult":
      return m.toolName === ASK ? [] : [{ kind: "tool_result", tool: m.toolName ?? "tool", output: text }];
    default:
      return [];
  }
}

interface Pi {
  on(event: string, handler: (event: never, ctx: never) => unknown): unknown;
  registerTool(tool: Record<string, unknown>): unknown;
}
interface PiCtx {
  sessionManager?: { getSessionId?(): string };
  signal?: AbortSignal;
  ui?: { notify?(msg: string, level: string): void };
}

type Session = SurfaceSession;

const surface = createLocalSurface({
  pluginDir: dirname(fileURLToPath(import.meta.url)),
  home: join(homedir(), ".pi"),
  fallbackDirs: [join(homedir(), ".pi", "agent", "extensions", "eden")],
});

/** Live sessions, exported for tests that seed a stub Eden client. */
export const sessions = surface.sessions;

const sessionFor = surface.sessionFor;
const liveClient = surface.liveClient;

function sessionKey(ctx: PiCtx): string {
  try {
    return ctx.sessionManager?.getSessionId?.() ?? "default";
  } catch {
    return "default";
  }
}

const report = surface.report;

export default function eden(pi: Pi): void {
  pi.registerTool({
    name: ASK,
    label: "Ask context",
    description: ASK_CONTEXT_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question, in plain words." },
        item: {
          type: "string",
          description:
            "An item id from an earlier answer's Sources list ([item: ...]): return that item's parts in full.",
        },
      },
      required: ["question"],
    },
    async execute(
      _id: string,
      params: { question?: string; item?: string },
      _signal: AbortSignal,
      _update: unknown,
      ctx: PiCtx,
    ) {
      const text = async () => {
        const s = await sessionFor(sessionKey(ctx));
        if (!s) return "No context available.";
        const client = await liveClient(s);
        const answer = client
          ? await client.ask(params.question ?? "", typeof params.item === "string" ? { itemId: params.item } : {})
          : null;
        return withSources(answer) ?? "No context available.";
      };
      try {
        return { content: [{ type: "text", text: await text() }], details: {} };
      } catch {
        return { content: [{ type: "text", text: "No context available." }], details: {} };
      }
    },
  });

  // Report each message and inject packets, before every model call.
  pi.on("context", async (event: { messages?: PiMessage[] }, ctx: PiCtx) => {
    const messages = event.messages ?? [];
    try {
      const s = await sessionFor(sessionKey(ctx));
      if (!s) return { messages };
      if (!(await liveClient(s))) return { messages };
      await s.reported.catch(() => undefined);
      const copies = new Map<string, number>();
      const keys = messages.map((m) => {
        const k = keyOf(m);
        const n = (copies.get(k) ?? 0) + 1;
        copies.set(k, n);
        return `${k}#${n}`;
      });
      const lastUser = messages.map((m) => m.role).lastIndexOf("user");
      let turnFresh = false;
      const got: Injection[] = [];
      for (const [i, m] of messages.entries()) {
        if (m.role === "system") continue;
        const k = keys[i]!;
        if (surface.dedupe(s, k)) continue;
        if (s.firstCall && i < lastUser) continue; // a restarted session reports only its latest user message
        const waits = m.role === "user" && i === lastUser;
        if (waits) turnFresh = true;
        for (const ev of eventsOf(m)) {
          const w = ev.kind === "user_message" && waits;
          const { injection } = await s.eden.observe(ev, w ? {} : { waitMs: 0 });
          if (injection) got.push(injection);
        }
        if (m.role === "toolResult" && m.toolCallId) rememberReported(s.reportedResults, m.toolCallId);
      }
      s.firstCall = false;
      got.push(...(await s.eden.pending()), ...s.queued.splice(0));
      if (got.length > 0 && lastUser >= 0) {
        const text = got.map((p) => p.text).join("\n\n");
        if (turnFresh) surface.keep(s.kept, keys[lastUser]!, text, new Set(keys));
        else surface.pushTrailing(s, text);
      }
      const out: PiMessage[] = [];
      for (const [i, m] of messages.entries()) {
        const lead = m.role === "user" ? s.kept.get(keys[i]!) : undefined;
        out.push(
          lead
            ? {
                ...m,
                content: [
                  { type: "text", text: lead },
                  ...(typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content ?? [])),
                ],
              }
            : m,
        );
      }
      for (const text of s.trailing) out.push({ role: "user", content: [{ type: "text", text }] });
      return { messages: out };
    } catch {
      return { messages }; // D14
    }
  });

  pi.on("tool_call", async (event: { toolName?: string; toolCallId?: string; input?: unknown }, ctx: PiCtx) => {
    try {
      if (event.toolName === ASK) return undefined;
      const s = await sessionFor(sessionKey(ctx));
      const client = s ? await liveClient(s) : null;
      if (!s || !client) return undefined;
      const check = await client.check(event.toolName ?? "tool", event.input ?? {});
      if (check.verdict !== "finding" || !check.finding) return undefined;
      const held = heldResult(event.toolName ?? "tool", check.finding);
      if (event.toolCallId) {
        rememberReported(s.reportedResults, event.toolCallId);
        s.reported = s.reported.then(async () => {
          const { injection } = await client.observe(
            { kind: "tool_result", tool: event.toolName ?? "tool", output: held },
            { waitMs: 0 },
          );
          if (injection) s.queued.push(injection);
        });
      }
      return { block: true, reason: held };
    } catch {
      return undefined; // D14: a check that fails runs the tool.
    }
  });

  const reportResult = async (
    event: {
      toolName?: string;
      toolCallId?: string;
      // tool_result carries `content` blocks; tool_execution_end carries the finished `result`.
      content?: unknown;
      result?: unknown;
      isError?: boolean;
    },
    ctx: PiCtx,
  ) => {
    try {
      if (event.toolName === ASK || !event.toolCallId) return;
      const s = await sessionFor(sessionKey(ctx));
      if (!s || s.reportedResults.has(event.toolCallId)) return;
      rememberReported(s.reportedResults, event.toolCallId);
      const client = await liveClient(s);
      if (!client) return;
      const payload = event.content ?? event.result;
      const text =
        typeof payload === "string"
          ? payload
          : Array.isArray(payload)
            ? textOf(payload as Block[])
            : textOf((payload as { content?: Block[] } | null | undefined)?.content);
      s.reported = s.reported.then(async () => {
        const { injection } = await client.observe(
          { kind: "tool_result", tool: event.toolName ?? "tool", output: text, isError: !!event.isError },
          { waitMs: 0 },
        );
        if (injection) s.queued.push(injection);
      });
    } catch {
      // D14
    }
  };
  pi.on("tool_result", reportResult);
  // A blocked or never-executed call reaches tool_execution_end only; report what the agent saw there.
  pi.on("tool_execution_end", reportResult);

  // The last assistant message of a one-shot agent must reach Eden even when no later call carries it.
  pi.on("turn_end", async (event: { message?: PiMessage }, ctx: PiCtx) => {
    try {
      const m = event.message;
      if (!m || m.role !== "assistant") return;
      const s = await sessionFor(sessionKey(ctx));
      if (!s) return;
      const k = `${keyOf(m)}#1`;
      if (surface.dedupe(s, k)) return;
      s.reported = report(s, eventsOf(m), false).then((inj) => {
        if (inj) s.queued.push(inj);
      });
    } catch {
      // D14
    }
  });

  // `session_compact` fires once the transcript is replaced: the packets and marks anchored to the old
  // messages are gone from the agent's context, so Eden's shown marks reset too (D2006) — a later delivery
  // of the same item is news again. `firstCall` re-arms so the post-compact replay reports only its
  // latest user message, not the whole compacted transcript.
  pi.on("session_compact", async (_event: unknown, ctx: PiCtx) => {
    try {
      const s = await sessionFor(sessionKey(ctx));
      if (!s) return;
      s.firstCall = true;
      s.kept.clear();
      s.trailing = [];
      s.reported = report(s, [{ kind: "context_reset" }], false).then(() => undefined);
    } catch {
      // D14
    }
  });

  pi.on("session_shutdown", async (_event: unknown, ctx: PiCtx) => {
    await surface.closeSession(edenId(sessionKey(ctx)));
  });
}
