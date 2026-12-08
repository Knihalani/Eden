import {
  AskReader,
  CardEnricher,
  COMPACT_CARD_LIMITS,
  CompactCardMaker,
  ContextPartner,
  DEFAULT_CONFIG,
  GATE_MODULE,
  ItemCache,
  ModelCardMaker,
  ModelReaderMaker,
  PushChecker,
  SemanticIndex,
  type EngineConfig,
  type FrozenDisk,
  type ShadowSink,
  type TraceSink,
  type UsageSink,
} from "@eden/engine";
import { SourceMap } from "@eden/graph";
import { capNoiseJudgments, noiseJudgmentStore, noiseWeightFrom, recordNoiseJudgment } from "./noise-judgments";
import { appendFileSync, readFileSync } from "node:fs";
import type { CardScreenDeps, EmbeddingAdapter } from "@eden/engine";
import type { Scope } from "@eden/protocol";

let cachedAdapter: EmbeddingAdapter | null | undefined;

function finiteNumbers(value: unknown, length?: number): value is number[] {
  return (
    Array.isArray(value) &&
    (length === undefined || value.length === length) &&
    value.every((x) => typeof x === "number" && Number.isFinite(x))
  );
}

function validMatrix(value: unknown): value is number[][] {
  return Array.isArray(value) && value.every((row) => finiteNumbers(row));
}

/** EDEN_ADAPTER names a JSON file of low-rank adapter weights ({Uq,Vq,Ui,Vi}). Unset or unreadable: base geometry. */
function adapter(): EmbeddingAdapter | null {
  if (cachedAdapter !== undefined) return cachedAdapter;
  const path = process.env.EDEN_ADAPTER;
  if (!path) {
    cachedAdapter = null;
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as EmbeddingAdapter;
    for (const key of ["Uq", "Vq", "Ui", "Vi"] as const) {
      if (!validMatrix(parsed[key])) throw new Error(`adapter json's ${key} is not a matrix of finite numbers`);
    }
    // Shape agreement, checked here rather than in the search path: U is dim×rank and V rank×dim per side,
    // and both sides share the one embedding dim.
    for (const [u, v] of [
      [parsed.Uq, parsed.Vq],
      [parsed.Ui, parsed.Vi],
    ] as const) {
      const dim = u.length;
      const rank = v.length;
      if (dim === 0 || rank === 0) throw new Error("adapter matrices must be non-empty");
      if (u.some((row) => row.length !== rank) || v.some((row) => row.length !== dim)) {
        throw new Error("adapter shapes disagree: U must be dim×rank and V rank×dim");
      }
    }
    if (parsed.Uq.length !== parsed.Ui.length) throw new Error("query and item adapter dims disagree");
    cachedAdapter = parsed;
  } catch (error) {
    console.error(
      `eden: EDEN_ADAPTER could not be loaded (${sanitizeForStore(String(error))}); running with base geometry`,
    );
    cachedAdapter = null;
  }
  return cachedAdapter;
}
let cachedScreen: CardScreenDeps["weights"] | null | undefined;

/** EDEN_SCREEN names a JSON file of screen weights ({dim, intercept, coef}). Unset or unreadable: no screen. */
function screenWeights(): CardScreenDeps["weights"] | null {
  if (cachedScreen !== undefined) return cachedScreen;
  const path = process.env.EDEN_SCREEN;
  if (!path) {
    cachedScreen = null;
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as CardScreenDeps["weights"];
    const linear = typeof parsed.intercept === "number" && finiteNumbers(parsed.coef, parsed.dim);
    // Every weight finite, every W1 row a full `hidden` wide: a ragged or NaN head would not error here but
    // score NaN at the drain, where `NaN >= admit` is false — silently dropping even factoids it meant to rescue.
    const mlp =
      parsed.arch === "mlp32" &&
      typeof parsed.hidden === "number" &&
      Array.isArray(parsed.W1) &&
      parsed.W1.length === parsed.dim &&
      parsed.W1.every((row) => finiteNumbers(row, parsed.hidden)) &&
      finiteNumbers(parsed.b1, parsed.hidden) &&
      finiteNumbers(parsed.W2, parsed.hidden) &&
      typeof parsed.b2 === "number";
    // The arch tag is authoritative: a file tagged mlp32 whose mlp weights are bad is invalid even if it
    // carries linear weights too — the scorer reads the tag and would take the mlp path regardless.
    if (typeof parsed.dim !== "number" || (parsed.arch === "mlp32" ? !mlp : !linear))
      throw new Error("screen json must be a linear {dim, intercept, coef} or an mlp32 {dim, hidden, W1, b1, W2, b2}");
    cachedScreen = parsed;
  } catch (error) {
    console.error(`eden: EDEN_SCREEN could not be loaded (${sanitizeForStore(String(error))}); running without it`);
    cachedScreen = null;
  }
  return cachedScreen;
}

import { Budget, DEFAULT_LIMITS, ModelHeldError, TenantSpend, type Model } from "@eden/llm";
import { WorkerPool } from "@eden/primitives";
import { QueryPlanner, type SourceResolver } from "@eden/sources";
import { sanitizeForStore } from "@eden/redact";
import { NO_MODELS, type ModelRoles } from "./models";

export interface BuildOptions {
  sources: SourceResolver;
  sourceMapPath?: string;
  /** An open source map (from `openSourceMap`); `sourceMapPath` is ignored when this is set. */
  sourceMap?: SourceMap;
  /**
   * A judge model for the slow path (D5). The servers pass none: the measured default ran without a judge (D112), so
   * only an embedding that has measured one wires it.
   */
  model?: Model | null;
  /**
   * The default's model roles (D112): cards and intent in the background; the ask-time reader on the request path,
   * which the default calls only with `pushCandidates: 0` (D237). The push's candidates need no reader role: they make
   * no call, so a no-key server runs them too (D276).
   * The servers pass `modelRolesFromEnv()` (models.ts), all null without OPENROUTER_API_KEY; unset, none (`NO_MODELS`).
   * A null role leaves its part of the default inert, so the same configuration runs its no-model path.
   */
  models?: ModelRoles;
  /** Use the compact one-model card extractor (the loopback sidecar); intent extraction is disabled with it. */
  compactCards?: boolean;
  onTrace?: TraceSink;
  /** Whether the agent used each injection, once known (D293); `main.ts` logs it with `EDEN_TRACE=1`. */
  onUsage?: UsageSink;
  /** A pool from `startGatePool`: lookup results are redacted in it. Without one they are redacted on the loop. */
  gatePool?: WorkerPool;
  /** The query planner (D28): serving by default (D33), in shadow, or off; its learning persists in the source map. */
  queryPlanner?: "off" | "serve" | "shadow";
  onShadow?: ShadowSink;
  /**
   * Engine settings over the default (D112), for an embedding or a deployment (EDEN_ENGINE_CONFIG, D103), `{}` when
   * unset. With the default's `sync` on (it is), the sync timer starts: sources with a list tool (per-user MCP sources
   * that name one, D108) are read into each active user's cache in the background; static sources list nothing.
   */
  engine?: Partial<EngineConfig>;
  /**
   * Where operational lines go (default stderr, which mcp-stdio needs: stdout is its protocol). Today: the reader's
   * first failure (`readerFailureLog`).
   */
  log?: (line: string) => void;
  /**
   * How many server processes share each tenant (`ServerConfig.child.count`, D163); default 1. The tenant's daily
   * model-spend cap is divided by it, since each process holds its own `TenantSpend`.
   */
  processes?: number;
  /**
   * The tenant spend cap every model role shares, when the caller holds it (main.ts, for `/v1/usage`, D326);
   * otherwise `tenantSpendFor(models.usdPerTenantDay, processes)`.
   */
  tenants?: TenantSpend;
  /**
   * The partner's clock (default `Date.now`): an embedding replaying a fixed world, such as `bun run demo` over the
   * simulated user, whose items are dated around that world's own "now" (D292).
   */
  now?: () => number;
  /**
   * D425 (opt-in): where frozen users are also written, encrypted (`EncryptedFrozenDisk`, from EDEN_PERSIST_FROZEN_DIR
   * and EDEN_PERSIST_KEY). Unset, the default: no item content reaches the disk (D8).
   */
  persist?: FrozenDisk;
}

/**
 * The startup line when the turn gate's weights cannot be read (R1): the gate fails open (D1014), so without it a
 * missing `turn-gate.bin` in an image would show only in the push's numbers. Null when there is nothing to say.
 */
export function turnGateNotice(pushGate: boolean, gate: unknown): string | null {
  return pushGate && gate === null
    ? "eden: turn-gate.bin could not be read; the push's start rule decides alone (D1014)"
    : null;
}

/**
 * The tenant spend cap one process holds (D163): `usdPerTenantDay` divided by the processes sharing each tenant, so
 * N router children together spend at most the configured cap per tenant per UTC day, as one process did.
 */
export function tenantSpendFor(usdPerTenantDay: number, processes = 1): TenantSpend {
  return new TenantSpend(usdPerTenantDay / Math.max(1, processes));
}

/** The model roles whose failures are counted for `/metrics` (`eden_model_failures_total{role,kind}`). */
export type ModelRole = "reader" | "check";

/**
 * Model calls that failed in this process, by role and kind, since it started (D1690). The log line above is written
 * once; this keeps counting, so an account the provider refuses (an OpenRouter 403), a revoked key or an empty balance
 * shows on `/metrics` and pages through `EdenModelFailing` instead of reading as silence (Eden fails open, D41).
 * `error` is a call that threw (the provider's status, a timeout); `unreadable` is a reply that came back but did not
 * parse, which happens on about 2% of healthy checks (docs/research/n5-widen-check.md), so the alert reads `error`
 * only. Card calls are not counted here: `CardEnricher` has no failure hook.
 */
export const modelFailures: Record<`${ModelRole}:${"error" | "unreadable" | "held"}`, number> = {
  "reader:error": 0,
  "reader:unreadable": 0,
  "reader:held": 0,
  "check:error": 0,
  "check:unreadable": 0,
  "check:held": 0,
};

/** The model roles whose prompt-cache use is counted for `/metrics` (D1800): the card role's calls too. */
export type CacheRole = ModelRole | "cards";

/** One role's calls and their prompt-cache tokens, summed over the process's life (`modelCache`). */
export interface CacheCounts {
  /** Calls answered, and those whose request carried a cache breakpoint (`ChatResponse.cacheBreakpoints`). */
  calls: number;
  breakpointCalls: number;
  /** Input tokens, those read from the provider's cache, and those written to it (counted only when reported). */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/**
 * The roles' prompt-cache use in this process since it started (D1800), for `/metrics`
 * (`eden_model_cache_*_total{role}`): whether the route honours D1790's breakpoints shows only here, as reads against
 * calls that carried one. Counts only, no content. The push check and the reader share one model, told apart here by
 * the role that called it (`countedModel`).
 */
export const modelCache: Record<CacheRole, CacheCounts> = {
  reader: { calls: 0, breakpointCalls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  check: { calls: 0, breakpointCalls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  cards: { calls: 0, breakpointCalls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
};

/** A role's model with its answered calls counted into `modelCache`; the request and the reply pass through as is. */
export function countedModel(model: Model, role: CacheRole): Model {
  return {
    id: model.id,
    chat: async (request) => {
      const res = await model.chat(request);
      const c = modelCache[role];
      c.calls++;
      if ((res.cacheBreakpoints ?? 0) > 0) c.breakpointCalls++;
      c.inputTokens += res.usage.inputTokens;
      c.cacheReadTokens += res.usage.cachedInputTokens;
      c.cacheWriteTokens += res.usage.cacheWriteTokens ?? 0;
      return res;
    },
  };
}

/** The engine's own wording for a reply that did not parse (`reader.ts`, `push-check.ts`). */
const UNREADABLE = /reply unreadable/;

/** How much of a provider's error message is logged: OpenRouterModel already cuts the body at 300 characters. */
const FAILURE_CHARS = 400;

/**
 * An account id a provider puts in its error body (OpenRouter's 403 carries `"user_id":"user_…"`): not a secret the
 * gate knows, but it names the operator's account, so it never reaches a log. The JSON form (cut off or whole) and a
 * bare `user_id=…`.
 */
const ACCOUNT_ID = /("user_id"\s*:\s*)"[^"]*"?|\buser_id=[^\s&,;"']+/g;
const withoutAccountId = (text: string) =>
  text.replace(ACCOUNT_ID, (_m, json: string | undefined) => (json !== undefined ? `${json}"[id]"` : "user_id=[id]"));

/**
 * The reader's failures, logged once per partner (one per server process): a reader that fails on every call (an
 * OpenRouter 403 for the account, a revoked key) otherwise looks exactly like a reader that found nothing, since it
 * fails open to the no-model path (D41). The line holds the provider's status and message, with the key removed
 * (`scrub`) and redacted (D10), never the request. One line and no probe: a probe at startup would be a model call
 * (CLAUDE.md, "Model last"). Later failures are counted in `AskReader.stats.failures`.
 */
export function readerFailureLog(
  log: (line: string) => void,
  scrub: (text: string) => string = (t) => t,
  what = "the reader's model call failed; asks and pushes fall back to the no-model path",
  role: ModelRole = "reader",
) {
  let logged = false;
  return (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    // A held call sent nothing (D2046): it counts under `held`, not as a provider error.
    let kind: "held" | "unreadable" | "error";
    if (error instanceof ModelHeldError) kind = "held";
    else if (UNREADABLE.test(message)) kind = "unreadable";
    else kind = "error";
    modelFailures[`${role}:${kind}`]++;
    if (error instanceof ModelHeldError) return;
    if (logged) return;
    logged = true;
    const text = sanitizeForStore(withoutAccountId(scrub(message)).slice(0, FAILURE_CHARS)).replace(/\s+/g, " ");
    log(`eden: ${what} (logged once): ${text}`);
  };
}

/** Wires a partner from its parts with the default configuration (D112). */
export function buildPartner(options: BuildOptions): ContextPartner {
  const sourceMap = options.sourceMap ?? new SourceMap(options.sourceMapPath);
  const mode = options.queryPlanner ?? "serve";
  const config = {
    ...DEFAULT_CONFIG,
    ...options.engine,
    ...(options.compactCards ? { intent: false, cardsLanes: 1 } : {}),
  };
  const models = options.models ?? NO_MODELS;
  const now = options.now ?? Date.now;
  const embedBase = (process.env.EDEN_EMBED_BASE_URL ?? "").replace(/\/+$/, "");
  const modelBase = (process.env.EDEN_MODEL_BASE_URL ?? "").replace(/\/+$/, "");
  // One cap per tenant per UTC day shared by every role, besides each role's own per-session and per-user-day caps.
  const tenants = options.tenants ?? tenantSpendFor(models.usdPerTenantDay, options.processes);
  const budget = () => new Budget(DEFAULT_LIMITS, undefined, tenants);
  // Screen judgments below the uncertain band, shared with dense seating: cosine cannot tell a fact from
  // the noise imitating it, but the screen can — so an imitator loses its near-ties instead of leading them.
  // Machine judgments are kept only while they down-weight (a clean item weighs 1 by default); reader
  // verdicts stay even when clean so their protection is bounded and evicted with the judgment itself.
  const judgmentStore = noiseJudgmentStore();
  const noiseJudgments = judgmentStore.judgments;
  // Keys the extraction reader has verdicted. The reader READ the item; the screen scored a vector, so
  // a verdict is strictly stronger evidence than any prior the sweep can re-report — and re-sweeps after
  // restarts are exactly when unprotected verdicts died, the screen's guess overwriting the reader's
  // correction in the journal's last-write-wins order. Screen judgments for a verdicted key are dropped;
  // verdicts themselves always apply, and an account-wide forget clears the protection with everything else.
  const verdictedKeys = judgmentStore.verdicted;
  // JSON keying: no concatenated tuple can collide across tenant, user, or hash boundaries.
  const judgmentKey = (scope: Scope, hash: string) => JSON.stringify([scope.tenantId, scope.userId, hash]);
  // Verdict judgments are expensive reader output that nothing recomputes — extraction state survives a
  // restart, so the read never happens again and the verdict is lost unless it persists. Screen judgments
  // ride along (they would re-sweep to the same values in minutes anyway). Hashes and scores only: no
  // content. Append-only at runtime; the last write wins at load, so no tombstones are needed.
  // The journal lives beside whatever file backs the source map — an open map (HTTP, MCP stdio) or a
  // path alike — so every disk-backed deployment keeps its demotions across restarts.
  const mapPath = options.sourceMap?.path ?? options.sourceMapPath;
  // Suffixed off the map's own filename, not a fixed sibling name: a map itself named
  // "noise-judgments.jsonl" can never collide with its journal into overwriting one with the other.
  const judgmentsPath =
    mapPath && mapPath !== ":memory:" && mapPath !== "" ? `${mapPath}.noise-judgments.jsonl` : undefined;
  if (judgmentsPath) {
    try {
      const lines = readFileSync(judgmentsPath, "utf8").split("\n");
      for (const line of lines) {
        if (!line) continue;
        try {
          const [key, score, prov] = JSON.parse(line) as [string, number, string?];
          if (prov === "v") {
            recordNoiseJudgment(judgmentStore, key, score, true, false);
            continue;
          }
          // The journal is multi-writer: a sibling process that has not seen the verdict appends its
          // own screen line for the key, and replay meets it after the verdict. Runtime semantics are
          // the rule here too — a screen line never touches a verdicted key — with exactly one escape:
          // the forget tombstone, which is always score exactly 1 (a sigmoid never writes it). Anything
          // less cannot tell a sibling's stale re-sweep from an erasure, so protection yields only to 1.
          if (verdictedKeys.has(key)) {
            if (score === 1) {
              verdictedKeys.delete(key);
              noiseJudgments.delete(key);
              judgmentStore.machineKeys.delete(key);
            }
            continue;
          }
          recordNoiseJudgment(judgmentStore, key, score, false, false);
        } catch {
          // A torn final line from a crash mid-append is the only corrupt shape: skip it, keep the rest.
        }
      }
      capNoiseJudgments(judgmentStore);
      // Never compacted back: sibling processes (router children, a restarted worker's survivors) append
      // to the same file, and truncating it under them loses verdicts nothing ever recomputes. Growth is
      // bounded by judgment events, not by restarts — a line is written only when an item is judged.
    } catch {
      // Absent or unreadable is a cold start, never an error: the sweep repopulates.
    }
  }
  const persistJudgment = (key: string, score: number, verdict = false) => {
    if (!judgmentsPath) return;
    try {
      appendFileSync(judgmentsPath, JSON.stringify(verdict ? [key, score, "v"] : [key, score]) + "\n");
    } catch {
      // A lost append loses one judgment, never correctness: the in-memory map is the truth of the moment.
    }
  };
  const noiseWeight = (scope: Scope, hash: string): number | undefined => {
    const judged = noiseJudgments.get(judgmentKey(scope, hash));
    // Undefined, not one: absence of a judgment must stay distinguishable for the legacy-key fallback.
    if (judged === undefined) return undefined;
    // Continuous evidence, not step bands: the screen's own logit is the demotion strength, so a
    // 0.29 judgment shades gently while a 0.02 verdict sinks hard — no cliff at the band edge where
    // near-identical items used to get different treatment. Floored: demote, never banish.
    return noiseWeightFrom(judged, verdictedKeys.has(judgmentKey(scope, hash)));
  };
  const cards: CardEnricher | undefined =
    models.cards && config.cards
      ? new CardEnricher(
          {
            maker: options.compactCards
              ? new CompactCardMaker(countedModel(models.cards, "cards"))
              : new ModelCardMaker(
                  countedModel(models.cards, "cards"),
                  models.cardsRetry ? { retry: countedModel(models.cardsRetry, "cards") } : {},
                ),
            budget: budget(),
            now,
            // One model serving extraction and the embedding backfill both: extraction's continuous
            // generation starves the embeddings a new user's index is built of into timeout. Yield
            // between batches while items still wait for embeddings. Live queue depth, not sampled
            // coverage — a stale low sample must not keep cards waiting after the backfill finishes,
            // and the yield engages before the first search ever samples. A dedicated embedding
            // endpoint has no contention to protect, so the yield is wired only for the shared case.
            extractionYield:
              embedBase === "" || embedBase === modelBase
                ? (scope: Scope): boolean => semantic?.backfillPending(scope) === true
                : undefined,
            // Opt-in observability for the silent asynchronous lanes: EDEN_TRACE=1 in the environment
            // puts the sweep's gate decisions, batch shapes and failures on stderr. Facts only —
            // counts, widths and error names, never content.
            ...(process.env.EDEN_TRACE === "1"
              ? {
                  trace: (event: string, fields: Record<string, unknown>) =>
                    console.error(`TRACE ${event} ${JSON.stringify(fields)}`),
                }
              : {}),
            // EDEN_SCREEN + the embedding endpoint: prefilter-rejected factoids are rescued and
            // constraint-worded noise is refused, for one batched embedding call per extraction batch.
            ...(models.semantic && screenWeights()
              ? {
                  screen: {
                    embedder: models.semantic,
                    weights: screenWeights()!,
                    admitAbove: 0.3,
                    rejectBelow: 0.15,
                  },
                  judge: (scope: Scope, hash: string, score: number, provenance?: "screen" | "verdict") => {
                    // The cards hash and the dense hash are the one sha256 of the same content at
                    // different truncations (32 and 24 hex); the judgment store keys on the dense side's.
                    const key = judgmentKey(scope, hash.slice(0, 24));
                    const isVerdict = provenance === "verdict";
                    // A screen prior never overwrites the reader's verdict: the posterior was measured
                    // on the item's full text, the prior on a vector of it, and re-sweeps after restarts
                    // would otherwise erase every correction the reader ever made.
                    // Continuous fusion is seamless at the even-odds point: weight(0.5) is exactly 1,
                    // so keeping every judgment below it costs nothing at the boundary — no score exists
                    // where a hair's difference in judgment becomes a cliff in treatment.
                    if (!recordNoiseJudgment(judgmentStore, key, score, isVerdict)) return;
                    persistJudgment(key, score, isVerdict);
                  },
                }
              : {}),
          },
          options.compactCards ? COMPACT_CARD_LIMITS : {},
        )
      : undefined;
  const reader =
    models.reader && config.askReader
      ? new AskReader({
          maker: new ModelReaderMaker(countedModel(models.reader, "reader")),
          budget: budget(),
          now,
          onFailure: readerFailureLog(options.log ?? console.error, models.scrub),
        })
      : undefined;
  // `pushCheck` (D500, in the default since D828): the push check runs on the reader's model, with a budget of its own.
  const checker =
    models.reader && config.pushCheck
      ? new PushChecker({
          model: countedModel(models.reader, "check"),
          budget: budget(),
          onFailure: readerFailureLog(
            options.log ?? console.error,
            models.scrub,
            "the push check's model call failed; pushes hand the default's candidates",
            "check",
          ),
        })
      : undefined;
  const semantic: SemanticIndex | undefined =
    models.semantic && config.semanticRecall
      ? new SemanticIndex(models.semantic, {
          ...(adapter() ? { adapter: adapter()! } : {}),
          // An item provenancing an active memory fact is fact-bearing: noise never evicts its dense
          // lane while an unpinned entry remains (measured at XL scale: the window cap binds past
          // 2,000 items, and recency alone cannot tell a fact from a broadcast). Cleared or superseded
          // facts no longer pin their item, and the pin lane itself is bounded inside SemanticIndex.
          ...(cards ? { pinned: (scope) => cards.memoryFacts(scope).map((fact) => fact.source.itemId) } : {}),
          noiseWeight,
          onNoiseForget: (scope: Scope) => {
            // Memory alone is not enough: eviction may already have dropped this user's entries, while
            // the append-only journal still holds them and repartitioning can make them fit again. Scan
            // it as well so every historical fingerprint gets a tombstone. Judgment and protection normally
            // move together, but a legacy or interrupted state can still hold one without the other.
            const keys = new Set([...noiseJudgments.keys(), ...verdictedKeys]);
            if (judgmentsPath) {
              try {
                for (const line of readFileSync(judgmentsPath, "utf8").split("\n")) {
                  if (!line) continue;
                  try {
                    keys.add(JSON.parse(line)[0] as string);
                  } catch {
                    // A torn final line has no key to forget.
                  }
                }
              } catch {
                // An unreadable journal cannot resurrect what memory no longer holds.
              }
            }
            for (const key of keys) {
              try {
                const [tenantId, userId] = JSON.parse(key) as [string, string, string];
                if (tenantId !== scope.tenantId || userId !== scope.userId) continue;
              } catch {
                continue;
              }
              noiseJudgments.delete(key);
              verdictedKeys.delete(key);
              judgmentStore.machineKeys.delete(key);
              // The tombstone matters: a forget that only erased memory would reload the demotion at
              // the next boot, resurrecting fingerprints of the forgotten account's items.
              persistJudgment(key, 1);
            }
          },
        })
      : undefined;
  const cache = new ItemCache();
  // Before the partner is built: it wires the sync's state into what a persisted user carries.
  if (options.persist) cache.persist(options.persist);
  const partner = new ContextPartner({
    sources: options.sources,
    sourceMap,
    cache,
    budget: budget(),
    model: options.model ?? null,
    trainModel: models.reader ?? options.model ?? null,
    ...(options.now ? { now: options.now } : {}),
    ...(cards ? { cards } : {}),
    ...(reader ? { reader } : {}),
    ...(checker ? { checker } : {}),
    ...(semantic ? { semantic } : {}),
    onTrace: options.onTrace,
    ...(options.onUsage ? { onUsage: options.onUsage } : {}),
    gatePool: options.gatePool,
    planner:
      mode === "off" ? undefined : new QueryPlanner({ seed: (Math.random() * 2 ** 32) >>> 0, store: sourceMap, mode }),
    onShadow: options.onShadow,
    config,
  });
  if (config.sync) partner.startSync();
  return partner;
}

/**
 * Opens the source map at the path `resolvePath` gives, failing open: if the directory cannot be made or the file
 * cannot be opened (permissions, a full disk, another process holding the lock past the busy timeout), it logs to
 * stderr and returns an in-memory map, so the planner forgets what it learns at exit but asks are still served. For
 * mcp-stdio, which an MCP client launches and whose startup failure the user sees only as a broken tool.
 */
export function openSourceMap(resolvePath: () => string, log = console.error): SourceMap {
  try {
    return new SourceMap(resolvePath());
  } catch (err) {
    log(`eden: source map not opened, learning kept in memory only: ${err instanceof Error ? err.message : err}`);
    return new SourceMap();
  }
}

/**
 * Starts the pool that redacts lookup results (D25), or returns undefined for 0 workers. Items under 1 KB are gated
 * inline (the round trip costs more than the work); a batch running past 500 ms has its worker replaced and its items
 * dropped, which bounds a pathological input. Each worker, a replacement too, compiles the secret gate before it
 * serves (`warmGateItem` in engine/src/gate.ts): otherwise each one's first batch paid 30-50 ms for it.
 */
export async function startGatePool(workers: number): Promise<WorkerPool | undefined> {
  if (workers <= 0) return undefined;
  return WorkerPool.start({
    module: GATE_MODULE,
    size: workers,
    maxQueue: 4_096,
    maxBatch: 32,
    taskTimeoutMs: 500,
    inlineBelow: 1_024,
    // A task of GATE_MODULE: a missing export fails the start, so a rename cannot leave the workers cold unnoticed.
    warm: "warmGateItem",
  });
}
