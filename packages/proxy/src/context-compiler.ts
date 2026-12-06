import { sanitizeForStore } from "@eden/redact";

/**
 * The proxy's context compiler (D2194): bounded, deterministic bulk reduction for the conversation itself. Eden's
 * packets add what is missing; this rewrites only oversized tool and assistant text already in the prompt, so the
 * model is not made to pay for whole file reads, command logs and consumed reasoning after their useful head and
 * tail. User, system and developer messages are never rewritten: they carry instructions and the exact request.
 * Assistant messages compact only when their content is plain text — any thinking, reasoning or signature part
 * excludes the message entirely, since those blocks can be signed or provider-verified — and never while the
 * message is the conversation's active anchor. Rewrites are remembered by the caller per conversation
 * (`rewrites`), so once a message is compacted its replacement is stable on later turns.
 */

const COMPILED_INDEX = Symbol("eden-compiled-index");

/** The rewritten message's index in this request's uncompiled history. A symbol never reaches the provider's JSON;
 * storing the small position rather than the source object keeps the rewrite cache from retaining bulky originals. */
export function compiledIndexOf(message: unknown): number | undefined {
  return message && typeof message === "object"
    ? ((message as Record<symbol, unknown>)[COMPILED_INDEX] as number | undefined)
    : undefined;
}

function markCompiled(message: object, index: number): void {
  Object.defineProperty(message, COMPILED_INDEX, { value: index });
}

const COMPACTION_INELIGIBLE = Symbol("eden-compaction-ineligible");

/** Native adapters know what normalization loses: signed thinking, citations, cache controls, typed blocks and
 * block ordering. An assistant message whose original shape cannot be reconstructed after a text rewrite is marked
 * here at flattening time; the compiler never compacts it, whatever its normalized content looks like. Directly
 * chat-shaped traffic carries no marker and is judged on its content alone. */
export function markCompactionIneligible(message: object): void {
  Object.defineProperty(message, COMPACTION_INELIGIBLE, { value: true });
}

export function compactionIneligible(message: unknown): boolean {
  return (
    !!message && typeof message === "object" && (message as Record<symbol, unknown>)[COMPACTION_INELIGIBLE] === true
  );
}

export interface MessageLike {
  role?: unknown;
  content?: unknown;
  tool_calls?: unknown;
}

export interface ContextCompileOptions {
  /** Estimated total tokens past which compilation runs. Undefined or 0 leaves the request byte for byte as sent. */
  budgetTokens?: number;
  /** A tool/function message's text is compacted past this many characters (1,200 default). */
  toolChars?: number;
  /** An assistant message's text is compacted past this many characters (2,000 default); 0 disables assistant
   * compaction. Assistant reasoning is denser than tool noise, so the threshold sits higher. */
  assistantChars?: number;
  /** The newest messages never compacted, so the active turn's immediate tool output remains whole (8 default). */
  protectMessages?: number;
  /** Rewrite identities remembered per conversation (2,000 default); oldest forgotten. */
  maxRewrites?: number;
}

export interface CompiledMessages {
  messages: MessageLike[];
  changed: boolean;
  compacted: number;
  omittedChars: number;
  estimatedTokens: number;
}

/** The text of an OpenAI message's content (a string, or text parts); images and other parts are left out. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) =>
      p && typeof p === "object" && (p as { type?: unknown }).type === "text" ? (p as { text?: unknown }).text : "",
    )
    .filter((t): t is string => typeof t === "string" && t.length > 0)
    .join("\n");
}

/** About four characters a token: a trigger estimate only, never a billing number. */
export function estimateTokens(messages: readonly MessageLike[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += textOf(m.content).length;
    if (Array.isArray(m.tool_calls)) chars += JSON.stringify(m.tool_calls).length;
  }
  return Math.ceil(chars / 4);
}

/** Lines most likely to remain actionable after bulk compaction: failures, constraints, identifiers, times and
 * amounts. Scoring is content-only and deterministic; it never uses the current request, so a rewrite cannot churn
 * as the conversation's topic moves. */
function salientLines(text: string, budget: number): string[] {
  const lines = text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 12);
  const scored = lines.map((line, index) => {
    let score = 0;
    if (
      /\b(?:error|failed|failure|exception|warning|timeout|conflict|deadline|freeze|blocked|denied|cancelled)\b/i.test(
        line,
      )
    )
      score += 8;
    if (/\b(?:must|never|only|required|constraint|do not|cannot|at most|at least)\b/i.test(line)) score += 5;
    if (/\b\d{1,2}[:/-]\d{1,2}|\b20\d{2}-\d{2}-\d{2}|\b(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\b/i.test(line)) score += 4;
    if (/[$€£]\d|\b\d+(?:\.\d+)?\s?(?:%|ms|s|gb|mb|usd|eur|seats?|users?|days?|hours?)\b/i.test(line)) score += 3;
    if (/[/~][\w./-]{6,}|\b[A-Z][A-Za-z0-9]+(?:-[A-Z][A-Za-z0-9]+)+\b/.test(line)) score += 2;
    if (/\b(?:TODO|FIXME|NEXT|ACTION|DECISION|RESULT|PASS|FAIL)\b/.test(line)) score += 2;
    return { line, index, score, density: score / Math.sqrt(line.length) };
  });
  const chosen: typeof scored = [];
  let used = 0;
  for (const row of [...scored].sort((a, b) => b.density - a.density || b.score - a.score || a.index - b.index)) {
    if (row.score < 4 || used + row.line.length > budget) continue;
    chosen.push(row);
    used += row.line.length;
    if (chosen.length >= 12) break;
  }
  return chosen.sort((a, b) => a.index - b.index).map((row) => row.line);
}

function compactText(text: string, limit: number, role: string): string | null {
  const marker = "[Eden context compaction:";
  if (text.startsWith(marker) || text.length <= limit + 400) return null;
  // Never compact a toolfilter rewrite surface: a `[toolfilter-ref:` anchor is the target other compressed copies
  // point at, and compacting inside an untrusted envelope could sever the instruction/reference pair. Both are
  // small already, so the skip costs nothing; uncompressed bulk — the win compaction exists for — carries neither.
  if (text.includes("[toolfilter-ref:") || text.includes("<untrusted_tool_result")) return null;
  // Head and tail are the parts shell output, diffs and documents most often make actionable; the middle is the bulk.
  const overhead = 180;
  const budget = Math.max(240, limit - overhead);
  const head = Math.ceil(budget * 0.5);
  const tail = Math.floor(budget * 0.25);
  const omitted = text.length - head - tail;
  if (omitted < 300) return null;
  const middle = text.slice(head, -tail);
  const kept = salientLines(middle, Math.floor(budget * 0.2));
  const extraction = kept.length ? `\n[Salient lines from the omitted middle]\n${kept.join("\n")}\n` : "\n";
  return sanitizeForStore(
    `${marker} original ${role} text was ${text.length} characters; ${omitted} middle characters are omitted ` +
      "to keep the conversation within budget. Its beginning, salient lines and end follow.]\n" +
      `${text.slice(0, head)}\n[… ${omitted} characters omitted …]${extraction}${text.slice(-tail)}`,
  );
}

function compactContent(content: unknown, limit: number, role: string): { content: unknown; omitted: number } | null {
  if (typeof content === "string") {
    const out = compactText(content, limit, role);
    return out ? { content: out, omitted: content.length - out.length } : null;
  }
  if (!Array.isArray(content)) return null;
  let changed = false;
  let omitted = 0;
  const parts = content.map((part) => {
    if (!part || typeof part !== "object") return part;
    const p = part as Record<string, unknown>;
    if (p.type !== "text" || typeof p.text !== "string") return part;
    const out = compactText(p.text, limit, role);
    if (!out) return part;
    changed = true;
    omitted += p.text.length - out.length;
    return { ...p, text: out };
  });
  return changed ? { content: parts, omitted } : null;
}

/**
 * Compile one request's chat-shaped messages. The same input and state give the same bytes; a compaction once made
 * is reapplied even when the message would now be inside the protected tail, which keeps provider prompt-cache
 * prefixes stable after the one compaction turn.
 */
export function compileContextMessages<M extends MessageLike>(
  messages: readonly M[],
  options: ContextCompileOptions,
  state: { rewrites?: Map<string, M> } | undefined,
  keyOf: (message: M) => string,
): CompiledMessages {
  const estimatedTokens = estimateTokens(messages);
  const budget = options.budgetTokens ?? 0;
  if (!budget || estimatedTokens <= budget) {
    return { messages: [...messages], changed: false, compacted: 0, omittedChars: 0, estimatedTokens };
  }
  const toolChars = options.toolChars ?? 1_200;
  const assistantChars = options.assistantChars ?? 2_000;
  const protect = Math.max(0, options.protectMessages ?? 8);
  const maxRewrites = Math.max(1, options.maxRewrites ?? 2_000);
  const rewrites = state ? (state.rewrites ??= new Map()) : undefined;
  let changed = false;
  let compacted = 0;
  let omittedChars = 0;
  // The active-turn anchor is the last assistant message, not the last user one: agentic loops run many
  // assistant/tool rounds per user message. Results the model has not yet answered trail it and must arrive
  // whole; once an assistant message follows them they have been consumed and may age normally.
  let lastAssistantIndex = -1;
  for (const [i, m] of messages.entries()) if (m.role === "assistant") lastAssistantIndex = i;
  const out = messages.map((message, i) => {
    const role = typeof message.role === "string" ? message.role : "";
    if (!["tool", "function", "assistant"].includes(role)) return message;
    // Assistant content is only ever plain-text compactable: a thinking, reasoning, redacted or signature part
    // can be cryptographically verified by the provider, and rewriting around it voids the signature. String
    // content is definitionally clean; array content must be text parts end to end.
    if (compactionIneligible(message)) return message;
    if (role === "assistant") {
      const c = message.content;
      const clean =
        typeof c === "string" ||
        (Array.isArray(c) &&
          c.length > 0 &&
          c.every((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "text"));
      if (!clean) return message;
      // The active anchor is never rewritten — it is the turn the model is answering from.
      if (i === lastAssistantIndex) return message;
    }
    const key = keyOf(message);
    const remembered = rewrites?.get(key);
    if (remembered) {
      changed = true;
      compacted++;
      omittedChars += Math.max(0, textOf(message.content).length - textOf(remembered.content).length);
      const again = { ...remembered };
      markCompiled(again, i);
      return again;
    }
    if (i >= messages.length - protect) return message;
    // Turn-aware protection: a parallel batch can be longer than any fixed count, and its results must reach the
    // model whole before they can age. Nothing at or after the last assistant message has been consumed yet.
    if (lastAssistantIndex >= 0 && i >= lastAssistantIndex) return message;
    const limit = role === "assistant" ? assistantChars : toolChars;
    if (limit <= 0) return message;
    const compact = compactContent(message.content, limit, role);
    if (!compact) return message;
    const rewritten = { ...message, content: compact.content };
    markCompiled(rewritten, i);
    if (rewrites) {
      rewrites.set(key, rewritten);
      while (rewrites.size > maxRewrites) rewrites.delete(rewrites.keys().next().value!);
    }
    changed = true;
    compacted++;
    omittedChars += compact.omitted;
    return rewritten;
  });
  return { messages: out, changed, compacted, omittedChars, estimatedTokens };
}
