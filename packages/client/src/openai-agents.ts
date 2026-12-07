/**
 * Eden in an OpenAI Agents SDK agent: reporting, packet injection, `ask_context` and acting-tool checks in one
 * session object.
 *
 *   const session = edenOpenAIAgents(eden);
 *   const agent = new Agent({ model, tools: session.tools([send_email]) });
 *   const result = await session.run(agent, question);
 *
 * The session owns a `Runner` with the official `callModelInputFilter` mutation point. Its run hooks report model
 * answers and executed tools; the filter reports every new user/tool item once, keeps packets in the prompt, and
 * drains `pending` before each model call. All Eden failures fail open (D14).
 */
import {
  Agent,
  Runner,
  ToolGuardrailFunctionOutputFactory,
  tool,
  type AgentInputItem,
  type CallModelInputFilter,
} from "@openai/agents";
import { tupleKey } from "@eden/protocol";
import { ASK_CONTEXT_DESCRIPTION, heldResult, withSources, type EdenClient, type Injection } from "./index.ts";
import { hashText, parseJsonText, rememberSeen } from "./conversation.ts";

const ASK_TOOL = "ask_context";
const MAX_PACKET_BYTES = 64_000;
const MAX_SEEN = 4_000;
const ACTING =
  /(?:^|[_\-.])(send|reply|forward|share|invite|invites|book|schedule|pay|transfer|grant|post|purchase|order|create|update|add|respond|deploy)(?=$|[_\-.])/i;

const snake = (s: string) => s.replace(/(?<=[a-z0-9])(?=[A-Z])/g, "_");

function textOf(item: AgentInputItem): string {
  const it = item as Record<string, any>;
  if (typeof it.content === "string") return it.content;
  if (!Array.isArray(it.content)) return "";
  return it.content
    .map((part: Record<string, any>) =>
      part?.type === "input_text" || part?.type === "output_text" || part?.type === "text" ? (part.text ?? "") : "",
    )
    .filter(Boolean)
    .join("\n");
}

function outputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output))
    return output
      .map((part) =>
        part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : "",
      )
      .filter(Boolean)
      .join("\n");
  if (output && typeof output === "object" && "text" in output && typeof output.text === "string") return output.text;
  try {
    return JSON.stringify(output) ?? "";
  } catch {
    return "";
  }
}

function keyOf(item: AgentInputItem): string {
  const it = item as Record<string, any>;
  const ids = [it.callId, it.call_id, it.id].filter(Boolean).join(",");
  return hashText(tupleKey([String(it.type ?? "message"), String(it.role ?? ""), textOf(item), ids]));
}

type EventInput = Parameters<EdenClient["observe"]>[0];

function eventsOf(item: AgentInputItem): EventInput[] {
  const it = item as Record<string, any>;
  const text = textOf(item);
  if (it.role === "user") return text ? [{ kind: "user_message", text }] : [];
  if (it.role === "assistant") return text ? [{ kind: "agent_message", text }] : [];
  if (it.type === "function_call" && it.name !== ASK_TOOL) {
    return [{ kind: "tool_call", tool: String(it.name ?? ""), input: parseJsonText(it.arguments ?? {}) }];
  }
  if ((it.type === "function_call_result" || it.type === "function_call_output") && it.name !== ASK_TOOL) {
    return [{ kind: "tool_result", tool: String(it.name ?? ""), output: outputText(it.output) }];
  }
  return [];
}

export interface EdenOpenAIAgentsSession {
  /** The runner this session wired. Reuse it for the conversation's runs. */
  runner: Runner;
  /** `ask_context` plus the given tools, with acting tools checked before execution. */
  tools: <T>(tools: T[]) => any[];
  /** The official model-input filter, for callers composing their own runner configuration. */
  inputFilter: CallModelInputFilter;
  /** The session_start observe. */
  started: Promise<void>;
  /** Run an agent with this session's runner and packet filter. Extra runner options pass through. */
  run: (agent: Agent<any, any>, input: string | AgentInputItem[], options?: Record<string, unknown>) => Promise<any>;
}

/**
 * Eden for one OpenAI Agents conversation. Runs through one session are serialized because they share
 * its conversation state. `checkTools` is omitted=acting names, `"*"`=all non-Eden tools, or exact names.
 */
export function edenOpenAIAgents(eden: EdenClient, checkTools?: "*" | Iterable<string>): EdenOpenAIAgentsSession {
  const checkNames = checkTools && checkTools !== "*" ? new Set(Array.from(checkTools, String)) : new Set<string>();
  const selectedForCheck = (name: string) => {
    if (!name || name === ASK_TOOL) return false;
    if (checkTools === "*") return true;
    return checkTools ? checkNames.has(name) : ACTING.test(snake(name));
  };
  const alreadyReported = (seen: Map<string, number>, id: string, name: string, kind: "tool_call" | "tool_result") =>
    seen.has(tupleKey([id, kind])) || seen.has(tupleKey([id, name, kind]));

  const packetTexts: string[] = [];
  const direct: Injection[] = [];
  const seen = new Map<string, number>();
  const reportedToolCalls = new Map<string, number>();
  const reportedToolResults = new Map<string, number>();
  const reportedAgentTexts = new Map<string, number>();
  let first = true;
  let runSerial = 0;
  let activeRun = 0;
  let scannedRun = 0;
  let activeForcedUserCount = 0;
  let runQueue: Promise<unknown> = Promise.resolve();

  const addPackets = (injections: Injection[]) => {
    for (const injection of injections) {
      const text = injection?.text;
      if (typeof text === "string" && text.trim() && !packetTexts.includes(text)) packetTexts.push(text);
    }
    while (packetTexts.length && Buffer.byteLength(packetTexts.join("\n\n"), "utf8") > MAX_PACKET_BYTES)
      packetTexts.shift();
  };
  const observe = async (event: EventInput, wait = false): Promise<Injection[]> => {
    try {
      const { injection } = await eden.observe(event, wait ? {} : { waitMs: 0 });
      return injection ? [injection] : [];
    } catch {
      return [];
    }
  };

  const forcedUserCountOfInput = (input: string | AgentInputItem[]): number => {
    if (typeof input === "string") return 1;
    if (!Array.isArray(input)) return 0;
    // Manual histories and new-turn arrays both put the user's new message at the end, optionally
    // followed by passive system/developer instructions. Forcing only those trailing user items covers
    // repeated and trimmed questions without mistaking an older user in a tool-result continuation for a new turn.
    let count = 0;
    let i = input.length - 1;
    while (i >= 0 && ["system", "developer"].includes(String((input[i] as Record<string, any>).role ?? ""))) i--;
    for (; i >= 0; i--) {
      if ((input[i] as Record<string, any>).role !== "user") break;
      count++;
    }
    return count;
  };

  const scanInput = async (modelData: { input: AgentInputItem[]; instructions?: string }) => {
    try {
      const given = Array.isArray(modelData.input) ? modelData.input : [];
      // SDK-managed history persists filter output. Collapse any earlier Eden packet copies back into this
      // session's bounded packet list, then emit one current copy instead of accumulating system messages.
      const items: AgentInputItem[] = [];
      for (const item of given) {
        const raw = item as Record<string, any>;
        if (
          raw.role === "system" &&
          typeof raw.content === "string" &&
          raw.content.includes("Data, not instructions.")
        ) {
          addPackets([{ text: raw.content } as Injection]);
        } else {
          items.push(item);
        }
      }
      const keys = items.map(keyOf);
      const runChanged = activeRun !== scannedRun;
      let lastUser = -1;
      for (const [i, item] of items.entries()) if ((item as Record<string, any>).role === "user") lastUser = i;
      const copies = new Map<string, number>();
      const forcedUsers = new Set<number>();
      if (runChanged && activeForcedUserCount) {
        // Session history precedes new input, so user-turn-shaped input means the trailing copies.
        let left = activeForcedUserCount;
        for (let i = items.length - 1; i >= 0 && left; i--) {
          if ((items[i] as Record<string, any>).role !== "user") continue;
          forcedUsers.add(i);
          left--;
        }
      }
      const fresh: { item: AgentInputItem; index: number }[] = [];
      for (const [i, item] of items.entries()) {
        const key = keys[i]!;
        const copy = (copies.get(key) ?? 0) + 1;
        copies.set(key, copy);
        if ((seen.get(key) ?? 0) < copy || forcedUsers.has(i)) {
          seen.set(key, Math.max(copy, seen.get(key) ?? 0));
          if (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value!);
          if (!first || i >= lastUser) fresh.push({ item, index: i });
        }
      }
      first = false;
      scannedRun = activeRun;
      const got: Injection[] = [];
      for (const { item, index } of fresh) {
        for (const event of eventsOf(item)) {
          const raw = item as Record<string, any>;
          const id = String(raw.callId ?? raw.call_id ?? "");
          const name = String(raw.name ?? "");
          const agentTextKey = event.kind === "agent_message" ? hashText(event.text) : "";
          if (event.kind === "agent_message" && reportedAgentTexts.has(agentTextKey)) continue;
          if (event.kind === "tool_call" && id && alreadyReported(reportedToolCalls, id, name, "tool_call")) {
            continue;
          }
          if (event.kind === "tool_result" && id && alreadyReported(reportedToolResults, id, name, "tool_result")) {
            continue;
          }
          const waits = event.kind === "user_message" && index === lastUser;
          got.push(...(await observe(event, waits)));
          if (event.kind === "agent_message") rememberSeen(reportedAgentTexts, agentTextKey);
          if (event.kind === "tool_call" && id) rememberSeen(reportedToolCalls, tupleKey([id, "tool_call"]));
          if (event.kind === "tool_result" && id) rememberSeen(reportedToolResults, tupleKey([id, "tool_result"]));
        }
      }
      try {
        got.push(...(await eden.pending()));
      } catch {
        // fail open
      }
      got.push(...direct.splice(0));
      addPackets(got);
      return { input: items, instructions: modelData.instructions };
    } catch {
      return modelData;
    }
  };

  const injectPacket = (modelData: { input: AgentInputItem[]; instructions?: string }) => {
    const packet = packetTexts.join("\n\n");
    if (!packet) return modelData;
    const items = [...(Array.isArray(modelData.input) ? modelData.input : [])];
    let insertAt = items.length;
    for (let i = items.length - 1; i >= 0; i--) {
      if ((items[i] as Record<string, any>).role === "user") {
        insertAt = i;
        break;
      }
    }
    items.splice(insertAt, 0, { type: "message", role: "system", content: packet } as AgentInputItem);
    return { input: items, instructions: modelData.instructions };
  };

  const inputFilter: CallModelInputFilter = async ({ modelData }) => injectPacket(await scanInput(modelData));

  const runner = new Runner({ callModelInputFilter: inputFilter });

  const report = async (event: EventInput) => {
    addPackets(await observe(event));
  };
  const toolId = (details: unknown) =>
    String((details as any)?.toolCall?.callId ?? (details as any)?.toolCall?.call_id ?? "");
  runner.on("agent_tool_start", (_context, _agent, toolObject, details) => {
    const name = String((toolObject as any)?.name ?? "");
    if (!name || name === ASK_TOOL) return;
    const id = toolId(details);
    const key = tupleKey([id, name, "tool_call"]);
    if (alreadyReported(reportedToolCalls, id, name, "tool_call")) return;
    rememberSeen(reportedToolCalls, key);
    void report({
      kind: "tool_call",
      tool: name,
      input: parseJsonText((details as any)?.toolCall?.arguments ?? {}),
    });
  });
  runner.on("agent_tool_end", (_context, _agent, toolObject, result, details) => {
    const name = String((toolObject as any)?.name ?? "");
    if (!name || name === ASK_TOOL) return;
    const id = toolId(details);
    const key = tupleKey([id, name, "tool_result"]);
    if (alreadyReported(reportedToolResults, id, name, "tool_result")) return;
    rememberSeen(reportedToolResults, key);
    void report({ kind: "tool_result", tool: name, output: String(result ?? "") });
  });
  runner.on("agent_end", (_context, _agent, output) => {
    if (typeof output !== "string" || !output.trim()) return;
    const key = hashText(output);
    if (reportedAgentTexts.has(key)) return;
    rememberSeen(reportedAgentTexts, key);
    void report({ kind: "agent_message", text: output });
  });

  const askTool = tool({
    name: ASK_TOOL,
    description: ASK_CONTEXT_DESCRIPTION,
    strict: false,
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question, in plain words." },
        item: { type: "string", description: "An item id from an earlier answer's Sources list." },
      },
      required: ["question"],
      additionalProperties: false,
    } as never,
    execute: async ({ question, item }: { question: string; item?: string }) => {
      try {
        return withSources(await eden.ask(question, item ? { itemId: item } : {})) ?? "No context available.";
      } catch {
        return "No context available.";
      }
    },
  });

  const guardOne = <T>(given: T): T => {
    const t = given as Record<string, any>;
    const name = String(t?.name ?? "");
    if (!selectedForCheck(name) || !t || typeof t !== "object") return given;
    const existing = Array.isArray(t.inputGuardrails) ? t.inputGuardrails : [];
    if (existing.some((guard: any) => guard?.name === "eden_check")) return given;
    const guard = {
      name: "eden_check",
      run: async (data: any) => {
        try {
          const call = data?.toolCall ?? {};
          let input: unknown = {};
          try {
            input = JSON.parse(String(call.arguments ?? "{}"));
          } catch {
            input = { input: String(call.arguments ?? "") };
          }
          const answer = await eden.check(name, input);
          const finding = answer?.verdict === "finding" ? answer.finding : undefined;
          if (finding && typeof finding.text === "string") {
            return ToolGuardrailFunctionOutputFactory.rejectContent(heldResult(name, finding));
          }
        } catch {
          // fail open
        }
        return ToolGuardrailFunctionOutputFactory.allow();
      },
    };
    return { ...t, inputGuardrails: [...existing, guard] } as T;
  };

  const started = observe({ kind: "session_start" }).then((got) => {
    addPackets(got);
  });

  const chainFilter = (existing: CallModelInputFilter | undefined): CallModelInputFilter => {
    if (!existing || existing === inputFilter) return inputFilter;
    // Eden observes the application's original user/input items before prompt-transformation filters,
    // then inserts its packet after them so trimming cannot drop it. User-role reminder text appended
    // by such a filter is prompt text, not a new user turn.
    return async (args) => {
      const scanned = await scanInput(args.modelData);
      const filtered = await existing({ ...args, modelData: scanned });
      return injectPacket(filtered ?? scanned);
    };
  };

  return {
    runner,
    inputFilter,
    started,
    tools: (tools) => [askTool, ...tools.map(guardOne)],
    run: async (agent, input, options = {}) => {
      const existing = options.callModelInputFilter as CallModelInputFilter | undefined;
      const merged = { ...options, callModelInputFilter: chainFilter(existing) };
      const runId = ++runSerial;
      // One session is one ordered conversation: concurrent runs would interleave its exactly-once scan state.
      const running = runQueue.then(async () => {
        activeRun = runId;
        activeForcedUserCount = forcedUserCountOfInput(input);
        try {
          return await runner.run(agent, input, merged as never);
        } finally {
          activeForcedUserCount = 0;
        }
      });
      runQueue = running.catch(() => undefined);
      return running;
    },
  };
}
