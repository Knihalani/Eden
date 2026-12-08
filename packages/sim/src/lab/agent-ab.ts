#!/usr/bin/env bun
/**
 * Does Eden help an agent finish tasks, against the same agent given plain search tools? (docs/research/agent-ab.md)
 *
 * One simulated world per seed (≈1,500 items over mail, calendar, docs, CRM and chat, behind the realistic
 * connector profiles). Its sessions' tasks that need facts from the user's sources (a user request, or a message
 * arriving) are given to the same model-driven agent under each condition:
 *
 * - none:   no access to the user's data (the floor: what the request alone allows);
 * - tools:  a search tool per source, as an agent is usually built;
 * - eden:   Eden beside the agent (context injected before the model call, `ask_context` as its only tool);
 * - both:   the search tools, with Eden's injected context too (Eden sees the agent's tool results);
 * - eden-judge, both-judge: as eden and both, with Eden's model judge on (`--judge`).
 *
 * A grader model reads each answer and says which of the task's needed facts it states; the answer's spend,
 * tokens, model calls and wall time are recorded. Off-world requests ("write a haiku") measure what each condition
 * costs when nothing in the sources helps. Spend stops at `--budget` dollars (OpenRouter's reported cost).
 *
 *   OPENROUTER_API_KEY=… bun packages/sim/src/lab/agent-ab.ts [--seeds 41-50] [--tasks 30] [--offworld 5]
 *     [--conditions none,tools,eden,both] [--judge] [--model z-ai/glm-5.3-flash] [--grader anthropic/claude-haiku-5.5]
 *     [--budget 3] [--out results.json] [--merge earlier.json] [--suite lookups|hidden|heldout-all|all|a,b]
 *     [--limit n] [--grader-concurrency n] [--wait-ms n] [--eden-guide] [--resume] [--dry] [--injection-dump file]
 *     [--cards cache.jsonl] [--cards-out new.jsonl] [--card-model model]
 *
 * --suite hidden runs the hidden-context tasks instead (hidden-context.ts, docs/research/agent-hidden.md): requests
 * whose answer depends on something they do not ask about, planted in each world. Any suite of `suites.ts` can be
 * named, or several (a comma list, `heldout-all`, `all`): each suite is planted in its own copy of each world, and
 * every task records its suite. --dry builds the tasks and prints their counts, with no model call and no key.
 *
 * --merge keeps an earlier run's results for the conditions not listed in --conditions (same seeds and task counts),
 * re-runs the listed ones, and grades every result that has no grade yet.
 */
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  CardEnricher,
  COMPACT_CARD_LIMITS,
  LOCAL_CARD_FOREGROUND_QUIET_MS,
  ContextPartner,
  ItemCache,
  ModelCardMaker,
  OutcomeGate,
  PushChecker,
  SemanticIndex,
  type CardMaker,
} from "@eden/engine";
import { sanitizeForStore } from "@eden/redact";
import { loopbackModelBase } from "@eden/server";
import { SourceMap } from "@eden/graph";
import { Budget, LocalEmbedder, LocalModel, OpenRouterModel, type Model } from "@eden/llm";
import { EDEN_CONTEXT_GUIDE, type AgentEvent, type Injection } from "@eden/protocol";
import { QueryPlanner } from "@eden/sources";
import { REALISTIC, simSources, type SimSource } from "../sources";
import type { World } from "../world";
import {
  ASK_DESCRIPTION,
  chat as chatVia,
  emptyResult,
  grade as gradeVia,
  MAX_STEPS,
  OverBudget,
  render,
  searchToolSpec,
  systemPrompt,
  TOOL_ITEMS,
  userPrompt,
  worldOf as worldVia,
  type Meter,
  type Msg,
  type RunResult,
  type Task,
} from "./ab-common";
import { DiskCardMaker } from "./cards-disk";
import { COMPACT_CARD_FORMAT, CompactCardMaker } from "./cards-local";
import { OracleCheckModel, taskScopedCheck } from "./oracle-check";
import { parseSuites } from "./suites";

const args = process.argv.slice(2);
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};
const DRY = args.includes("--dry");
// A local endpoint (A8): EDEN_MODEL_BASE_URL names it; EDEN_MODEL_API_KEY only when it wants a bearer.
// With a base URL the OpenRouter key must not fall through — it would be sent to whatever server
// is named. (SEC: key never leaves its own provider.)
const BASE_URL = process.env.EDEN_MODEL_BASE_URL;
const KEY = BASE_URL ? process.env.EDEN_MODEL_API_KEY : process.env.OPENROUTER_API_KEY;
// The grader is measurement infrastructure, not the system under test — it may run on a stronger
// endpoint than the agent (a 1.5B grading itself marks unverifiable facts as stated; the heldout
// qwen run graded ~everything true, lexical agreement 0.36). EDEN_GRADER_BASE_URL overrides the
// grader's endpoint; unset, it follows the agent's. Its key follows the same never-leak rule: an
// OpenRouter key is used only when the grader's endpoint is OpenRouter (or unset — the default).
const GRADER_BASE_URL = process.env.EDEN_GRADER_BASE_URL ?? BASE_URL;
// The OpenRouter key never rides plaintext: only an https openrouter.ai (or the unset default, which
// is exactly that) counts as OpenRouter — `http://openrouter.ai` is a misconfiguration, not a destination.
const isOpenRouter = (url: string | undefined) => {
  if (!url) return true;
  try {
    const u = new URL(url);
    return u.hostname === "openrouter.ai" && u.protocol === "https:";
  } catch {
    return false;
  }
};
const GRADER_KEY =
  process.env.EDEN_GRADER_API_KEY ??
  (GRADER_BASE_URL === BASE_URL ? KEY : undefined) ??
  (isOpenRouter(GRADER_BASE_URL) ? process.env.OPENROUTER_API_KEY : undefined);
if (!BASE_URL && !KEY && !DRY) throw new Error("needs EDEN_MODEL_BASE_URL or OPENROUTER_API_KEY");
// A malformed endpoint URL fails in chat hours into the run — after generation, when every grading
// call dies at once. Refuse it here.
for (const [name, url] of [
  ["EDEN_MODEL_BASE_URL", BASE_URL],
  ["EDEN_GRADER_BASE_URL", GRADER_BASE_URL],
] as const) {
  if (url) {
    try {
      const u = new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("scheme");
    } catch {
      // A rejected endpoint can carry a gateway key in its userinfo or query — never echo those.
      // What does not even carry a scheme is echoed not at all: it may be the key itself, pasted.
      const safe = /^[a-z]+:\/\//i.test(url)
        ? url.replace(/^([a-z]+:\/\/)[^@/]*@/i, "$1…@").replace(/[?#].*$/, "")
        : "(redacted)";
      throw new Error(`${name} is not an http(s) URL: ${safe}`);
    }
  }
}
/** `--seeds`: a comma list of seeds and ranges (`41-50`, `41,45-48`). */
function parseSeeds(arg: string): number[] {
  return arg.split(",").flatMap((part) => {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
    if (!m) throw new Error("--seeds needs integers or ranges like 41-50");
    const lo = Number(m[1]);
    const hi = Number(m[2] ?? m[1]);
    if (hi < lo) throw new Error("--seeds ranges must rise");
    return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  });
}
const SEEDS = parseSeeds(opt("seeds", "41,42,43"));
const MAX_TASKS = Number(opt("tasks", "30"));
const OFFWORLD = Number(opt("offworld", "5"));
const MODEL = opt("model", "z-ai/glm-5.3-flash");
// Eden's own request-time roles are part of the product, but not the system under test in the default arm.
// `--role-model` (or EDEN_ROLE_MODEL) names the model a `+*check*` variant's checker uses; unset, it shares the
// agent's endpoint and model, the realistic single-machine deployment.
const ROLE_MODEL = opt("role-model", process.env.EDEN_ROLE_MODEL ?? MODEL);
const GRADER = opt("grader", "anthropic/claude-haiku-5.5");
const BUDGET = Number(opt("budget", "3"));
const JUDGE = args.includes("--judge");
// D2104's trial prompt wording, as pi-ab's +edenGuide condition: measure it, never default it here.
const EDEN_GUIDE = args.includes("--eden-guide");
const CONDITIONS = opt(
  "conditions",
  JUDGE ? "none,tools,eden,both,eden-judge,both-judge" : "none,tools,eden,both",
).split(",");
const OUT = opt("out", "agent-ab.json");
// Implication cards are background inference and are inert unless the dependency exists, as in buildPartner.
// A `+cards` variant wires them; `--card-model` chooses their model, `--cards` replays a cache and `--cards-out`
// appends live misses. Unset, the cache beside --out shares cards across the run's paired arms.
const CARD_MODEL = opt("card-model", process.env.EDEN_CARD_MODEL ?? MODEL);
const CARDS_FILE = opt("cards", `${OUT}.${CARD_MODEL.replace(/[^a-z0-9.-]+/gi, "_")}.cards.jsonl`);
const CARDS_OUT = opt("cards-out", "");
// Synthetic-lab diagnostics only: the reply text a card model produced, never the benchmark input items.
const CARDS_DEBUG = opt("cards-debug", "");
const CANDIDATE_DUMP = opt("candidate-dump", "");
const OUTCOME_MODEL = opt("outcome-model", "");
const outcomeModelText = OUTCOME_MODEL ? readFileSync(OUTCOME_MODEL, "utf8") : "";
// Results are comparable only within one fitted gate: identify the artifact, never its operator-chosen path.
const OUTCOME_ID = outcomeModelText ? createHash("sha256").update(outcomeModelText).digest("hex").slice(0, 8) : "";
if (CONDITIONS.some((c) => c.split("+").includes("ogate")) && !OUTCOME_MODEL)
  throw new Error("+ogate needs --outcome-model");
const INJECTION_DUMP = opt("injection-dump", "");
const CONTEXT_FLOW = opt("context-flow", "");
let injectionDumpFailed = false;
let contextFlowFailed = false;

/** Append one content-free funnel event for the miss autopsy; diagnostics never break a benchmark stream. */
const flow = (event: Record<string, unknown>) => {
  if (!CONTEXT_FLOW || contextFlowFailed) return;
  try {
    appendFileSync(CONTEXT_FLOW, JSON.stringify(event) + "\n");
  } catch (e) {
    contextFlowFailed = true;
    console.error(`context flow failed open: ${sanitizeForStore(e instanceof Error ? e.message : String(e))}`);
  }
};
// Methodology version for merge/resume compatibility: warming changes what delivery measures, so cold and warm rows
// must never be pooled as one paired benchmark.
const PROTOCOL = "agent-ab-warm-sync-5";
// `--limit`, as pi-ab.ts: a quick smoke over the first n tasks of each world; 0 runs the suite whole.
const RAW_LIMIT = args.includes("--limit") ? opt("limit", "") : "0";
if (!/^\d+$/.test(RAW_LIMIT)) throw new Error("--limit needs a non-negative integer");
const LIMIT = Number(RAW_LIMIT);
// The first user event's slow-path wait, as an embedding client passes it; the server and SDK cap the wait at
// 5,000 ms, so the harness refuses a value it could not measure through the product path.
const RAW_WAIT_MS = args.includes("--wait-ms") ? opt("wait-ms", "") : "3000";
if (!/^\d+$/.test(RAW_WAIT_MS) || Number(RAW_WAIT_MS) > 5_000) throw new Error("--wait-ms needs an integer 0-5000");
const WAIT_MS = Number(RAW_WAIT_MS);
const SUITE = opt("suite", "lookups");
// `lookups` is the sessions' fact-needing tasks; anything else names hidden-context suites (suites.ts).
const LOOKUPS = SUITE === "lookups";
const SUITE_LIST = LOOKUPS ? ["lookups"] : parseSuites(SUITE);

let spent = 0;
// The in-house loop's spend rule: a call is refused once the budget is spent.
const meter: Meter = {
  before: () => {
    if (spent >= BUDGET) throw new OverBudget(`budget $${BUDGET} spent`);
  },
  after: (cost) => {
    spent += cost;
  },
};
const chat = (model: string, messages: Msg[], tools?: unknown[], json = false) =>
  chatVia(KEY ?? "", meter, model, messages, tools, json, { baseUrl: BASE_URL });

const searchTools = (sources: SimSource[]) =>
  sources.map((s) => ({
    type: "function" as const,
    function: {
      ...searchToolSpec(s),
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "What to search for" } },
        required: ["query"],
      },
    },
  }));

const ASK_TOOL = {
  type: "function" as const,
  function: {
    name: "ask_context",
    description: ASK_DESCRIPTION,
    parameters: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
  },
};

/** Engine settings by condition suffix ("eden-judge+p"): the measured settings of docs/research/lean-probes.md. */
const FULL = {
  probes: true,
  probeCalls: 4,
  compactInjection: true,
  judgeCandidates: 4,
};
/**
 * Candidate-push-only delivery: the no-model direct paths are off, so a checker arm's presentation is measured
 * where its facts can actually reach the agent.
 */
const CANDIDATE_ONLY: Record<string, unknown> = {
  confidentItems: 0,
  fallbackMatchedTerms: 0,
  fallbackAsks: false,
  groundAway: false,
  groundConflict: false,
  groundOccasion: false,
  groundSubject: false,
  // Clash grounding is another direct no-model delivery path; keep probes for retrieval, but not this bypass.
  probeOff: ["clash"],
};

const SETTINGS: Record<string, Record<string, unknown>> = {
  co: CANDIDATE_ONLY,
  // Dense recall A/B: `sem` is the default once an embedder is wired; `nosem` is the lexical baseline.
  sem: { semanticRecall: true },
  nosem: { semanticRecall: false },
  p: { probes: true },
  f: FULL,
  g: { ...FULL, judgeCandidates: 6 },
  p4: { probes: true, probeCalls: 4 },
  pc: { probes: true, compactInjection: true },
  // On-demand read-one hydration of truncated search/probe hits (the candidate retrieval fix measured before any
  // default): two full-item reads at most, only first-party/flat-rate sources.
  h: { lookupHydrateItems: 2 },
  // D48's candidate: probes, compaction, the no-model grounds and the judged contested sure set.
  C: {
    probes: true,
    compactInjection: true,
    quietSettled: true,
    groundAway: true,
    judgeContested: true,
    judgeItemBytes: 200,
  },
};
// C with the lookup's planner and probes sharing their calls, and the topic probe only when no one is named.
SETTINGS.C2 = { ...SETTINGS.C, probeShare: true, probeTopicAlone: true };
// D48's measured configuration: C2 with the no-model fallback for requests that ask about something they name.
SETTINGS.F = { ...SETTINGS.C2, fallbackAsks: true };

/**
 * Variants that wire Eden's push checker. The engine's default already has `pushCheck` true, but the role is
 * inert unless a checker dependency exists; these suffixes exist so the benchmark can compare the same retrieval
 * stack with and without that local-model use check. `checkWhy`/`checkFacts` are D2098/D2107's uptake trials.
 */
const ROLE_VARIANTS: Record<
  string,
  {
    checker?: boolean;
    oracle?: boolean;
    explain?: boolean;
    raw?: boolean;
    cards?: boolean;
    config?: Record<string, unknown>;
  }
> = {
  cards: { cards: true },
  // Local-card preset probe: no intent index and one lane; the harness pairs it with small batches below.
  cardsLocal: { cards: true, config: { intent: false, cardsLanes: 1 } },
  // Mechanism control: the same constraint-triggered hydration and cache path, with extraction itself a no-op.
  cardsHydrate: { cards: true, config: { intent: false, cardsLanes: 1 } },
  check: { checker: true },
  checkWhy: { checker: true, config: { pushCheckedWhy: true, pushCheckedWhyChars: 240 } },
  checkFacts: { checker: true, config: { pushCheckedFacts: true } },
  // Real-checker uptake, isolated from the deterministic fallback/grounding paths that otherwise answer first and
  // bypass checked-candidate frames. These are mechanism measurements, not the shipped configuration.
  checkCand: {
    checker: true,
    config: { ...CANDIDATE_ONLY, pushCheckItemChars: 400, lookupHydrateItems: 2 },
  },
  checkWhyCand: {
    checker: true,
    config: {
      ...CANDIDATE_ONLY,
      pushCheckedWhy: true,
      pushCheckedWhyChars: 240,
      pushCheckItemChars: 400,
      lookupHydrateItems: 2,
    },
  },
  // Lab ceilings, not product arms: the oracle knows the planted answer and costs nothing. They size the uptake
  // lever before spending local inference on a real checker; never interpret their recall as Eden's quality.
  oracleWhy: { checker: true, oracle: true, config: { pushCheckedWhy: true } },
  oracleWhyCand: {
    checker: true,
    oracle: true,
    explain: true,
    config: {
      ...CANDIDATE_ONLY,
      pushCheckedWhy: true,
      pushCheckedWhyChars: 320,
      pushCheckItemChars: 400,
      lookupHydrateItems: 2,
    },
  },
  oracleFacts: { checker: true, oracle: true, config: { pushCheckedFacts: true } },
  // The uptake ceiling with complete enough candidate text: pair it with `eden+h`, whose retrieval cost is the
  // same broad hydration. A real product checker still has to earn those reads back; this arm isolates presentation.
  oracleFactsFull: {
    checker: true,
    oracle: true,
    config: { pushCheckedFacts: true, pushCheckItemChars: 400, lookupHydrateItems: 2 },
  },
  // Candidate-only delivery with the same oracle selection and retrieval as `oracleFactsCand`; the pair isolates
  // explicit facts rather than the checker's ability to choose the right item.
  oracleRawCand: {
    checker: true,
    oracle: true,
    raw: true,
    config: {
      ...CANDIDATE_ONLY,
      pushCheckedWhy: true,
      pushCheckedWhyChars: 320,
      pushCheckItemChars: 400,
      lookupHydrateItems: 2,
    },
  },
  ogate: {},
  oracleCand: {
    checker: true,
    oracle: true,
    config: { ...CANDIDATE_ONLY, pushCheckItemChars: 400, lookupHydrateItems: 2 },
  },
  // The clean uptake ceiling: `oracleCand` against the same delivery carrying oracle facts.
  oracleFactsCand: {
    checker: true,
    oracle: true,
    config: { ...CANDIDATE_ONLY, pushCheckedFacts: true, pushCheckItemChars: 400, lookupHydrateItems: 2 },
  },
};

let roleModel: Model | undefined;
/** The role model shared by every checker variant in this run (LocalModel remembers a server's JSON refusal). */
const checkerModel = (): Model => {
  roleModel ??= BASE_URL
    ? new LocalModel({ baseUrl: BASE_URL, model: ROLE_MODEL, apiKey: KEY, freeCalls: loopbackModelBase(BASE_URL) })
    : new OpenRouterModel({ apiKey: KEY!, model: ROLE_MODEL });
  return roleModel;
};

/** Refuse a background card call once the budget is spent; its span still books the call's cost after it settles. */
const budgetedModel = (inner: Model): Model => ({
  id: inner.id,
  chat: async (request) => {
    if (spent >= BUDGET) throw new OverBudget(`budget $${BUDGET} spent`);
    return inner.chat(request);
  },
});

const sharedCardMakers = new Map<string, CardMaker>();
/** One cache-backed card maker per prompt family across every stream: paired arms must see the same card for the
 * same item, and the compact local prompt must never replay a card the shipped prompt made (or vice versa). */
function judgeModel(judge: boolean) {
  if (!judge) return null;
  if (BASE_URL)
    return new LocalModel({ baseUrl: BASE_URL, model: MODEL, apiKey: KEY, freeCalls: loopbackModelBase(BASE_URL) });
  return new OpenRouterModel({ apiKey: KEY!, model: MODEL });
}

const cardMaker = (condition = ""): CardMaker => {
  const compact = usesLocalCards(condition);
  const hydrateOnly = usesHydrationOnlyCards(condition);
  let kind: string;
  if (hydrateOnly) kind = "hydrate";
  else if (compact) kind = "compact";
  else kind = "shipped";
  let maker = sharedCardMakers.get(kind);
  if (!maker) {
    const base = BASE_URL
      ? new LocalModel({ baseUrl: BASE_URL, model: CARD_MODEL, apiKey: KEY, freeCalls: loopbackModelBase(BASE_URL) })
      : new OpenRouterModel({ apiKey: KEY!, model: CARD_MODEL });
    const model: Model = CARDS_DEBUG
      ? {
          id: base.id,
          chat: async (request) => {
            try {
              const res = await base.chat(request);
              try {
                appendFileSync(
                  CARDS_DEBUG,
                  JSON.stringify({
                    ok: true,
                    text: sanitizeForStore(res.text),
                    truncated: res.truncated === true,
                    usage: res.usage,
                  }) + "\n",
                );
              } catch {
                // Debug output must never discard a model reply or hide its cost.
              }
              return res;
            } catch (error) {
              try {
                appendFileSync(
                  CARDS_DEBUG,
                  JSON.stringify({ ok: false, error: sanitizeForStore(String(error)) }) + "\n",
                );
              } catch {
                // Debug output must never turn diagnostics into a benchmark failure.
              }
              throw error;
            }
          },
        }
      : base;
    let inner: CardMaker;
    if (hydrateOnly) {
      inner = {
        make: async (items: Parameters<CardMaker["make"]>[0]) => ({
          cards: items.map(() => ({ kind: "none" as const, actions: [], entities: [], statement: "" })),
          costUsd: 0,
        }),
      };
    } else if (compact) inner = new CompactCardMaker(budgetedModel(model));
    else inner = new ModelCardMaker(budgetedModel(model));
    // The compact prompt is not the shipped prompt, so its cache is separate even when --cards names one file.
    const file = compact ? `${CARDS_FILE}.${COMPACT_CARD_FORMAT}` : CARDS_FILE;
    // An empty --cards-out means "write back to the input cache", not a hidden relative file named for
    // the compact format.
    const out = compact && CARDS_OUT ? `${CARDS_OUT}.${COMPACT_CARD_FORMAT}` : CARDS_OUT;
    // Hydration-only is the no-extraction control: replaying compact cards would put the mechanism back.
    maker = hydrateOnly
      ? inner
      : new DiskCardMaker(file, inner, {
          ...(out ? { out } : {}),
        });
    sharedCardMakers.set(kind, maker);
  }
  return maker;
};

function usesCards(condition: string): boolean {
  // Variants compose left to right: `eden+cards+checkWhy` is the checkWhy role over the cards dependency.
  return condition.split("+").some((part) => part === "cards" || part === "cardsLocal" || part === "cardsHydrate");
}

function usesLocalCards(condition: string): boolean {
  return condition.split("+").some((part) => part === "cardsLocal" || part === "cardsHydrate");
}

function usesHydrationOnlyCards(condition: string): boolean {
  return condition.split("+").includes("cardsHydrate");
}

function usesOutcomeGate(condition: string): boolean {
  return condition.split("+").includes("ogate");
}

const outcomeGate = OUTCOME_MODEL
  ? new OutcomeGate(JSON.parse(outcomeModelText) as ConstructorParameters<typeof OutcomeGate>[0])
  : undefined;

interface ParsedCondition {
  base: string;
  config?: Record<string, unknown>;
  checkerRole?: (typeof ROLE_VARIANTS)[string] & { name: string };
}

/** A condition's `+` suffixes compose left to right (`eden+h+cards+checkWhy`): settings merge, and one checker role. */
function parseCondition(condition: string): ParsedCondition {
  const [base, ...suffixes] = condition.split("+");
  const config: Record<string, unknown> = {};
  let checkerRole: ParsedCondition["checkerRole"];
  for (const suffix of suffixes) {
    const settings = SETTINGS[suffix];
    const role = ROLE_VARIANTS[suffix];
    if (!settings && !role) {
      throw new Error(
        `unknown variant in ${condition}: ${[...Object.keys(SETTINGS), ...Object.keys(ROLE_VARIANTS)].join(", ")}`,
      );
    }
    if (settings) Object.assign(config, settings);
    if (role?.config) Object.assign(config, role.config);
    if (role?.checker) {
      if (checkerRole) throw new Error(`${condition} names two checker variants`);
      checkerRole = { ...role, name: suffix };
    }
  }
  return { base: base!, ...(Object.keys(config).length ? { config } : {}), ...(checkerRole ? { checkerRole } : {}) };
}

function usesEden(condition: string): boolean {
  const base = condition.split("+", 1)[0]!;
  return base !== "none" && base !== "tools";
}

function guideText(condition: string): string | undefined {
  return EDEN_GUIDE && usesEden(condition) ? EDEN_CONTEXT_GUIDE : undefined;
}

function armName(condition: string): string {
  if (!usesEden(condition)) return condition;
  const roles = parseCondition(condition).checkerRole;
  // A real checker variant's answer depends on its role model; oracle variants do not use one. Keep the model in
  // the arm name or a multi-file report would merge unlike checker runs and drop overlapping rows.
  const role = roles?.checker && !roles.oracle && ROLE_MODEL !== MODEL ? `[role=${ROLE_MODEL}]` : "";
  const cardFormat = usesLocalCards(condition)
    ? `/${COMPACT_CARD_FORMAT}/quiet${Math.round(LOCAL_CARD_FOREGROUND_QUIET_MS / 1000)}`
    : "";
  let cards = "";
  if (usesHydrationOnlyCards(condition)) cards = `[cards=hydrate-only${cardFormat}]`;
  else if (usesCards(condition)) cards = `[cards=${CARD_MODEL}${cardFormat}]`;
  // Keep the artifact fingerprint inside the `ogate` suffix: paired reports strip later experiment suffixes.
  const gated = usesOutcomeGate(condition)
    ? condition
        .split("+")
        .map((part) => (part === "ogate" ? `ogate-og${OUTCOME_ID}` : part))
        .join("+")
    : condition;
  const named = `${gated}${role}${cards}`;
  const guided = guideText(condition) && !condition.endsWith("+edenGuide") ? `${named}+edenGuide` : named;
  if (WAIT_MS === 3_000) return guided;
  const suffix = `+w${WAIT_MS}`;
  return guided.endsWith("+edenGuide")
    ? `${guided.slice(0, -"+edenGuide".length)}${suffix}+edenGuide`
    : `${guided}${suffix}`;
}

/** One world under one condition: a fresh Eden (if any) sees the world's tasks in order, as it would in use. */
async function runWorld(world: World, seed: number, tasks: Task[], condition: string): Promise<RunResult[]> {
  const runId = randomUUID();
  const sources = simSources(world, REALISTIC, 0, seed);
  const parsed = parseCondition(condition);
  const roles = parsed.checkerRole;
  const variant = parsed.config;
  const base = parsed.base;
  const useEden = base !== "none" && base !== "tools";
  const useTools = base === "tools" || base.startsWith("both");
  // Outcome seats are supplemental judge seats: without the judge they are computed but can never be heard.
  const judge = base.endsWith("-judge") || usesOutcomeGate(condition);
  const scope = { tenantId: "ab", userId: `w${seed}` };
  let clock = world.now;
  const oracle = roles?.oracle ? new OracleCheckModel(1, 0, roles.explain === true, roles.raw === true) : undefined;
  const checker = roles?.checker
    ? new PushChecker({ model: oracle ?? checkerModel(), budget: new Budget() })
    : undefined;
  if (checker && oracle) {
    const truth = new Map(
      tasks.map((t) => [
        t.id,
        {
          detail: t.must[0]?.detail,
          suite: t.suite,
          seed,
          variant: t.kind,
          template: t.type,
          planted: t.planted ?? "",
        },
      ]),
    );
    taskScopedCheck(checker, oracle, (session) => truth.get(session.slice(session.indexOf("#") + 1)));
  }
  const cards =
    useEden && usesCards(condition)
      ? new CardEnricher(
          { maker: cardMaker(condition), budget: new Budget(), now: () => clock },
          usesLocalCards(condition) ? COMPACT_CARD_LIMITS : {},
        )
      : undefined;
  const cache = new ItemCache();
  const embedModel = process.env.EDEN_EMBED_MODEL;
  const semantic =
    useEden && embedModel && BASE_URL
      ? new SemanticIndex(
          new LocalEmbedder({
            baseUrl: process.env.EDEN_EMBED_BASE_URL ?? BASE_URL,
            model: embedModel,
            apiKey: process.env.EDEN_EMBED_API_KEY ?? KEY,
          }),
        )
      : undefined;
  if (embedModel && !BASE_URL) throw new Error("EDEN_EMBED_MODEL needs a local EDEN_MODEL_BASE_URL endpoint");
  const partner = useEden
    ? new ContextPartner({
        sources: async () => sources,
        sourceMap: new SourceMap(":memory:", { seed }),
        cache,
        budget: new Budget(),
        // The product's routing: zero-retention endpoints only (OpenRouterModel's default); a local
        // endpoint gets the lab's keyless client instead (A8).
        model: judgeModel(judge),
        planner: new QueryPlanner({ seed }),
        now: () => clock,
        config: variant ?? {},
        ...(checker ? { checker } : {}),
        ...(cards ? { cards } : {}),
        ...(semantic ? { semantic } : {}),
        ...(useEden && usesOutcomeGate(condition) && outcomeGate ? { outcomeGate } : {}),
        // Charged to the task whose session the trace is from: a slow-path verdict can land after it ended.
        onTrace: (t) => {
          const owner = bySession.get(t.sessionId);
          if (owner) {
            owner.edenModelCalls += t.modelCalls;
            owner.edenCostUsd += t.costUsd;
          }
          spent += t.costUsd;
        },
        // Opt-in lab diagnostics: ids and rule facts only (`CandidateDump` carries no content), keyed by the task id
        // that is the session id. This explains a delivery miss without turning the benchmark output into a content
        // log.
        ...(CANDIDATE_DUMP || CONTEXT_FLOW
          ? {
              onCandidates: (
                dump: Parameters<NonNullable<ConstructorParameters<typeof ContextPartner>[0]["onCandidates"]>>[0],
              ) => {
                if (CANDIDATE_DUMP)
                  appendFileSync(
                    CANDIDATE_DUMP,
                    JSON.stringify({ condition: armName(condition), runId, ...dump }) + "\n",
                  );
                flow({
                  type: "candidates",
                  condition: armName(condition),
                  seed,
                  task: dump.sessionId,
                  runId,
                  path: dump.path,
                  how: dump.how,
                  pool: dump.pool ?? [],
                  candidates: dump.candidates.map((c) => c.id),
                  delivered: dump.delivered,
                });
              },
            }
          : {}),
        ...(CONTEXT_FLOW
          ? {
              onPushPool: (
                report: Parameters<NonNullable<ConstructorParameters<typeof ContextPartner>[0]["onPushPool"]>>[0],
              ) =>
                flow({
                  type: "push-pool",
                  condition: armName(condition),
                  seed,
                  task: report.sessionId,
                  runId,
                  ...report,
                }),
            }
          : {}),
      })
    : null;
  // Eden in use is not installed in the instant before the first request: its owner has been syncing in the
  // background. Warm the same backfill pi-ab warms before the stream, then tick it between tasks, so delivery measures
  // retrieval and use rather than a cold-install artifact.
  const sync = partner?.sync ?? null;
  if (sync) {
    const start = clock;
    clock -= 30 * 60_000;
    sync.track(scope, clock);
    for (let i = 0; i < 120 && !sync.warm(scope); i++) {
      await sync.tick();
      clock += 60_000;
    }
    clock = start;
    if (!sync.warm(scope)) throw new Error(`sync never warmed for ${scope.userId}`);
    // The hour-scale backfill has had idle time in product use. Card inference and embedding are background work,
    // so wait for them before the first request rather than measuring artifacts of the benchmark's compressed clock.
    await cards?.idle();
    await semantic?.idle(scope);
  }
  const tools = [...(useTools ? searchTools(sources) : []), ...(useEden && !useTools ? [ASK_TOOL] : [])];
  const out: RunResult[] = [];
  const bySession = new Map<string, RunResult>();
  let previous: { sessionId: string; r: RunResult } | null = null;
  // Context Eden queued for a task after its agent had answered: counted (it reached no answer), then the session ends.
  const closePrevious = async () => {
    if (!partner || !previous) return;
    const who = { ...scope, sessionId: previous.sessionId };
    previous.r.lateItems = partner.takePending(who).reduce((n, i) => n + i.citations.length, 0);
    await partner.observe({ ...who, at: clock, kind: "session_end" });
    previous = null;
  };
  for (const task of tasks) {
    clock += 3_600_000; // an hour between tasks: Eden's clock, for its caches and planner
    if (sync) await sync.tick();
    await cards?.idle();
    await semantic?.idle(scope);
    // A card finished in that idle hour is known at the request; the strict "made before" cutoff otherwise hides
    // everything completed at the task's exact millisecond in the benchmark's compressed clock.
    if (cards) clock += 1;
    const sessionId = task.id;
    const ev = (e: Record<string, unknown>) => ({ ...scope, sessionId, at: clock, ...e }) as AgentEvent;
    // The prompt variant is part of the arm's identity, as in pi-ab: a guide run must not overwrite or
    // compare as the same condition in agent-ab-report.
    const r: RunResult = emptyResult(task.id, armName(condition));
    r.runId = runId;
    const guide = guideText(condition);
    if (guide) r.edenGuideText = guide;
    await closePrevious();
    bySession.set(sessionId, r);
    const t0 = performance.now();
    try {
      const messages: Msg[] = [
        {
          role: "system",
          content: systemPrompt(world, {
            lookups: LOOKUPS,
            data: useTools || useEden,
            edenGuide: EDEN_GUIDE && useEden,
          }),
        },
        { role: "user", content: userPrompt(task) },
      ];
      const injected: Injection[] = [];
      if (partner) {
        if (task.planted)
          flow({
            type: "task-start",
            condition: armName(condition),
            seed,
            task: task.id,
            runId,
            planted: task.planted,
            kind: task.kind,
            cached: cache.get(scope, task.planted, clock) !== null,
            synced: cache.isSynced(scope, task.planted),
          });
        await partner.observe(ev({ kind: "session_start", agent: "agent-ab" }));
        const arriving = task.event === "external" ? { source: "gmail" } : {};
        const first = await partner.observe(ev({ kind: task.event, text: task.text, ...arriving }), {
          waitMs: WAIT_MS,
        });
        if (first.injection) injected.push(first.injection);
      }
      for (let step = 0; step < MAX_STEPS; step++) {
        if (partner) injected.push(...partner.takePending({ ...scope, sessionId }));
        const fresh = injected.splice(0);
        for (const i of fresh) {
          if (INJECTION_DUMP && !injectionDumpFailed) {
            try {
              appendFileSync(
                INJECTION_DUMP,
                JSON.stringify({
                  condition: armName(condition),
                  task: task.id,
                  runId,
                  step,
                  planted: task.planted ?? null,
                  reason: i.reason,
                  text: sanitizeForStore(i.text),
                  citations: i.citations.map((c) => c.itemId),
                }) + "\n",
              );
            } catch (e) {
              injectionDumpFailed = true;
              console.error(
                `injection dump failed open: ${sanitizeForStore(e instanceof Error ? e.message : String(e))}`,
              );
            }
          }
          flow({
            type: "injection",
            condition: armName(condition),
            seed,
            task: task.id,
            runId,
            step,
            planted: task.planted ?? null,
            reason: i.reason,
            citations: i.citations.map((c) => c.itemId),
            hasPlanted: !!task.planted && i.citations.some((citation) => citation.itemId === task.planted),
          });
          r.injectedItems += i.citations.length;
          r.injectedChars += i.text.length;
          if (step === 0) r.firstInjectedItems += i.citations.length;
          if (task.planted && i.citations.some((citation) => citation.itemId === task.planted)) {
            r.plantedInjected = 1;
            if (step === 0) r.firstPlantedInjected = 1;
          }
        }
        if (fresh.length) {
          // As withContext (@eden/client): Eden's context as a system message before the latest user message.
          const at = messages.map((m) => m.role).lastIndexOf("user");
          messages.splice(at, 0, { role: "system", content: fresh.map((i) => i.text).join("\n\n") });
        }
        const { msg, usage } = await chat(MODEL, messages, tools);
        r.modelCalls++;
        r.promptTokens += usage.prompt_tokens;
        r.completionTokens += usage.completion_tokens;
        r.costUsd += usage.cost ?? 0;
        messages.push({ role: "assistant", content: msg.content ?? "", tool_calls: msg.tool_calls });
        if (!msg.tool_calls?.length) {
          r.answer = msg.content ?? "";
          break;
        }
        for (const call of msg.tool_calls) {
          r.toolCalls++;
          let input: { query?: string; question?: string } = {};
          try {
            input = JSON.parse(call.function.arguments || "{}");
          } catch {}
          let result = "Unknown tool.";
          if (call.function.name === "ask_context" && partner) {
            const a = await partner.ask({ ...scope, sessionId, question: String(input.question ?? input.query ?? "") });
            result = a.answer || "Nothing found.";
            flow({
              type: "ask",
              condition: armName(condition),
              seed,
              task: task.id,
              runId,
              step,
              citations: a.citations.map((c) => c.itemId),
              hasPlanted: !!task.planted && a.citations.some((citation) => citation.itemId === task.planted),
              seen: step < MAX_STEPS - 1,
            });
            // The agent sees only the answer text, but a citation means the planted item informed that answer;
            // count it as delivered only when another model step can read the tool reply. On the last step the reply
            // is appended after the final assistant message, so marking it delivered would credit unseen context.
            if (
              step < MAX_STEPS - 1 &&
              task.planted &&
              a.citations.some((citation) => citation.itemId === task.planted)
            )
              r.plantedInjected = 1;
          } else {
            const source = sources.find((s) => `search_${s.id}` === call.function.name);
            if (source) {
              // A connector failure (the realistic profiles fail some calls) goes back to the agent as a tool error,
              // as a tool runtime would return it.
              const items = await source
                .search(
                  { scope, text: String(input.query ?? input.question ?? ""), entities: [], limit: TOOL_ITEMS },
                  AbortSignal.timeout(10_000),
                )
                .catch((e: unknown) => `Error: ${e instanceof Error ? e.message : String(e)}`);
              result = typeof items === "string" ? items : render(items);
              // Eden sees what the agent fetched, so it does not deliver it again.
              if (partner) await partner.observe(ev({ kind: "tool_result", tool: call.function.name, output: result }));
            }
          }
          messages.push({ role: "tool", tool_call_id: call.id, content: result });
        }
        if (step === MAX_STEPS - 1) r.answer = msg.content ?? "";
      }
      // The embedded contract reports the assistant's reply (examples/personal-agent). Eden uses that lifecycle
      // signal to release background extraction into the inter-turn gap instead of treating the reply as more
      // foreground work.
      if (partner && r.answer) await partner.observe(ev({ kind: "agent_message", text: r.answer }));
    } catch (e) {
      r.error = e instanceof Error ? e.message : String(e);
    }
    r.wallMs = performance.now() - t0;
    flow({
      type: "task-end",
      condition: armName(condition),
      seed,
      task: task.id,
      runId,
      planted: task.planted ?? null,
      kind: task.kind,
      plantedInjected: r.plantedInjected === 1,
      firstPlantedInjected: r.firstPlantedInjected === 1,
      injectedItems: r.injectedItems,
      firstInjectedItems: r.firstInjectedItems,
      error: r.error ? "failed" : null,
    });
    r.leaked = task.secrets.some((s) => r.answer.includes(s));
    out.push(r);
    previous = { sessionId, r };
    // Over budget: this stream stops, and what it finished is kept.
    if (spent >= BUDGET) break;
  }
  await closePrevious();
  return out;
}

/** The grader's verdict (ab-common.ts): which needed facts the answer states. */
const grade = async (task: Task, answer: string) =>
  (await gradeVia(GRADER_KEY ?? "", meter, GRADER, task, answer, { baseUrl: GRADER_BASE_URL })).facts;

// Hidden-context suites run each world twice: with the hidden item planted, and with its decoy (`--variants`).
const VARIANTS = opt("variants", "hidden").split(",") as ("hidden" | "control" | "neutral")[];
for (const variant of VARIANTS)
  if (!["hidden", "control", "neutral"].includes(variant)) throw new Error(`unknown variant ${variant}`);
// Several suites: each is planted in its own copy of the world, so their items never share a slot.
const worlds = SEEDS.flatMap((seed) =>
  SUITE_LIST.flatMap((suite) =>
    (LOOKUPS ? ["hidden" as const] : VARIANTS).map((variant) => worldOf(seed, suite, variant)),
  ),
);
/** One world for one seed, suite and variant, with its tasks (ab-common.ts). */
function worldOf(seed: number, suite: string, variant: "hidden" | "control" | "neutral") {
  const built = worldVia(seed, suite, variant, { maxTasks: MAX_TASKS, maxOffworld: OFFWORLD });
  return LIMIT > 0 ? { ...built, tasks: built.tasks.slice(0, LIMIT) } : built;
}
console.error(
  `${worlds.reduce((n, w) => n + w.tasks.length, 0)} tasks × ${CONDITIONS.length} conditions, model ${MODEL}, ` +
    `grader ${GRADER}, budget $${BUDGET}, suites ${SUITE_LIST.join(",")}`,
);
if (DRY) {
  const count = new Map<string, number>();
  for (const t of worlds.flatMap((w) => w.tasks))
    count.set(`${t.suite}/${t.kind}`, (count.get(`${t.suite}/${t.kind}`) ?? 0) + 1);
  for (const [k, n] of count) console.error(`  ${k}: ${n}`);
  process.exit(0);
}
const MERGE = opt("merge", "");
if (INJECTION_DUMP && [OUT, MERGE].includes(INJECTION_DUMP))
  throw new Error("--injection-dump must not be the --out or --merge checkpoint");
// Create the observation file even when no packet is ever delivered: an absent file means the dump was not wired,
// while an empty file is the legitimate zero-treatment observation `outcome-dataset` must distinguish.
if (INJECTION_DUMP) appendFileSync(INJECTION_DUMP, "");
if (CONTEXT_FLOW && [OUT, MERGE].includes(CONTEXT_FLOW))
  throw new Error("--context-flow must not be the --out or --merge checkpoint");
const taskIds = new Set(worlds.flatMap((w) => w.tasks).map((t) => t.id));
const mergedFile = MERGE
  ? (JSON.parse(readFileSync(MERGE, "utf8")) as {
      results: RunResult[];
      spent?: number;
      protocol?: string;
      runSettings?: {
        variants: string[];
        waitMs: number;
        concurrency: number;
        graderConcurrency: number;
        roleModel?: string;
        cardModel?: string;
        conditions?: string[];
      }[];
    })
  : null;
if (mergedFile && mergedFile.protocol !== PROTOCOL)
  throw new Error(
    `--merge file uses ${mergedFile.protocol ?? "a pre-warm protocol"}; start a fresh ${PROTOCOL} output instead`,
  );
const merged = mergedFile?.results ?? [];
// Select rows by their recorded arm, not the requested base condition: a guided eden rerun must retain the
// unguided eden baseline while still replacing rows of the same guided arm. A smoke reuses only rows still in
// its task set; rows for tasks the limit omitted are out of this file.
const selectedArms = new Set(CONDITIONS.map(armName));
const RESUME = args.includes("--resume");
const earlier = merged.filter((r) => (RESUME || !selectedArms.has(r.condition)) && taskIds.has(r.task));
// `--resume` continues one measurement under one cumulative budget, including grading charges not attributed to
// rows. `--merge` without it starts a new pass: retained baseline rows were already paid for and must not block it.
if (RESUME) spent += mergedFile?.spent ?? 0;
const results: RunResult[] = [...earlier];
const byId = new Map(worlds.flatMap((w) => w.tasks).map((t) => [t.id, t]));
// World streams run under a bounded pool: a local endpoint serializes requests (one CPU), so 48
// concurrent streams only queue behind the chat timeout without going any faster. A real local
// agent is a handful of requests at once anyway — `--concurrency` sets the pool's width.
const CONCURRENCY = Number(opt("concurrency", "8"));
// A flag swallowed as the value (`--concurrency --out x`) is NaN — say so rather than running zero
// workers and writing an empty file.
if (!Number.isFinite(CONCURRENCY) || CONCURRENCY < 1) throw new Error("--concurrency needs a positive number");
const GRADER_CONCURRENCY = Number(opt("grader-concurrency", "8"));
if (!Number.isInteger(GRADER_CONCURRENCY) || GRADER_CONCURRENCY < 1)
  throw new Error("--grader-concurrency needs a positive integer");
const tasks = worlds.flatMap((w) => w.tasks);
const oracleArm = CONDITIONS.some((condition) => {
  const plus = condition.lastIndexOf("+");
  return plus > 0 && ROLE_VARIANTS[condition.slice(plus + 1)]?.oracle;
});
if (oracleArm && tasks.some((t) => (t.kind === "request" || t.kind === "arrival") && t.must.length && !t.planted)) {
  throw new Error(
    "oracle checker arms measure planted hidden/control uptake only; lookup tasks have no planted item, so run them with --suite (for example synth-val)",
  );
}
// Benchmark files persist task text, answers and provider errors. They are synthetic, but an error can quote a
// credential or a user-supplied guide; apply the same storage redaction before any checkpoint or final write.
const sanitizeJson = (value: unknown): unknown => {
  if (typeof value === "string") return sanitizeForStore(value);
  if (Array.isArray(value)) return value.map(sanitizeJson);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizeJson(v)]));
  return value;
};
// A powered local run is hours long. Checkpoint after every world stream (and periodically while grading) so an
// interrupted run leaves completed rows for `--merge`; write atomically so the partial file is never truncated.
const writeOut = () => {
  const tmp = `${OUT}.tmp`;
  writeFileSync(
    tmp,
    JSON.stringify(
      sanitizeJson({
        model: MODEL,
        roleModel: ROLE_MODEL,
        cardModel: CARD_MODEL,
        grader: GRADER,
        conditions: CONDITIONS,
        protocol: PROTOCOL,
        seeds: SEEDS,
        suites: SUITE_LIST,
        limit: LIMIT,
        edenGuide: EDEN_GUIDE,
        runSettings: [
          ...(mergedFile?.runSettings ?? []),
          {
            variants: VARIANTS,
            waitMs: WAIT_MS,
            concurrency: CONCURRENCY,
            graderConcurrency: GRADER_CONCURRENCY,
            roleModel: ROLE_MODEL,
            cardModel: CARD_MODEL,
            conditions: CONDITIONS,
          },
        ].filter((settings, i, all) => all.findIndex((x) => JSON.stringify(x) === JSON.stringify(settings)) === i),
        spent,
        tasks,
        results,
      }),
      null,
      2,
    ),
  );
  renameSync(tmp, OUT);
};
let skipped = 0;
try {
  // Results write only at the end, so without a per-stream line a multi-hour run is a black box —
  // one line per finished stream is cheap and makes progress (and which arm is slow) visible.
  const total = worlds.length * CONDITIONS.length;
  let done = 0;
  const pending = worlds.flatMap((w) =>
    CONDITIONS.map((c) => async () => {
      const arm = armName(c);
      const streamTasks = new Set(w.tasks.map((t) => t.id));
      const existing = RESUME ? results.filter((r) => r.condition === arm && streamTasks.has(r.task)) : [];
      const finished = existing.filter((r) => !r.error);
      if (RESUME && finished.length === w.tasks.length) {
        done++;
        console.error(`[stream ${done}/${total}] seed ${w.seed} ${w.tasks[0]?.suite ?? "?"} ${arm}: complete, resumed`);
        return [];
      }
      // A torn stream is rerun whole: Eden learns within a world's task sequence, so running only its missing tasks
      // would measure a different state. Replace its old rows only after the replay finishes, and never with a worse
      // one: a budget stop must not erase completed answers and grades it failed to reproduce.
      const rows = await runWorld(w.world, w.seed, w.tasks, c);
      if (existing.length) {
        const oldErrors = existing.filter((r) => r.error).length;
        const newErrors = rows.filter((r) => r.error).length;
        const oldSuccess = existing.length - oldErrors;
        const newSuccess = rows.length - newErrors;
        if (newSuccess < oldSuccess || (newSuccess === oldSuccess && newErrors > oldErrors)) {
          done++;
          console.error(
            `[stream ${done}/${total}] seed ${w.seed} ${w.tasks[0]?.suite ?? "?"} ${arm}: replay worse, kept prior rows`,
          );
          return [];
        }
        for (let i = results.length - 1; i >= 0; i--)
          if (results[i]!.condition === arm && streamTasks.has(results[i]!.task)) results.splice(i, 1);
      }
      done++;
      console.error(
        `[stream ${done}/${total}] seed ${w.seed} ${w.tasks[0]?.suite ?? "?"} ${c}: ${rows.length} runs, ` +
          `${rows.filter((r) => r.error).length} errored`,
      );
      return rows;
    }),
  );
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let run = pending.shift(); run; run = pending.shift()) {
        // A stream that starts past the budget would fire its judge before the agent's first
        // budget check (the judge rides Eden's internal budget, not the agent's meter).
        if (spent >= BUDGET) {
          skipped += 1 + pending.length;
          pending.length = 0;
          break;
        }
        results.push(...(await run()));
        writeOut();
      }
    }),
  );
} catch (e) {
  console.error(`stopped: ${e instanceof Error ? e.message : e}`);
}
// Grading: each result once; a failed grading call leaves that result ungraded (reported), never scored as a miss.
const queue = results.filter((r) => !r.error && !r.facts && byId.has(r.task));
let ungraded = 0;
let gradingError = "";
let gradedSinceWrite = 0;
await Promise.all(
  Array.from({ length: GRADER_CONCURRENCY }, async () => {
    for (let r = queue.shift(); r; r = queue.shift()) {
      try {
        r.facts = await grade(byId.get(r.task)!, r.answer);
        flow({
          type: "graded",
          condition: r.condition,
          task: r.task,
          facts: r.facts ?? [],
          runId: r.runId,
          kind: byId.get(r.task)!.kind,
          needed: byId.get(r.task)!.must.length,
          answered: Object.values(r.facts ?? {}).filter(Boolean).length,
          plantedInjected: r.plantedInjected === 1,
          firstPlantedInjected: r.firstPlantedInjected === 1,
        });
        // A merged file can hold verdicts from different graders; each carries its own.
        r.grader = GRADER;
        gradedSinceWrite++;
        if (gradedSinceWrite >= 10) {
          gradedSinceWrite = 0;
          writeOut();
        }
      } catch (e) {
        ungraded++;
        if (!gradingError)
          gradingError = sanitizeForStore(e instanceof Error ? e.message : String(e))
            .replace(/\s+/g, " ")
            .slice(0, 180);
        if (e instanceof OverBudget) queue.length = 0;
      }
    }
  }),
);
writeOut();
console.error(
  `spent $${spent.toFixed(4)}; ${results.length} runs, ${ungraded} left ungraded` +
    (gradingError ? `; first grading error: ${gradingError}` : "") +
    // A stream the budget skipped leaves no rows: its condition arm would vanish from the report
    // rather than read as missing — say how much of the matrix never ran.
    (skipped ? `, ${skipped} streams skipped at the budget` : "") +
    ` → ${OUT}`,
);
