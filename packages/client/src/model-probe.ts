/**
 * `probeLocalModel`: a small preflight for the OpenAI-compatible endpoint an embedded Eden shares with its agent
 * (D2109). It answers the two questions a user cannot see until a run goes wrong: does the model return answer text
 * (rather than spend the whole budget on hidden reasoning), and does JSON mode come back as parseable JSON. The probe
 * never throws and never returns response free text: a broken endpoint or gateway must not put credentials in a log.
 */
export interface LocalModelProbeOptions {
  /** The OpenAI-compatible base URL (`EDEN_MODEL_BASE_URL`), such as `http://localhost:11434/v1`. */
  baseUrl: string;
  /** The served model name (`EDEN_MODEL`). */
  model: string;
  /** The endpoint's bearer when it wants one (`EDEN_MODEL_API_KEY`); Ollama and LM Studio need none. */
  apiKey?: string;
  /** One call's deadline. Default 20 s, longer than the roles' budget so startup diagnosis can explain a stall. */
  timeoutMs?: number;
  /** Tests inject fetch; production callers use the runtime's. */
  fetch?: typeof fetch;
}

export interface LocalModelProbeResult {
  /** The endpoint answered the simple chat probe with visible content inside the small token budget. */
  ok: boolean;
  /** The simple probe's wall time. */
  latencyMs: number;
  /** The simple probe put text in `content`. */
  content: boolean;
  /** The simple probe spent its reply on a `reasoning`/`thinking` field while `content` stayed empty. */
  reasoningOnly: boolean;
  /** The JSON probe returned parseable JSON under `response_format: json_object`; null when chat never ran. */
  json: boolean | null;
  /** The endpoint rejected JSON mode outright. Eden retries without it, but structured roles are less reliable. */
  jsonModeRejected: boolean;
  /** Human-readable problems with their fix, safe to print. */
  problems: string[];
}

interface ChatMessage {
  role: "system" | "user";
  content: string;
}

function endpoint(baseUrl: string): string | null {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/chat/completions`;
    return url.toString();
  } catch {
    return null;
  }
}

function reasonOf(message: Record<string, unknown>): string {
  for (const key of ["reasoning", "reasoning_content", "thinking"]) {
    const value = message[key];
    if (typeof value === "string") return value;
  }
  return "";
}

async function chat(
  options: LocalModelProbeOptions,
  url: string,
  messages: ChatMessage[],
  json: boolean,
): Promise<{ status: number; body: Record<string, unknown> | null; latencyMs: number; error?: string }> {
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? 20_000);
  const started = performance.now();
  try {
    const res = await (options.fetch ?? fetch)(url, {
      method: "POST",
      headers: {
        ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: options.model,
        messages,
        temperature: 0,
        max_tokens: 96,
        ...(json ? { response_format: { type: "json_object" } } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = performance.now() - started;
    if (!res.ok) return { status: res.status, body: null, latencyMs };
    const body = (await res.json().catch((e) => {
      // Invalid JSON is response data; an abort after the headers is still the call's timeout, not an empty choice.
      if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) throw e;
      return null;
    })) as Record<string, unknown> | null;
    return { status: res.status, body, latencyMs };
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    return {
      status: 0,
      body: null,
      latencyMs: performance.now() - started,
      error: timedOut ? `no answer within ${timeoutMs} ms` : "cannot reach the endpoint",
    };
  }
}

function firstMessage(body: Record<string, unknown> | null): Record<string, unknown> | null {
  const choices = body?.choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) return null;
  const message = (first as Record<string, unknown>).message;
  return message && typeof message === "object" && !Array.isArray(message)
    ? (message as Record<string, unknown>)
    : null;
}

/** Probe one local model endpoint. Network errors, refusals and malformed replies are data, never exceptions. */
export async function probeLocalModel(options: LocalModelProbeOptions): Promise<LocalModelProbeResult> {
  const problems: string[] = [];
  const url = endpoint(options.baseUrl);
  if (!url) {
    return {
      ok: false,
      latencyMs: 0,
      content: false,
      reasoningOnly: false,
      json: null,
      jsonModeRejected: false,
      problems: ["model endpoint is not an http(s) URL"],
    };
  }
  const simple = await chat(
    options,
    url,
    [
      { role: "system", content: "You are concise." },
      { role: "user", content: "Reply with exactly: yes" },
    ],
    false,
  );
  const message = firstMessage(simple.body);
  const text = typeof message?.content === "string" ? message.content.trim() : "";
  const reasoning = message ? reasonOf(message) : "";
  const content = text.length > 0;
  const reasoningOnly = !content && reasoning.length > 0;
  if (simple.error) problems.push(`model endpoint: ${simple.error}`);
  else if (simple.status !== 200) problems.push(`model endpoint returned HTTP ${simple.status} for a chat probe`);
  else if (!message) problems.push("model endpoint returned no chat choice");
  else if (reasoningOnly) {
    problems.push(
      "the model spent the probe budget on hidden reasoning and returned no content; use an instruct/non-thinking variant (qwen3: qwen3:4b-instruct or another instruct tag) or disable reasoning at the endpoint",
    );
  } else if (!content) problems.push("the model returned empty content");

  let json: boolean | null = null;
  let jsonModeRejected = false;
  if (content) {
    const structured = await chat(
      options,
      url,
      [
        { role: "system", content: "Return only a JSON object." },
        { role: "user", content: 'Return exactly {"ok":true}' },
      ],
      true,
    );
    const structuredMessage = firstMessage(structured.body);
    const structuredText = typeof structuredMessage?.content === "string" ? structuredMessage.content : "";
    if (structured.status === 400) {
      jsonModeRejected = true;
      problems.push(
        "the endpoint rejects response_format json_object; Eden retries without it, but cards and checks may be less reliable",
      );
    } else if (structured.error) problems.push(`model endpoint JSON probe: ${structured.error}`);
    else if (structured.status !== 200)
      problems.push(`model endpoint returned HTTP ${structured.status} for a JSON probe`);
    try {
      const parsed: unknown = JSON.parse(structuredText);
      json = !!structuredText && typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
    } catch {
      json = false;
    }
    if (json === false) problems.push("the model did not return parseable JSON in JSON mode");
  }

  return {
    ok: content && !reasoningOnly,
    latencyMs: simple.latencyMs,
    content,
    reasoningOnly,
    json,
    jsonModeRejected,
    problems,
  };
}
