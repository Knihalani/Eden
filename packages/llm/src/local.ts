/**
 * A plain OpenAI-compatible chat endpoint (`POST <baseUrl>/chat/completions`): Ollama (`:11434/v1`),
 * LM Studio (`:1234/v1`), vLLM (`:8000/v1`), llama.cpp (`:8080/v1`), or any server speaking the same
 * shape — including a self-hosted front a custom app already runs its agent's local models on.
 *
 * The body is the least a compatible server must take: model, messages, max_tokens, temperature, and
 * stop. OpenRouter's own fields are never sent (`provider` routing, `session_id`, `usage.include`,
 * `reasoning`): a strict server would 400 on them, and a local one has no routing to do. `reasoning`
 * requests are likewise not forwarded — the field's spelling differs per server (Ollama's `think`,
 * vLLM's `chat_template_kwargs`), and a reasoning local model's hidden tokens count against
 * `maxTokens` there exactly as they did on OpenRouter (D45), which the caller's caps already cover.
 * `response_format` goes only when the caller asks for JSON, and a 400 to a request that carried it
 * is sent once more without (some local servers reject the field; the prompts still ask for JSON and
 * the engine still validates the reply), matching the cache-fallback rule in `openrouter.ts`.
 *
 * Nothing on this machine costs money: with `freeCalls` (a loopback endpoint bills nothing)
 * `costUsd` is the server's own `usage.cost` when it reports one, else 0. Without it — a base URL off
 * this machine may in fact bill — an answered call that reports tokens but no `usage.cost` is priced
 * like an OpenRouter call of the same model (`costOf`/`priceFor`, unknown names priced high), so the
 * per-tenant daily cap still bounds it (D2109).
 *
 * Auth is optional: `apiKey` sends `Authorization: Bearer` (llama.cpp's `--api-key`, vLLM's
 * `--api-key`); unset, no header is sent, which is what Ollama and LM Studio expect.
 */
import { ModelHeldError, type RateHold } from "./pacing";
import { costOf, priceFor } from "./pricing";
import type { ChatRequest, ChatResponse, Model, Usage } from "./types";

export interface LocalModelOptions {
  /** The endpoint's base URL including its version path (`http://localhost:11434/v1`). */
  baseUrl: string;
  /** The model name the endpoint serves (`qwen3:8b`, `llama3.1`, …). */
  model: string;
  /** Sent as `Authorization: Bearer` when set; local servers that take no key need none. */
  apiKey?: string;
  /**
   * A call's own deadline, default 120,000 ms: local inference on a small box is far slower than a
   * hosted route, and the engine's own deadlines bound the request-path roles long before this.
   */
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Shared with the process's other model roles (D2046): a local server can answer 429 too. */
  rateHold?: RateHold;
  /**
   * Set when the endpoint cannot bill (this machine's; `modelRolesFromEnv` sets it on a loopback base
   * URL): a reply without `usage.cost` books $0 instead of a price-table estimate.
   */
  freeCalls?: boolean;
  /**
   * Ask the server not to think (llama.cpp/vLLM spelling, `chat_template_kwargs`): a reasoning-by-default
   * local model spends the reply cap on hidden tokens and can leave `content` empty entirely — measured on
   * gemma-4 through llama.cpp, the extraction roles' answers arrived in `reasoning_content` with `content`
   * blank, and every lane reading them degraded to noise. The proxy honors the same affordance for the
   * agent's own calls (EDEN_DISABLE_THINKING); the roles' calls need it exactly as much. Servers spelling
   * the control otherwise (Ollama's `think`) ignore the field.
   * Unset, the model adapts (D2312): the first reply carrying `reasoning_content` proves the endpoint
   * reasons by default, and the suppression is sent from then on — the roles' structured work reads short
   * answers, where the burn is pure cost, and an operator who wants the thinking sets it false explicitly.
   */
  disableThinking?: boolean;
}

/** The default call deadline (see `LocalModelOptions.timeoutMs`). */
export const LOCAL_TIMEOUT_MS = 120_000;

export class LocalModel implements Model {
  readonly id: string;
  /** Set for the model's life once a 400 to a `response_format` request came back: it is not sent again. */
  private jsonRefused = false;
  /** JSON Schema is newer than plain JSON mode; a server that rejects it can still take plain JSON mode. */
  private jsonSchemaRefused = false;
  /** Set when a reply carried reasoning the operator did not ask to keep (`disableThinking` unset, D2312). */
  private reasoningSeen = false;
  private readonly url: string;

  /** Whether to send the no-think kwargs: the operator's word, or the adaptation's once reasoning showed. */
  private thinkingOff(): boolean {
    return this.options.disableThinking ?? this.reasoningSeen;
  }

  constructor(private readonly options: LocalModelOptions) {
    this.id = options.model;
    // `<base>/chat/completions` on the path, keeping any query a gateway's base URL carries
    // (string-appending would route `…/v1?key=k/chat/completions` at the wrong path, D2109).
    const u = new URL(options.baseUrl);
    u.pathname = u.pathname.replace(/\/+$/, "") + "/chat/completions";
    this.url = u.toString();
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const t0 = performance.now();
    const timeout = AbortSignal.timeout(request.timeoutMs ?? this.options.timeoutMs ?? LOCAL_TIMEOUT_MS);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    const hold = this.options.rateHold;
    if (hold?.held()) {
      hold.skipped++;
      throw new ModelHeldError(`local-model: rate limit hold, ${this.options.model} call refused without sending`);
    }
    let format: "schema" | "object" | "none" = "none";
    if (request.json && !this.jsonRefused) {
      if (request.jsonSchema && !this.jsonSchemaRefused) format = "schema";
      else format = "object";
    }
    let res = await this.post(request, format, signal);
    if (res.status === 400 && format === "schema") {
      // Constrained decoding is optional across OpenAI-compatible local servers. Fall back to plain JSON mode once.
      // `format` is this call's own sent mode, so overlapping schema refusals cannot look like plain-JSON refusals.
      await res.text();
      this.jsonSchemaRefused = true;
      format = request.json && !this.jsonRefused ? "object" : "none";
      res = await this.post(request, format, signal);
    }
    if (res.status === 400 && format === "object") {
      // The server refused `response_format`; it is dropped for good, not retried per call.
      await res.text();
      this.jsonRefused = true;
      if (hold?.held()) {
        hold.skipped++;
        throw new ModelHeldError(
          `local-model: rate limit hold, ${this.options.model} json-fallback refused without sending`,
        );
      }
      format = "none";
      res = await this.post(request, format, signal);
    }
    if (res.status === 429) hold?.note(res);
    if (!res.ok) {
      const text = (await res.text()).slice(0, 300);
      throw new Error(`local-model ${res.status}: ${text}`);
    }
    hold?.ok();
    return this.read(res, t0);
  }

  private post(request: ChatRequest, jsonMode: "schema" | "object" | "none", signal: AbortSignal): Promise<Response> {
    const format =
      jsonMode === "schema"
        ? { type: "json_schema", json_schema: { name: "eden_response", schema: request.jsonSchema } }
        : { type: "json_object" };
    const body = {
      model: this.options.model,
      messages: request.messages.map(({ role, content }) => ({ role, content })),
      max_tokens: request.maxTokens,
      ...(request.stop?.length ? { stop: request.stop } : {}),
      temperature: request.temperature ?? 0,
      ...(jsonMode !== "none" ? { response_format: format } : {}),
      ...(this.thinkingOff() ? { chat_template_kwargs: { enable_thinking: false } } : {}),
    };
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;
    return (this.options.fetch ?? fetch)(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
  }

  private async read(res: Response, t0: number): Promise<ChatResponse> {
    const data = (await res.json()) as {
      model?: string;
      choices?: { message?: { content?: string; reasoning_content?: string }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
    };
    if ((data.choices?.[0]?.message?.reasoning_content?.length ?? 0) > 0) this.reasoningSeen = true;
    const usage: Usage = {
      inputTokens: data.usage?.prompt_tokens ?? 0,
      outputTokens: data.usage?.completion_tokens ?? 0,
      cachedInputTokens: 0,
    };
    return {
      text: data.choices?.[0]?.message?.content ?? "",
      usage,
      // A remote endpoint may bill; one that reports no cost is priced like an OpenRouter call so the
      // tenant cap still binds (a loopback `freeCalls` endpoint books $0 and needs no cap).
      costUsd: data.usage?.cost ?? (this.options.freeCalls ? 0 : costOf(usage, priceFor(this.options.model))),
      model: data.model ?? this.options.model,
      latencyMs: Math.round(performance.now() - t0),
      truncated: data.choices?.[0]?.finish_reason === "length",
      // A plain OpenAI `finish_reason` says "stop" for a natural end and a stop sequence alike, so
      // `stopped` is left unset, as `OpenRouterModel` does for a provider without a native reason.
    };
  }
}
