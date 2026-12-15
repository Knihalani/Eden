/**
 * The partner's verdict slice (R3, D2021): everything between "an item exists" and "it is worth showing".
 * `PartnerVerdict extends PartnerCheck` — the class chain is
 * `ContextPartner extends PartnerAsk extends PartnerVerdict extends PartnerCheck extends PartnerDelivery extends
 * PartnerCore` (the ask itself lives one step up, in `partner-ask.ts`, D2023).
 *
 * Two request paths share this machinery, which is why it sits below both rather than in either:
 *
 * - the push path (observe → pushGate/checkPush): the gate, the sheet of candidates, the behind-status queue and
 *   the plan-conflict alert, ending in `deliverChecked` / `enqueueCards`;
 * - the ask path (`ask` → `readAsk` in `partner-ask.ts`): anchor expansion, the rare-term and card finds, live
 *   source search (`engageSources`, `probe`, `consequence`), then `charge`/`settle` accounting.
 *
 * Both end at `verdict` — the grounded judgement (`frame`, `factsOf`, `contradicts`, `confident`, `carry`, `acts`,
 * `conflicts`, `companions` and friends) that decides what a packet may claim. Nothing here calls back into the
 * observe/session shell above it; what it needs of the partner's own state lives on `PartnerCheck` and below.
 */
import { createHash } from "node:crypto";
import type { SourceMap } from "@eden/graph";
import type { Budget, CrossEncoder, Model, Reservation } from "@eden/llm";
import {
  MAX_QUESTION_CHARS,
  scopeKey,
  type AskResponse,
  type ContextItem,
  type Injection,
  type InjectionMode,
  type Scope,
} from "@eden/protocol";
import { sanitizeForStore } from "@eden/redact";
import { capOldest, escapeRegExp, reinsert, type WorkerPool } from "@eden/primitives";
import { memoryStatementKey } from "./memory";
import {
  PlanError,
  PlannedSource,
  type CountedPlanCalls,
  type FanoutOutcome,
  reachedSource,
  sharedKey,
  type SharedCalls,
  type QueryPlanner,
  type SearchQuery,
  type Source,
  type SourceResolver,
} from "@eden/sources";
import { nearDuplicate, sanitizedId, type CacheHit, type ItemCache, type Sketch } from "./cache";
import type { EngineConfig } from "./config";
import { assess, frameOf, namesRef, unmeasuredLimit, type Frame, type Verdict } from "./conflict";
import {
  cardHydrationRank,
  cardKey,
  cardNames,
  cardVerdict,
  CLEARED_STATES,
  couldClear,
  requestActions,
  type Card,
  type CardEnricher,
  type CardNames,
} from "./cards";
import type { MemoryFact } from "./memory";
import { glossOf } from "./gloss";
import { intentCut, intentReach, intentTerms, keepIntents, stemWord } from "./intent";
import type { SemanticIndex } from "./semantic";
import type { OutcomeGate } from "./outcome-gate";
import {
  READER_MAX_ITEMS,
  readerFocus,
  readerItem,
  type AskReader,
  type ReaderRead,
  type ReaderKind,
  type ReaderVerdict,
} from "./reader";
import {
  CHECK_MAX_ITEMS,
  checkKey,
  itemMark,
  SHEET_MAX_CARDS,
  sheetText,
  type PushCheckRead,
  type PushChecker,
  type SheetCard,
} from "./push-check";
import { type RerankerWeights } from "./tiny-reranker";
import { actionClass, classTies, matchesClass, type ActionClass } from "./consequence";
import { sourcePriors } from "./source-prior";
import type { Evidence } from "./source-yield";
import { type ProbeKind } from "./economy";
import { judgeMessages, parseJudge } from "./judge";
import {
  CONTACT_ASK,
  dayOf,
  namesParticipant,
  participantWords,
  startDay,
  startMs,
  timeWindow,
  titleNames,
  RANGE_MAX_DAYS,
} from "./grounding";
import {
  absenceSpan,
  ASKS_OWN,
  ASKS_WHO,
  cleanEntities,
  daysNamed,
  endMinutes,
  isAction,
  isImperative,
  MORE_VERBS,
  LEADING,
  isScheduling,
  isSubject,
  mentionsAny,
  mentionWords,
  orgsOf,
  overlaps,
  requestedSpan,
  rolesOf,
  startMinutes,
  textMinutes,
  topicOf,
} from "./probes";
import { type TurnGate } from "./turn-gate";
import type { Facts } from "./decide";
import { type LedgerEntry } from "./ledger";
import { PartnerCheck } from "./partner-check";
import {
  CHECK_KEPT,
  MAX_CHECKS,
  PLAN_REQUESTS,
  RARE_SHARE,
  bulkMail,
  focusOf,
  isPersonName,
  settledOf,
  shownKey,
  type CheckOutcome,
  type Cue,
  type KeptCheck,
  type PacketFrame,
  type Scored,
  type Session,
} from "./partner";
import {
  EDEN_NOTE,
  ASK_NUDGE,
  CHECKED_LEAD,
  CHECKED_WHY_LEAD,
  CHECKED_FACTS_LEAD,
  mineAddressBook,
  renderPacket,
} from "./render";
import { datedText, dayKeys, MONTH_NAMES } from "./days";
import { dayFactsClass, dayFactsOf } from "./day-facts";
import {
  anchored,
  aliasExpand,
  anchorsOf,
  hasDay,
  namedDays,
  namesDay,
  namesEntity,
  namesRequestDay,
  settledCut,
  settles,
  type Anchors,
} from "./settle";
import { contentTermIds, head, isStopword, termIds } from "./text";
import { sketchTerms, termHashes } from "./sketch";
import type { SpanSink } from "./spans";
import type { ShadowRecord, ShadowSink, Trace, TraceSink, UsageSink } from "./trace";

export interface PartnerDeps {
  sources: SourceResolver;
  sourceMap: SourceMap;
  cache: ItemCache;
  budget: Budget;
  /** Null runs the engine with no model at all: fast and source paths only. */
  model: Model | null;
  config?: Partial<EngineConfig>;
  /**
   * The turn gate for `pushGate` (D1014): omitted, the shipped weights (`turnGate()`, read once a process); null, no
   * gate, so `pushStart` decides alone (what a missing or unreadable weights file gives).
   */
  turnGate?: TurnGate | null;
  onTrace?: TraceSink;
  /** Whether the agent used each injection, once known (D293): content-free, for an integrator's digest. */
  onUsage?: UsageSink;
  now?: () => number;
  /**
   * A timer on `now`'s clock (`SyncDeps.after`), for `syncKick`'s waits. Absent: `setTimeout`, right when `now` is
   * the wall clock; pass one with any other `now`.
   */
  after?: (ms: number, fn: () => void) => () => void;
  /**
   * A worker pool (`WorkerPool` started on `GATE_MODULE`) that redacts lookup results off the event loop (D26). The
   * partner builds its source fan-out itself, so redaction before anything is held can never be swapped out.
   */
  gatePool?: Pick<WorkerPool, "runOrInline">;
  /**
   * Decides what each lookup sends to each connector, learned per (tenant, user, connector)
   * (docs/plans/query-planner.md). Absent: every connector gets the cue's terms and entities as before.
   */
  planner?: QueryPlanner;
  /** Receives the planner's shadow lookups when `planner.mode` is "shadow". */
  onShadow?: ShadowSink;
  /**
   * Receives each finished span (`spans.ts`): every phase of every event, with wall and CPU time, content-free. With
   * neither this nor `config.spans`, no span is made: each phase costs one null check.
   */
  onSpan?: SpanSink;
  /**
   * Implication cards (`cards.ts`, `config.cards`): made in the background from items entering the cache, matched at
   * request time with no model. Absent, or the flag off: no card is made or read.
   */
  cards?: CardEnricher;
  /**
   * The ask-time model reader (`reader.ts`, `config.askReader`): its own model, budget and per-user, per-session cache
   * of verdicts. Absent, or the flag off: no call is made.
   */
  reader?: AskReader;
  /**
   * A lab hook (`hidden-funnel.ts`): what the reader did for each ask, content-free (item ids, kinds, counts, timing).
   */
  onReader?: ReaderSink;
  /**
   * A debug hook for the lab (docs/research/econ-decide.md): each no-model decision's candidates with their facts
   * (`decide.ts`) and what was delivered. Ids and numbers only, no content. Absent: no facts are computed for it.
   */
  onCandidates?: CandidateSink;
  /**
   * A lab hook (`hidden-funnel.ts --pool-dump`, D269): each `pushCandidates` pass's pool and what it handed, ids and
   * flags only. Apart from `onReader`, whose consumers count reader readings.
   */
  onPushPool?: PushPoolSink;
  /**
   * Tests only (D1927's differential test): the partner's sync adds every listed item's words again at every store,
   * as before D1927 (`SyncOptions.resketchForTests`). No config sets it; never set by a server or the lab.
   */
  syncResketchForTests?: boolean;
  /**
   * The push check's model call (`push-check.ts`, `pushCheck`, D500, in the default since D828), with its own budget.
   * Absent (no model key), or the flag off: no call is made and the default's candidates go.
   */
  checker?: PushChecker;
  /**
   * Dense per-user recall (`semantic.ts`, `semanticRecall`), derived from sanitized cached items. Absent: lexical,
   * entity, temporal, card and intent recall run exactly as before.
   */
  semantic?: SemanticIndex;
  /**
   * A cross-encoder (`@eden/llm`'s `OnnxCrossEncoder`) reading the question and a candidate together, for the ask's
   * `askRerank` pass. Absent: the fused order stands.
   */
  crossEncoder?: CrossEncoder;
  /**
   * An opt-in outcome utility model (`outcome-gate.ts`) trained outside the engine. Present, its best high-utility
   * candidates earn supplemental judge seats; absent, candidate choice is unchanged.
   */
  outcomeGate?: OutcomeGate;
  /**
   * The tiny relevance reranker (`tiny-reranker.ts`), trained on sim-world pairs. Present, memory facts
   * are admitted and ordered by its learned score over the query-statement embedding interaction rather
   * than the raw cosine, whose noise floor swallows real constraints; absent, cosine fallback exactly as
   * before.
   */
  reranker?: RerankerWeights;
  /**
   * The ingest-time noise prior (`tiny-reranker.ts`'s `priorScore`): an item-only MLP logit of a stored item
   * being meaningful at all, trained filler-noise against meaningful. Present beside the reranker, its logit
   * adds into the relevance logit — independent evidence fused in log-odds, so connector-scale filler mass
   * (measured 68% of what ranking must reject) sinks before any query-shaped judgment runs.
   */
  prior?: RerankerWeights;
}

/** One `pushCandidates` pass (`PartnerDeps.onPushPool`): no content, no model call. */
export interface PushPoolReport {
  sessionId: string;
  /** The push's pool in order (the ids the reader would have read). */
  pool: string[];
  /** Per pool item, `readerGate`'s constraint test (cards included). */
  constraintLike: boolean[];
  /** The candidates handed (none when no pooled item is constraint-like). */
  handed: string[];
  /** `askNudge` (D316): whether the handed candidates leave the request unsettled (the packet then nudges an ask). */
  unsettled?: boolean;
  /**
   * When the request's anchors were read (`askNudge` or `pushCandidatesSettled`), per pool item whether it holds one
   * of them (`anchored`), and what kinds the request names: flags only, for the lab's trigger screens (M5).
   */
  anchored?: boolean[];
  anchorKinds?: { entities: number; day: boolean };
  /**
   * `pushCheck` (D500): what the pass's check did ("yes": it answered; "none": no call, the gate found nothing
   * constraint-like; "late", "failed": the default's candidates went) and, when it answered, per pool item whether it
   * said the item changes the action (all false: the push sent no packet).
   */
  check?: "yes" | "none" | "late" | "failed";
  checked?: boolean[];
  /**
   * This pass made the check's model call and had its answer within the wait: not a pass that read a kept answer,
   * or whose call ran past `pushCheckWaitMs` (traced "check-late" when it lands).
   */
  checkCalled?: boolean;
  /** `pushLookup` (D1252): `handed` is reference records naming the request's anchors, or (`head`) the pool's head. */
  lookup?: "named" | "head";
  /** `pushCheckSheet` (F5): the item ids of the rule sheet the check read, in its order (ids only, for the lab). */
  sheet?: string[];
}

export type PushPoolSink = (report: PushPoolReport) => void;

/** One no-model decision's candidates, for `PartnerDeps.onCandidates`. */
export interface CandidateDump {
  sessionId: string;
  turn: number;
  /** Where the decision was made: the fast path or the lookup. */
  path: "fast" | "lookup" | "served" | "ask";
  candidates: { id: string; facts: Facts }[];
  delivered: string[];
  /**
   * How the rule paths decided (`sure`, `grounded-<how>`, `fallback`, `corrected`, or empty for silence).
   */
  how: string;
  /** The ask's pool before its cut to the item limit: what the rule paths would cite, in their order (path "ask"). */
  pool?: string[];
}

export type CandidateSink = (dump: CandidateDump) => void;

/** What the reader did for one ask (`PartnerDeps.onReader`): ids, kinds and counts, no content. */
export interface ReaderReport {
  sessionId: string;
  /** Items it was given, the items it said bear (with their kind), and whether it answered in time. */
  checked: number;
  /** The ids it was given, in order. */
  pool: string[];
  flagged: { id: string; kind: ReaderKind }[];
  /**
   * "read" (a verdict, from a call or the cache), "late" (the wait ran out), "budget" (the reader's `Budget` refused
   * the call: a session or day cap), "none" (no pool, a failed or unreadable call), "gated" (`readerGate`).
   */
  outcome: "read" | "late" | "budget" | "none" | "gated";
  waitedMs: number;
}

export type ReaderSink = (report: ReaderReport) => void;

/**
 * The `item` ask's answer cap in code units (D2022, A2): the cited item's parts in full — an answer's excerpts
 * stop at `askItemBytes` — bounded so one item's answer stays a packet, not a dump.
 */
export const ASK_ITEM_BYTES = 16_000;

/** The `item` ask's answer when the cited id holds nothing (evicted, dropped or never cited). */
export const ITEM_GONE = "That item is no longer held: it left the user's sources or was never cited here.";

/** Terms a follow-up's `carry` may add to its cue: its own terms plus the previous request's and the delivered
 * items'. */
export const CARRY_TERMS = 3;

/**
 * Output caps for the two model calls. Reasoning models (the default GLM among them) spend part of the cap thinking
 * before they answer; at 60 tokens the judge's verdict was cut off most of the time (D45). The caps bound spend, which
 * is billed on tokens used: a verdict is a few tokens plus low-effort reasoning.
 */
export const JUDGE_MAX_TOKENS = 512;

/** Probes a user's cache remembers (`ItemCache.rememberProbe`): enough for the people and days of their week. */
export const PROBE_MEMO = 256;

/** Consequence-probe finds a lookup ranks (`consequenceProbe`): its own and its class's earlier ones still cached. */
export const MAX_CONSEQUENCE = 8;

/** What a lookup's probes found: the calls they made, their finds, and the consequence probe's (`consequence`). */
export interface ProbeOut {
  calls: number;
  kept: string[];
  consequence?: { cls: ActionClass; ids: string[]; unverified?: string[] };
}

/** One probe query (`Partner.probe`'s `send`): its kind, sources, words or day, and what to do with live answers. */
export type ProbeSend = (
  kind: ProbeKind,
  sources: Source[],
  text: string,
  window?: SearchQuery["window"],
  keep?: boolean,
  onAnswer?: (sourceId: string, page: ContextItem[]) => void,
) => Promise<ContextItem[]>;

/** How a probe run differs from a lookup's own (`Partner.probe`). */
export interface ProbeOpts {
  /** Source calls it may make (default `probeCalls`). */
  budget?: number;
  /** Synced sources whose copy is current (`sync`, D57): they answer from the local index, at no call. */
  local?: ReadonlySet<string> | null;
  /** The lookup's deadline (`performance.now()` time, D140); absent: `sourceTimeoutMs` from when the probes start. */
  deadlineAt?: number;
  /** `routeLocalHits` (D265): the lookup's local evidence per source, for the probes' routing. */
  boost?: ReadonlyMap<string, number>;
}

/** `intent`'s reciprocal-rank constant: rank 0 scores 1/k (the usual 60 flattens a five-item list to a tie). */
export const ASK_FUSE_K = 2;

/**
 * The question shape D2248 reads: a leading wh- or yes/no word, or a closing question mark. The shape is the
 * signal wherever a push reads as an implicit ask; statements and instructions stay on the push's own path.
 */
export function questionShaped(raw: string): boolean {
  const said = raw.trim();
  return (
    /^(what|how|when|which|who|whom|whose|why|did|do|does|is|are|was|were|has|have|had|can|could|would|should)\b/i.test(
      said,
    ) || said.endsWith("?")
  );
}

/** Each cue's frame (`conflict.ts`), read once and dropped with the cue. */
export const FRAMES = new WeakMap<Cue, Frame>();

/** A request's names as the rule paths read them: its people cleaned, addresses left out, and their words. */
export interface CueNames {
  /** `cleanEntities(cue.entities)` with no address. */
  names: string[];
  /** `mentionWords(names)`, for `mentionsAny`. */
  words: string[][];
}

/**
 * Each cue's names, read once and dropped with the cue (D1920): the conflict, away and fallback paths and `about`
 * cleaned the entities again for every candidate (`cleanEntities` was 0.8% of the pipeline bench on its own).
 */
export const CUE_NAMES = new WeakMap<Cue, CueNames>();

/**
 * Cues of explicit asks whose pool a cross-encoder reorders (`askRerank`, D2367): the model reads each candidate
 * beside the question, so `contradicts` leaves the surface name check to it rather than drop the item unread.
 */
export const ENCODER_READ = new WeakSet<Cue>();

export const NO_NAMES: CueNames = { names: [], words: [] };

export function cueNames(cue: Cue): CueNames {
  let n = CUE_NAMES.get(cue);
  if (!n) {
    const names = cleanEntities(cue.entities).filter((e) => !e.includes("@"));
    CUE_NAMES.set(cue, (n = { names, words: mentionWords(names) }));
  }
  return n;
}

/** Requests that act on someone, where an item they take part in is context (D44). */
export const ACTING = new Set<string>(["scheduling", "communication", "task", "travel"]);

/**
 * A request about meeting someone (moving plans, running late, "still on for lunch?"): only an event with them is the
 * item it is about, never another thread they are on (D44).
 */
export const ABOUT_MEETING =
  /\b(meet(ing)?|plans?|push|reschedul\w*|postpone|cancel|still on|running late|late|lunch|coffee|dinner|drinks|call|catch(ing)? up|slot|1:1)\b/i;

/** Words of a request that only say when or ask about the calendar: with nothing else, it is a listing (D44). */
export const TIME_WORD =
  /^(|calendar|schedule|diary|agenda|plans?|busy|free|happening|booked|today|tonight|tomorrow|yesterday|week|weekend|next|coming|upcoming|morning|afternoon|evening|(mon|tues|wednes|thurs|fri|satur|sun)day|jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?|\d{1,2}(st|nd|rd|th)?)$/;

/**
 * Words that make a request act on someone, for grounding alone (D44): the situation labels (`situation.ts`) stay as
 * they were, since the source map learns per label.
 */
export const ACTS_ON = /\b(write|note|thank|chase|ping|tell|intro(duce)?)\b/i;
/** Words that make a multi-day scheduling request an away trip, whose days are occupied as a whole. */
const AWAY_TRIP = /\b(depart(?:ing|s)?|return(?:ing|s)?|travell?ing|fly(?:ing)?|going out|out .*\bback\b)\b/i;

/** A question about the calendar itself: then every event on the day it names is the answer (D44). */
export const ASKS_SCHEDULE = /\b(calendar|schedule|diary|agenda|plans?|busy|free|on for|happening|booked)\b/i;

/** A request asking whether a day it names is open ("free then?", "a clash at that time"): its events answer. */
export const ASKS_FREE = /\b(free|clash|clashing|conflict\w*|busy|double.?book\w*|overlap\w*)\b/i;

/** A clash ask: not a day listing, but a question about one time (D1979). */
export const ASKS_CLASH = /\b(clash|clashing|conflict\w*|double.?book\w*|overlap\w*)\b/i;

/** A wh-question about a thing of the user's own ("When is my physio appointment?", D1980; `probes.ts`). */
/** "that time", "then": the ask's span lives in the turn it answers, not in its own words (D1979). */
export const ANAPHORIC_TIME = /\b(that time|then|that slot|same time)\b/i;

/**
 * Identifier-shaped numbers a text carries: three digits or more, or thousands-separated ("2,300" → "2300"), never
 * part of a code (the digits of "TP1357" stay letters' own). Four-digit years are not identifiers — a year pins the
 * item's date, `requestYear` reads those.
 */
export const ID_NUMBERS = /(?<![\p{L}\p{N}])(?:\d{1,3}(?:,\d{3})+|\d{3,})(?![\p{L}\p{N}])/gu;

export const YEARS = /\b(?:19|20)\d{2}\b/g;

/**
 * The years a document is *of*: its `meta.start` year and the year in its title; the text's years only when
 * the title names none. A later date in the body — a deadline, an offer's expiry — is not the record's own
 * year, so an old notice that mentions one is not read as newer than the current one.
 */
export const docYears = (item: ContextItem): number[] => {
  const titled = item.title.match(YEARS)?.map(Number) ?? [];
  const started = item.meta?.start !== undefined ? [Number(item.meta.start.slice(0, 4))] : [];
  const body = titled.length === 0 ? (item.text.match(YEARS)?.map(Number) ?? []) : [];
  return [...new Set([...titled, ...started, ...body])];
};

/**
 * The words a document writes to say it is itself dead: a bracketed or capitalized marker in its title
 * ("[OLD]", "(superseded)", "— EXPIRED"), a staleness word in its title, or a phrase in its opening lines
 * declaring it superseded, replaced, expired, withdrawn or out of date. A bare "old" is not one: it is a
 * word of names and places ("Old Town", "old friends") too often to condemn a document on. What it was
 * about may still be asked for — `asksOld` is the request's say for that.
 */
// The words a rule document is written in: an item carrying two or more is the policy of the matter a
// pick already names (the fare rules beside the booking), not a look-alike of it.
const POLICY_WORDS = new Set([
  "policy",
  "policies",
  "fare",
  "fares",
  "fee",
  "fees",
  "penalty",
  "penalties",
  "cancellation",
  "cancellations",
  "refund",
  "refunds",
  "surcharge",
  "surcharges",
  "eligibility",
  "charge",
  "charges",
]);

// A rule document reads as one on its own words, before any pick: two or more of the policy vocabulary.
const ruleDoc = (words: ReadonlySet<string>) => [...words].filter((t) => POLICY_WORDS.has(t)).length >= 2;

const STALE_TAG = /[\[(（【]\s*(?:old|superseded|expired|outdated|out[- ]of[- ]date|previous|archived|void)\b/i;
const STALE_CAPS = /\b(?:OLD|SUPERSEDED|EXPIRED|OUTDATED|VOID)\b/;
const STALE_TITLE = /\b(?:superseded|withdrawn|obsolete|outdated)\b|^\s*cancell?ed\b/i;
const STALE_DECLARED =
  /\b(?:superseded by|has been superseded|has been replaced by|no longer valid|was withdrawn|has been withdrawn|out of date)\b/i;
/** How far into a document its own death notice is read (`STALE_DECLARED`): the preamble where it is written. */
const STALE_CHARS = 400;
/** The request names the old version or a stale state itself: the stale copy is then the answer, not a look-alike. */
const ASKS_OLD =
  /\b(?:old|previous|earlier|former|prior|original|superseded?|expired?|outdated|out[- ]of[- ]date|obsolete|last year(?:'s)?|used to|before the (?:new|change|update|revision|renewal)|cancell?ed|cancell?ation)\b/i;
const MONTHS3 = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** A month name ("Jan", "September") as a capturing regex fragment — `partner`'s `TIME_OR_DATE` uses it too. */
export const MONTH =
  "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|" +
  "nov(?:ember)?|dec(?:ember)?)";
/**
 * The words that lead a document's own expiry ("expires", "valid until", "offer ends", "closing date"):
 * each followed by the date it runs out. A bare "until" or "ends" is no lead — a meeting "ends on Friday"
 * is an occurrence's time, not a record's death; nor is past-tense "expired" one — "your passport expired
 * on 30 Sep" reports the subject's state, and the notice itself is the current record.
 */
const EXPIRY_LEAD =
  /\b(?:expires?|expiry|valid(?:ity)?\s+(?:until|through|to|till)|offer ends|ends on|closing(?:\s+date)?|available (?:until|through|to)|runs (?:until|out on)|last day)\s*:?\s*/gi;
/**
 * The date an `EXPIRY_LEAD` match's tail writes: ISO, day-month(-year), month-day(-year), or month-year.
 * Groups: 1-3 ISO; 4 day, 5 month, 6 year; 7 month, 8 day, 9 year; 10 month, 11 year (`MONTH` captures).
 */
const EXPIRY_DATE = new RegExp(
  String.raw`(\d{4})-(\d{1,2})-(\d{1,2})|(\d{1,2})(?:st|nd|rd|th)?(?!\d)\s+(?:of\s+)?(?:${MONTH})\b\s*,?\s*(\d{4})?|(?:${MONTH})\b\s+(\d{1,2})(?:st|nd|rd|th)?(?!\d)\s*,?\s*(\d{4})?|(?:${MONTH})\b\s*,?\s*(\d{4})?`,
  "y",
);
/** The expiry a document declares, as the latest end it names (ms): its last deadline is when it dies. */
const expiryOf = (item: ContextItem, writtenAt: number): number | null => {
  const lower = `${item.title} ${item.text.slice(0, 1_500)}`.toLowerCase();
  let latest: number | null = null;
  for (const m of lower.matchAll(EXPIRY_LEAD)) {
    EXPIRY_DATE.lastIndex = m.index + m[0].length;
    const d = EXPIRY_DATE.exec(lower);
    if (d === null) continue;
    let y = Number(d[1] ?? d[6] ?? d[9] ?? d[11]);
    const month = d[2] !== undefined ? Number(d[2]) - 1 : MONTHS3.indexOf((d[5] ?? d[7] ?? d[10])!.slice(0, 3));
    let day = Number(d[3] ?? d[4] ?? d[8] ?? 0);
    if (d[10] !== undefined) day = 0; // month-year alone: the month is the deadline
    if (month < 0 || month > 11 || day > 31) continue;
    if (!y) {
      // No year written: the first such date on or after the day it was written is the one it means
      // ("expires 15 March" in a mail of December is next March). A bare month is its own end:
      // "offer ends November" written mid-November runs out this November, not next year's.
      y = new Date(writtenAt).getUTCFullYear();
      const ref = day === 0 ? Date.UTC(y, month + 1, 0) : Date.UTC(y, month, day);
      if (ref < writtenAt - 86_400_000) y++;
    }
    const end = day === 0 ? Date.UTC(y, month + 1, 0) + 86_400_000 : Date.UTC(y, month, day) + 86_400_000;
    if (latest === null || end > latest) latest = end;
  }
  return latest;
};
/**
 * A document whose title names its own date, or `meta.start` (its day): the range it is *of*, as
 * `[lo, hi)` milliseconds. The title's full dates (day-month-year) and month-years ("March 2026") first; a
 * bare year is the whole year; a date with no year is read in the year it was written (or the year before
 * when that month is still ahead). The body's dates never date the record — an expiry it mentions is not
 * the record's own time (`docYears`'s rule, D1982). Null when nothing dates it.
 */
export const docSpan = (item: ContextItem, written: number): [number, number] | null => {
  let lo = Infinity;
  let hi = 0;
  const stretch = (a: number, b: number) => {
    if (a < lo) lo = a;
    if (b > hi) hi = b;
  };
  if (item.meta?.start !== undefined) {
    const t = Date.parse(item.meta.start);
    if (!Number.isNaN(t)) stretch(t, t + 86_400_000);
  }
  for (const m of item.title.matchAll(DOC_DATE)) {
    let y = Number(m[1] ?? m[6] ?? m[9] ?? m[11]);
    const month =
      m[2] !== undefined
        ? Number(m[2]) - 1
        : MONTHS3.indexOf((m[5] ?? m[7] ?? m[10] ?? m[12])!.slice(0, 3).toLowerCase());
    let day = Number(m[3] ?? m[4] ?? m[8] ?? 0);
    // A month alone — year'd ("March 2026") or set off by a separator ("— September") — is the month's range.
    if (m[10] !== undefined || m[12] !== undefined) day = 0;
    if (month < 0 || month > 11 || day > 31) continue;
    if (!y) {
      // No year written: the nearest year's date — a "September statement" updated in November is this
      // September's (which would otherwise outrank the current November revision), and "renews on
      // 8 November" written three days earlier is the coming one, not last year's.
      y = new Date(written).getUTCFullYear();
      const half = (365.25 * 86_400_000) / 2;
      const d = Date.UTC(y, month, day || 1);
      if (d - written > half) y--;
      else if (written - d > half) y++;
    }
    if (day === 0) stretch(Date.UTC(y, month, 1), Date.UTC(y, month + 1, 1));
    else stretch(Date.UTC(y, month, day), Date.UTC(y, month, day + 1));
  }
  if (hi === 0) {
    // No full or month date: a bare year in the title is the record's year.
    for (const y of item.title.match(YEARS)?.map(Number) ?? []) stretch(Date.UTC(y, 0, 1), Date.UTC(y + 1, 0, 1));
  }
  if (hi === 0) {
    // The title names no date at all: the body's years stand in, as `docYears` reads them (a later expiry
    // in the text is not the record's year — but it is all the date the record carries).
    for (const y of item.text.match(YEARS)?.map(Number) ?? []) stretch(Date.UTC(y, 0, 1), Date.UTC(y + 1, 0, 1));
  }
  return hi === 0 ? null : [lo, hi];
};
/**
 * Every date form `docSpan` reads of a title: ISO, "13 November 2026", "November 13, 2026", "March 2026".
 * Groups: 1-3 ISO; 4 day, 5 month, 6 year; 7 month, 8 day, 9 year; 10 month, 11 year (`MONTH` captures).
 */
const DOC_DATE = new RegExp(
  String.raw`\b(\d{4})-(\d{1,2})-(\d{1,2})|\b(\d{1,2})(?:st|nd|rd|th)?(?!\d)\s+(?:of\s+)?(?:${MONTH})\b\s*,?\s*(\d{4})?|\b(?:${MONTH})\b\s+(\d{1,2})(?:st|nd|rd|th)?(?!\d)\s*,?\s*(\d{4})?|\b(?:${MONTH})\b\s*,?\s*(\d{4})|[-–—:(|]\s*(${MONTH})\b(?!\s*,?\s*\d)`,
  "gi",
);
/** What `staleSelf` and `staleIds` read of an item once: whether it declares itself dead, and its own expiry. */
const staleOf = (item: ContextItem, written: number): { declared: boolean; expiry: number | null } => {
  let r = staleMemo.get(item);
  if (r === undefined) {
    r = {
      declared:
        STALE_TAG.test(item.title) ||
        STALE_CAPS.test(item.title) ||
        STALE_TITLE.test(item.title) ||
        STALE_DECLARED.test(item.text.slice(0, STALE_CHARS)),
      // Resolved once, against the write time first seen: a yearless deadline that has already
      // passed does not roll into next year on every later request.
      expiry: expiryOf(item, written),
    };
    staleMemo.set(item, r);
  }
  return r;
};
const staleMemo = new WeakMap<ContextItem, { declared: boolean; expiry: number | null }>();
/** A month name in the request's own words ("balance on 30 September?") — like a literal year, it dates the ask. */
const MONTH_NAME = new RegExp(String.raw`\b(?:${MONTH})\b`, "i");

/** A number followed by a measure or money word is a quantity ("650 GBP", "30 days"), not an identifier. */
export const QUANTITY = /^\s*(?:GBP|USD|EUR|pence|kg|km|miles?|%|days?|weeks?|months?|years?|people|of us)\b/i;

/**
 * Whether an item bearing these identifier numbers and another item are the same fact. Numbers on both sides that
 * share nothing say different things however alike the words read ("order 881 has shipped" against "order 874 was
 * delivered"); no numbers either side, or any shared one, keeps the near-duplicate read as it was.
 */
export const sameRef = (refs: ReadonlySet<string>, item: ContextItem): boolean => {
  if (refs.size === 0) return true;
  const have = itemRefs(item);
  if (have.size === 0) return true;
  for (const id of refs) if (have.has(id)) return true;
  return false;
};

/** A request that moves something onto a named day: the day's other timed items are the clash it would make. */
export const MOVES = /\b(move|moved|reschedul\w*|postpone|push|switch\w*|change)\b/i;
/** The request claims a thing for the user: "my flight", "our booking". */
const FIRST_PERSON = /\b(?:my|mine|our|ours)\b/i;
/** The mark of a document handed on from its holder: "Fwd:" / "FW:" — also behind a reply's "Re:" — say the
 * thing it names is someone else's. A bare "Re:" is a thread's own reply, not a hand-off. */
const FORWARDED = /^\s*(?:(?:re|fwd?|fw)\s*:\s*)*fwd?\s*:/i;
/** A forwarded title declaring a named party's thing: "Fwd: Sam Okoro's flight to Lisbon" — owner, then the thing. */
const OWNED_BY = /\b([\p{Lu}][\p{L}]+(?:\s+[\p{Lu}][\p{L}]+){0,2})['’]s\s+([\p{L}\p{N}]+)/gu;

/**
 * An entity used as a setting or topic, not the subject ("novels set in Delhi", "books about Rome"): the word
 * before its first mention tells them apart — "my Lisbon flight" names the subject, "in Delhi" names a place
 * it is about. `to`/`for`/`from` stay subject words ("the flight to Lisbon", "a refund for the kettle").
 */
export const SETTING_WORDS = new Set(["in", "about", "around", "like", "near", "called", "named"]);

export const wordBefore = (raw: string, entity: string): string => {
  const i = raw.toLowerCase().indexOf(entity.toLowerCase());
  if (i < 0) return "";
  return raw.slice(0, i).trim().split(/\s+/).pop()?.toLowerCase() ?? "";
};

/** Content words of a text: lowercase word characters minus the stop-words (`subject` compares these). */
export const contentWords = (text: string): string[] => {
  const out: string[] = [];
  for (const m of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) if (!isStopword(m[0])) out.push(m[0]);
  return out;
};

/** The words a text writes capitalized, lowercased for matching: proper names a bare lowercase read loses. */
export const capitalWords = (text: string): Set<string> =>
  new Set((text.match(/\p{Lu}[\p{L}\p{N}]+/gu) ?? []).map((w) => w.toLowerCase()));

export const idNumbers = (text: string): Set<string> => {
  const out = new Set<string>();
  for (const m of text.matchAll(ID_NUMBERS)) {
    const n = m[0].replaceAll(",", "");
    if (/^(19|20)\d{2}$/.test(n)) continue;
    // A number named as money or a measure ("£2,400", "GBP 2,400", "650 GBP", "3 laptops" beside a noun), spoken
    // as a time ("at 1400", "by 900") or a model number ("737 MAX") is an amount the request states, not the
    // identifier an item must share.
    const before = text.slice(Math.max(0, m.index - 8), m.index);
    if (/[\u00a3$\u20ac]\s*$/.test(before) || /\b(?:GBP|USD|EUR|at|by|until|from|around|about)\s*$/i.test(before))
      continue;
    const after = text.slice(m.index + m[0].length);
    if (QUANTITY.test(after) || /^\s+[A-Z]{2,}\b/.test(after)) continue;
    out.add(n);
  }
  return out;
};

/**
 * The features the pool passes extract from an item, computed once each. `contradicts`, `companions`, the stale
 * reads and the pick bookkeeping each re-ran their regexes over `${title} ${text}` — `linked` scanned one item's
 * text four times — per candidate, per request. The WeakMap keeps a feature alive only as long as the item object
 * is (the same pattern as `staleMemo`), and items are immutable once stored. The text itself is not kept: a packed
 * item's `text` decodes on read under a bounded memo (`packed-text.ts`), and a pinned concat would hold every
 * scanned item's whole decoded body for the item's life — the extracted feature is the small part.
 */
const ITEM_FEATURES = new WeakMap<
  ContextItem,
  { words?: string[]; caps?: Set<string>; refs?: Set<string>; years?: Set<number> }
>();
const itemText = (item: ContextItem): string => `${item.title} ${item.text}`;
const itemFeatures = (item: ContextItem) => {
  let f = ITEM_FEATURES.get(item);
  if (f === undefined) {
    f = {};
    ITEM_FEATURES.set(item, f);
  }
  return f;
};
const itemWords = (item: ContextItem): string[] => (itemFeatures(item).words ??= contentWords(itemText(item)));
const itemCaps = (item: ContextItem): Set<string> => (itemFeatures(item).caps ??= capitalWords(itemText(item)));
const itemRefs = (item: ContextItem): Set<string> => (itemFeatures(item).refs ??= idNumbers(itemText(item)));
const itemYears = (item: ContextItem): Set<number> =>
  (itemFeatures(item).years ??= new Set((itemText(item).match(YEARS) ?? []).map(Number)));

/** A name word as a pair compares it: lower case, possessive folded, its leading letters ("Stark-like" → "stark"). */
const nameWord = (w: string): string => {
  const bare = w.toLowerCase().replace(/['’]s?$/, "");
  return /^[\p{L}'’]+/u.exec(bare)?.[0] ?? bare;
};

/** The years of the days a request resolved to. */
const dayYears = (cue: Cue): number[] =>
  [...(cue.time?.days ?? [])].map((d) => Number(d.slice(0, 4)) || 0).filter((y) => y > 0);

/**
 * The year a request speaks from: a year it names, else the year of a day it names — never later than now, since a
 * day ahead does not make this year's items last year's. A request naming no year or day has no reference year:
 * most facts are written in a past year, so an undated request must not declare them stale. An item dated only
 * earlier is last year's look-alike, not what the request means (D1970). `days` false (`dayYearFloor` off, D2360):
 * only a year the request names counts.
 */
export function requestYear(cue: Cue, days = true): number | null {
  // A 19xx/20xx number that prices something is no year the request names ("£1,950" is an amount — the same
  // money context `idNumbers` drops). No preposition filter: "at 2023" and "by 2023" name years as readily as
  // clock times, and a spurious year only weakens the floor where a dropped one loses records.
  const named: number[] = [];
  YEARS.lastIndex = 0;
  for (const m of cue.raw.matchAll(YEARS)) {
    const before = cue.raw.slice(Math.max(0, m.index - 8), m.index);
    if (/[£$€]\s*$/.test(before) || /\b(?:GBP|USD|EUR)\s*$/i.test(before)) continue;
    named.push(Number(m[0]));
  }
  if (days) named.push(...dayYears(cue));
  if (named.length === 0) return null; // no year or day named: nothing to be stale against
  // The earliest year named is the look-alike floor: a request that names two years asks across them both —
  // "how did 2023 compare with 2024" wants the earlier side's records, not 2024's alone (D2061). A day ahead
  // still makes this year's items no older, so the floor is capped at now either way.
  return Math.min(Math.min(...named), new Date(cue.at).getUTCFullYear());
}

/**
 * When an item's title qualifies a name the request uses by a parenthesised word — "Jordan Pike (Contoso)",
 * "Jordan Pike (Northwind)" — that qualifier: the organisation or role the item ties the name to.
 */
export function qualifierOf(entity: string, title: string): string | null {
  const esc = escapeRegExp(entity);
  const m = new RegExp(`\\b${esc}\\s*\\(([^)]+)\\)`, "i").exec(title);
  return m === null ? null : m[1]!.trim().toLowerCase();
}

/** What an injection was built from, kept until it is handed out and usage tracking starts. */
/**
 * What a push packet's delivery marked (`readerPushBehind`): per item it marked, the ledger entry before and after,
 * and the sketch it added to the session's near-duplicate memory.
 */
export type Undo = Map<string, { was: LedgerEntry | undefined; set: LedgerEntry; sketch: Sketch | null }>;

/** How one source an ask chose fared (D127; `AskResponse.sources`). */
export type SourceStatus = NonNullable<AskResponse["sources"]>[number];

/** The statuses of a source that answered (D127): the connector, the fan-out's held result, or the synced index. */
export const ANSWERED = new Set(["ok", "cached", "stale", "local"]);

/** `askBehind` (D430): a source whose poll or live search was still running when the ask answered. */
export const SEARCHING = "searching";

/**
 * `sourceYield` (D505, D603): a cut copy an ask did not search: its source's run of unused live reads is spent, or
 * nothing of the source has ever been used, and the request has no name or rare word for it.
 */
export const UNSEARCHED = "unsearched";

/** How the answer names a status that did not answer (`unreached`). */
export const STATUS_WORDS: Record<string, string> = {
  error: "failed",
  timeout: "timed out",
  open: "failing, skipped",
  busy: "busy",
  limited: "rate-limited",
  // The connector's own 429 (D212): the same words as our own limit's skip; to the agent both mean "try later".
  throttled: "rate-limited",
};

/** `pushCandidates` (D236): the most of an item a candidate's excerpt says, whatever `compactItemBytes` is set to. */
export const MAX_CANDIDATE_BYTES = 2_000;

/** A model call's span attributes: tokens, cost and whether it was cut off. Counts only. */
export function modelAttrs(res: {
  usage: { inputTokens: number; outputTokens: number };
  costUsd: number;
  truncated?: boolean;
}) {
  return {
    inputTokens: res.usage.inputTokens,
    outputTokens: res.usage.outputTokens,
    costUsd: res.costUsd,
    truncated: res.truncated === true,
  };
}

/**
 * An ask's answer text (D127): `packet` (empty when no item answers), with the sources the ask chose that did not
 * answer named. An empty answer reads "Nothing in the connected sources." only when every chosen source answered (or
 * none was chosen); otherwise it says which could not be reached and that this is not an all-clear. Source ids are the
 * operator's names for its connectors, not source text. Items left out because a change signal doubted them and no
 * re-read confirmed them (`unconfirmed`, by source, D211) are named too: an answer short of them is not an all-clear.
 */
export function honestAnswer(
  packet: string,
  sources: readonly SourceStatus[] | undefined,
  unresolved = false,
  closed = false,
  unconfirmed?: ReadonlyMap<string, number>,
  unswept?: ReadonlyMap<string, number>,
): string {
  const told = reachAnswer(packet, sources, unresolved, closed);
  const notes: string[] = [];
  const list = (m: ReadonlyMap<string, number>) => [...m].map(([id, n]) => `${id} (${n})`).join(", ");
  if (unconfirmed && unconfirmed.size > 0) {
    const why = "their source reported changes and they could not be re-checked";
    notes.push(`Left out items from ${list(unconfirmed)}: ${why}`);
  }
  // D356: a source swept weekly whose copies no listing has seen for a day; nothing was reported about them.
  if (unswept && unswept.size > 0) {
    const why = "no recent listing of their source confirms them and they could not be re-checked";
    notes.push(`Left out items from ${list(unswept)}: ${why}`);
  }
  if (notes.length === 0) return told;
  const left = notes.join(". ");
  // An answer that would read as an all-clear says it is not one.
  if (told === "Nothing in the connected sources.")
    return `Nothing confirmed in the connected sources. ${left}, so this is not an all-clear.`;
  return `${told}\n${left}.`;
}

/** `honestAnswer` without the unconfirmed items: the packet and the sources that did not answer (D127). */
const someSources = (xs: readonly SourceStatus[]) =>
  `${xs
    .slice(0, 3)
    .map((x) => x.sourceId)
    .join(", ")}${xs.length > 3 ? ` and ${xs.length - 3} more` : ""}`;

/** `reachAnswer`'s notes for the sources still being read or cut unread when the answer went out (D430, D505). */
function pendingNotes(reading: readonly SourceStatus[], skipped: readonly SourceStatus[]): string[] {
  const notes: string[] = [];
  if (reading.length > 0)
    notes.push(`Still reading ${someSources(reading)}: anything there that fits follows as a later packet`);
  if (skipped.length > 0) {
    // True of both rules that skip a read (the source's run, and a source with nothing used yet, D603): neither
    // skips a source the request names. The run rule can skip one the request's common words touch, so the line
    // says "names", not "points there" (review of the D603 merge).
    notes.push(`Not searched past what is held of ${someSources(skipped)}: nothing in the request names it`);
  }
  return notes;
}

export function reachAnswer(
  packet: string,
  sources: readonly SourceStatus[] | undefined,
  unresolved: boolean,
  closed: boolean,
): string {
  if (closed) {
    const none = "The session ended before the sources were searched, so this is not an all-clear.";
    return packet ? `${packet}\n${none}` : none;
  }
  if (unresolved) {
    const none = "Could not reach the connected sources (they could not be listed), so this is not an all-clear.";
    return packet ? `${packet}\n${none}` : none;
  }
  // `askBehind` (D430): sources still being read when the ask answered are named apart from those that failed.
  const reading = (sources ?? []).filter((x) => x.status === SEARCHING);
  // `sourceYield` (D505): cut copies the ask did not search are named apart too: nothing failed.
  const skipped = (sources ?? []).filter((x) => x.status === UNSEARCHED);
  const missed = (sources ?? []).filter(
    (x) => !ANSWERED.has(x.status) && x.status !== SEARCHING && x.status !== UNSEARCHED,
  );
  const told = unreached(packet, sources ?? [], missed);
  if (reading.length === 0 && skipped.length === 0) return told;
  const notes = pendingNotes(reading, skipped);
  if (told === "Nothing in the connected sources.") {
    const head = reading.length > 0 ? "Nothing found yet." : "Nothing found in what was searched.";
    return `${head} ${notes.join(". ")}, so this is not an all-clear${reading.length > 0 ? " yet" : ""}.`;
  }
  return `${told}\n${notes.join(". ")}.`;
}

/** `reachAnswer`'s text for the sources that did not answer (`missed`), as D127 words it. */
export function unreached(packet: string, sources: readonly SourceStatus[], missed: readonly SourceStatus[]): string {
  if (missed.length === 0) return packet || "Nothing in the connected sources.";
  const names = missed.map((x) => `${x.sourceId} (${STATUS_WORDS[x.status] ?? x.status})`).join(", ");
  if (packet) return `${packet}\nCould not reach ${names}: this answer may be missing what they hold.`;
  const answered = sources.filter((x) => ANSWERED.has(x.status)).map((x) => x.sourceId);
  if (answered.length === 0) return `Could not reach ${names}, so this is not an all-clear: nothing was checked.`;
  return `Nothing in ${answered.join(", ")}. Could not reach ${names}, so this is not an all-clear.`;
}

/** A search's span attributes: how many sources answered each way. */
export function outcomeAttrs(outcomes: readonly FanoutOutcome[]): Record<string, number> {
  const out: Record<string, number> = { sources: outcomes.length };
  for (const o of outcomes) out[o.status] = (out[o.status] ?? 0) + 1;
  return out;
}

/** A card's match against a request (`cardVerdict`), with its span's length for ranking. */
export interface CardFind {
  violated: boolean;
  tied: "name" | "word" | null;
  /** Days the card's span covers (Infinity when open or none): a narrower span says more about the day asked. */
  spanDays: number;
}

/** The head of a request matched against the intent index (`intent`): where its action and objects are named. */
export const INTENT_QUERY_CHARS = 400;

/** An item the intent index found for a request (`intent`): its place among the hits, and how its requests matched. */
export interface IntentFind {
  rank: number;
  coverage: number;
  matched: number;
}

/** Card finds a lookup ranks at most (`cards`). */
export const MAX_CARD_FINDS = 6;

const CARD_TIE_RANK = new Map<CardFind["tied"], number>([
  [null, 0],
  ["name", 4],
  ["word", 2],
]);

/** Violated first, then tied by a name, then by a word, then the narrower span. */
export function cardRank(f: CardFind): number {
  const span = Number.isFinite(f.spanDays) ? Math.max(0, 1 - f.spanDays / 400) : 0;
  return (f.violated ? 8 : 0) + (CARD_TIE_RANK.get(f.tied) ?? 0) + span;
}

export function spanDays(c: { start?: string; end?: string }): number {
  if (!c.start || !c.end) return Infinity;
  return (Date.parse(c.end) - Date.parse(c.start)) / 86_400_000 + 1;
}

export const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/** What `searchLive` returns: the calls it made and what the lookup's ranking reads from them. */
export type SearchedLive = Awaited<ReturnType<PartnerVerdict["searchLive"]>>;

/** `ask`'s second argument, for the engine's own asks (`readerPush`); an embedder's ask passes none. */
export interface AskInternal {
  push?: boolean;
  /** Monotonic deadline of the caller's push wait. */
  deadline?: number;
  /** The session's request count when the push's request was counted: a later request makes it stale. */
  request?: number;
  /** The session's turn when the push's request was counted: the push's trace reports it (audit A11). */
  turn?: number;
  /** `pushOpen` (D702): the push started on the message's shape (`isOpenRequest`), not on a listed verb. */
  open?: boolean;
  /** The opener's message is itself the question the push answers (`observe` decides once, before the indirect
   * extraction). */
  implicitAsk?: boolean;
  /** `pushDaySeats`: only the request's day started this push (`namesComingDay`). */
  byDay?: boolean;
  /** `readerPushBehind`'s second reading: the first one's search, and the packet it queued. */
  again?: { searched: SearchedLive; prev: Injection | null };
  /** The packet this push queued, so the caller can hold a weaker same-cue packet it raced. */
  packet?: Injection;
  /**
   * `askBehind` (D430): the follow-up of an explicit ask that answered before its sources were read: the ask's search,
   * the ids its answer cited, and the session's request count when it was asked.
   */
  late?: { searched: SearchedLive; cited: ReadonlySet<string>; request: number };
}

/** `readAsk`'s options: whether it reads for the push, and the push's request. */
export interface ReadOpts {
  push?: boolean;
  /** The push's request (`AskInternal.request`), recorded with its reading for `readerReuse`. */
  request?: number;
}

/** No reading: no verdict, no call, nothing spent. */
export const NO_READ: ReaderRead = { verdict: null, costUsd: 0, called: false, overBudget: false };

export const sameEntry = (a: LedgerEntry | undefined, b: LedgerEntry | undefined) =>
  a === b || (a !== undefined && b !== undefined && a.turn === b.turn && a.version === b.version);

/** An opaque per-user key for provider sticky routing (prompt-cache reuse): a hash, never the ids themselves. */
export const userCacheKey = (scope: Scope) =>
  `eden-${createHash("sha256").update(scopeKey(scope)).digest("hex").slice(0, 24)}`;

/** Whether a request names days and nothing but days and calendar words: a listing of the days answers it (D44). */
export function onlyTime(cue: Cue): boolean {
  return (
    (cue.time?.days.size ?? 0) > 0 && cue.entities.length === 0 && cue.text.split(" ").every((w) => TIME_WORD.test(w))
  );
}

/** The text the intent index is searched with: the request's head, after its gloss when it has one (`requestGloss`). */
export const intentQuery = (cue: Cue) =>
  cue.gloss ? `${cue.gloss}\n${cue.raw.slice(0, INTENT_QUERY_CHARS)}` : cue.raw.slice(0, INTENT_QUERY_CHARS);

/** The cue's time on the user's wall clock, read as UTC: its ISO day is the user's day. */
export const localNow = (cue: Cue) => cue.at + cue.offset * 60_000;

/** A question about what could stop or change an act, and the usual ways to ask whether something is fine to do. */
export const ASKS_BLOCKERS =
  /\b(?:block(?:s|ed|ing|er|ers)?|constrain(?:s|t|ts)?|rules?|limits?|holds?|approvals?|policy|policies|availab(?:le|ility)|allowed|permitted|conflicts?|clash(?:es)?|freezes?|frozen|restrictions?|ok(?:ay)? to|safe to|fine to|go ahead)\b/i;

/** The most candidates an ask's reader reads, whatever `askReaderPool` says. */
export const READER_POOL_CAP = READER_MAX_ITEMS;

/** `pushCandidates` (D236): the push's pool and, per item, whether it is constraint-like. */
export interface PushGate {
  pool: Scored[];
  like: boolean[];
  /** The pool's cards, as `pushPool` read them — `candidatesOf`'s constraint test needs them for ruled items too. */
  cards: ReadonlyMap<string, Card>;
  /** Supplemental day/constraint items; handed only when the check names them. */
  seats?: Set<string>;
  /** `pushDaySeats`: the pool before the seats, and whether a push with no check answer hands its candidates. */
  before?: Scored[];
  unchecked?: boolean;
  affiliations?: ReadonlyMap<string, string>;
}

/** `pushDaySeats`: the fewest words of a turn that starts the push by its day, and how far ahead that day may be. */
export const DAY_START_WORDS = 4;

export const DAY_START_AHEAD = 62;

/** `pushDaySeats`: the longest window of days (the request's) whose items are seated. */
export const DAY_SEAT_DAYS = 3;

/** Below this much of an ask's wait left (or a quarter of it, if less), the ask starts no reader call of its own. */
export const MIN_OWN_READ_MS = 250;

/** A strict (ask) verification's outcomes worth one more read, and how many such reads run at once (D211). */
export const RETRIED: ReadonlySet<CheckOutcome> = new Set<CheckOutcome>(["flaked", "skipped"]);

export const STRICT_RETRY_LANES = 2;

export const CHECK_REUSE_MS = 30_000;

/** A lookup with less of its deadline left than this sends no live search (D140): no call could answer in time. */
export const MIN_SEARCH_MS = 50;

/** The user's day as YYYY-MM-DD, at their offset from UTC (minutes). */
export function localDay(at: number, offsetMin: number): string {
  return new Date(at + offsetMin * 60_000).toISOString().slice(0, 10);
}

/** The entities an item's mentions record keeps, its first of `PERSISTABLE_KINDS`. */

/** `routeSketch`: a request's terms matched against the sources' sketches, at most (its first). */
export const MAX_SKETCH_TERMS = 16;

/** Two routing boosts summed per source; either may be absent. */
export function addBoosts(
  a: Map<string, number> | undefined,
  b: Map<string, number> | undefined,
): Map<string, number> | undefined {
  if (!a || !b) return a ?? b;
  const out = new Map(a);
  for (const [id, x] of b) out.set(id, (out.get(id) ?? 0) + x);
  return out;
}

/** `routeLocalHits`: the user's best local matches for a request that routing counts per source (D265). */
export const LOCAL_ROUTE_HITS = 40;

/**
 * A user's sources by id, the first of any repeated id (as `Array.find` gave): a lookup maps routed ids back to sources
 * through it, which was a scan of every source per routed one (quadratic for a user with 1,000 connectors, D261).
 */
export function sourcesById(all: readonly Source[]): Map<string, Source> {
  const byId = new Map<string, Source>();
  for (const x of all) if (!byId.has(x.id)) byId.set(x.id, x);
  return byId;
}

const DATE_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

/** "Friday 5 December 2026": the anchor an agent reasons about dates against, in words no locale reorders. */
function dateWords(now: number): string {
  const d = new Date(now);
  return `${DATE_DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function probeLimit(window: unknown, shared: unknown): number {
  if (window) return 20;
  if (shared) return 8;
  return 5;
}

/** Connector-reaching calls of one fan-out: planned cascade calls where present, otherwise one per reached source. */
function countMadeCalls(outcomes: readonly FanoutOutcome[], via: readonly (CountedPlanCalls | undefined)[]): number {
  let made = 0;
  for (let k = 0; k < outcomes.length; k++) {
    if (via[k]) made += via[k]!.made;
    else if (reachedSource(outcomes[k]!)) made += 1;
  }
  return made;
}

// A memory fact can only seat while inside its validity window; a clearance is supersession bookkeeping,
// never a seat (D1456): one that retired its constraint leaves silence as the correct state, and one that
// did not does not bear on it.
// No live or cached copy exists: synthesize a pseudo-item carrying the statement itself. Only used when
// nothing real can seat — delivery verification reads real freshness flags on the copies above.
// The live ranked copy of the fact's source item, or its cached copy when it never ranked (no shared
// words): seat the real copy either way, so delivery verification reads its real freshness flags — a
// synthesized id would bypass them. Bulk mail seats neither.
interface MemorySeatCtx {
  scope: Scope;
  byId: ReadonlyMap<string, Scored>;
  held: ReadonlySet<string>;
  cache: ItemCache;
  at: number;
}

function heldCopyCovers(fact: MemoryFact, ctx: MemorySeatCtx): boolean {
  if (!ctx.held.has(fact.source.itemId)) return false;
  const heldItem = ctx.byId.get(fact.source.itemId)?.item ?? ctx.cache.get(ctx.scope, fact.source.itemId, ctx.at);
  return !heldItem || !bulkMail(heldItem);
}

function liveMemoryCopy(fact: MemoryFact, score: number, ctx: MemorySeatCtx): Scored | undefined {
  const live = ctx.byId.get(fact.source.itemId);
  if (live && !bulkMail(live.item)) return live;
  const cached = ctx.cache.get(ctx.scope, fact.source.itemId, ctx.at);
  if (cached && !bulkMail(cached)) return { item: cached, score, matched: 0, sketch: null, memoryFact: true };
  return undefined;
}

function memoryFallbackSeat(fact: MemoryFact, id: string, score: number): Scored {
  const statement = fact.object ?? `${fact.subject} ${fact.predicate}`;
  const validity = fact.validFrom || fact.validTo ? ` (valid ${fact.validFrom ?? "…"} to ${fact.validTo ?? "…"})` : "";
  return {
    item: {
      id,
      sourceId: fact.source.sourceId,
      ref: fact.source.ref ?? fact.source.itemId,
      title: statement.slice(0, 120),
      text: `${statement}${validity} — remembered from ${fact.source.itemId}`,
      ...(fact.source.at ? { updatedAt: fact.source.at } : {}),
    },
    score,
    matched: 0,
    sketch: null,
    memoryFact: true,
  };
}

function eligibleMemoryFact(fact: MemoryFact, day: string): boolean {
  if (fact.validFrom && fact.validFrom > day) return false;
  if (fact.validTo && fact.validTo < day) return false;
  return fact.predicate !== "clearance";
}

// The dense admission margin is relative, not absolute: in a corpus whose facts are topically uniform
// everything cosines above any absolute floor against everything. What separates the relevant fact is
// standing out from the memory's own best. Measured on the aged-corpus benchmark: 0.15 drops the
// cross-fact seats while multi-fact requests keep every genuine one.
const MEMORY_COSINE_MARGIN = 0.15;
// The relevance bar cosine-only admission must clear even when it is the memory's best: short fact
// statements cosine moderately against every query — measured on the live corpus: z10-passport's facts
// sit at 0.40-0.58 against unrelated probes (broadband, mortgage, school) while genuine facts stand at
// 0.67-0.89 against their own. The relative-to-best rule alone cannot tell "the relevant fact is here"
// from "nothing is relevant": when the genuine fact is unextracted or absent, the best of the irrelevant
// admits, and one dense-in-generic-lexis source seats its facts into every probe. The cost of the bar is
// low-cosine genuine paraphrases; the cost of its absence is measured: wrong facts seated in a majority
// of probes, and a wrong fact misleads where a missing one merely falls back to the item lanes.
const MEMORY_COSINE_RELEVANT = 0.6;

// The bar is the best ELIGIBLE fact only: an expired, future-dated or clearance fact cannot take a seat,
// and letting its cosine set the cutoff would hide a current constraint behind a fact that can never
// surface — the margin would protect exactly the wrong memory.
function bestEligibleCosine(
  facts: readonly MemoryFact[],
  day: string,
  dense: ReadonlyMap<string, number> | undefined,
): number {
  let maxCosine = 0;
  for (const fact of facts) {
    if (!eligibleMemoryFact(fact, day)) continue;
    const c = dense?.get(fact.id) ?? 0;
    if (c > maxCosine) maxCosine = c;
  }
  return maxCosine;
}

export interface MemoryLaneScan {
  words: ReadonlySet<string>;
  names: readonly string[];
  dense: ReadonlyMap<string, number> | undefined;
  rerank: ReadonlyMap<string, number> | undefined;
  maxCosine: number;
  noiseOf: (itemId: string) => number;
}

// The lane's score: the reranker's logit, when its weights are configured, is the admission and the
// ordering — it reads the query-statement interaction the cosine compresses away. Otherwise lexical hits,
// entity hits, confidence, and the noise-weighted cosine compose. The noise judgment demotes the WHOLE
// fallback score, not only its cosine term: adversarially-shaped noise is crafted to match lexically and
// copy the fact's entities, so the matched/entity/confidence mass is exactly the attack surface the
// judgment exists to correct — the measured live failure had verdicted noise (weight 0.05) seating
// position 2 behind the genuine fact for months of probe waves because only a tenth of its score read
// the demotion. The logit path shifts the whole score by log(noise); multiplication is the same fusion
// for the additive fallback. Positive cosines only: weighting a negative one toward zero would promote
// what it means to sink.
function memoryFactScore(
  fact: MemoryFact,
  scan: MemoryLaneScan,
  signals: { matched: number; entityHit: boolean; cosine: number },
): number {
  const logit = scan.rerank?.get(fact.id);
  const noise = scan.noiseOf(fact.source.itemId);
  if (logit !== undefined) return logit + fact.confidence + Math.log(noise);
  const { matched, entityHit, cosine } = signals;
  // Negative cosine is adverse evidence against the fact itself, not standing the judgment speaks to,
  // so it stays outside the noise multiplication: weighting it toward zero would promote what sinks.
  return (
    (matched + (entityHit ? 2 : 0) + fact.confidence + (cosine > 0 ? cosine : 0) * 3) * noise +
    (cosine > 0 ? 0 : cosine) * 3
  );
}

// The fact's admission score, or undefined when it cannot seat. Dense scoring bridges what lexical
// matching cannot: a constraint whose words are nowhere in the request still cosines high against it.
// The floor keeps noise out when nothing separates; the margin keeps cross-contamination out when
// something does. Lexical and entity admission are precise signals and never read the margin.
function rankMemoryFacts(
  facts: readonly MemoryFact[],
  day: string,
  scan: MemoryLaneScan,
): { fact: MemoryFact; score: number }[] {
  const scored: { fact: MemoryFact; score: number }[] = [];
  for (const fact of facts) {
    if (!eligibleMemoryFact(fact, day)) continue;
    const admission = memoryFactAdmission(fact, scan);
    if (admission !== undefined) scored.push({ fact, score: admission });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

function lexicalMatches(fact: MemoryFact, scan: MemoryLaneScan): { matched: number; entityHit: boolean } {
  const factWords = new Set(contentWords(`${fact.subject} ${fact.object ?? ""}`));
  let matched = 0;
  for (const w of scan.words) if (factWords.has(w)) matched++;
  return { matched, entityHit: scan.names.some((n) => n.length >= 4 && fact.subject.includes(n)) };
}

export function memoryFactAdmission(fact: MemoryFact, scan: MemoryLaneScan): number | undefined {
  // Verdict-confirmed noise is never lane-promoted. The lanes insert seats ahead of organic competition,
  // so a demotion inside the lane cannot correct what the insertion itself causes: sparse admission means
  // even a noise-weighted score near zero ranks within the lane's seats and jumps the pool — the measured
  // post-#1203 residual, adversarial copies seating position 2 for weeks of waves. The 0.25 line is exact:
  // screen and machine suspicion floor there (noiseWeightFrom caps unverdicted weights at 0.25), so only
  // the reader's own verdict can push a weight below it — suspicion still demotes proportionally through
  // the score multiplication, but only the verdict ends promotion. Not a ban: the item still seats
  // organically wherever its weighted fusion standing places it — the lane is an accelerator, and the
  // judgment's first cost is exactly acceleration.
  if (scan.noiseOf(fact.source.itemId) < 0.25) return undefined;
  const { matched, entityHit } = lexicalMatches(fact, scan);
  const cosine = scan.dense?.get(fact.id) ?? 0;
  const logit = scan.rerank?.get(fact.id);
  const cosineOnlyAdmits = cosine >= MEMORY_COSINE_RELEVANT && cosine >= scan.maxCosine - MEMORY_COSINE_MARGIN;
  // The reranker's logit is read through the same relevance bar when no lexical or entity evidence supports
  // the admission: its features are cosine-shaped, and the measured contamination — one source's facts
  // seating across every unrelated probe — does not care which scorer voiced it.
  const admitted =
    logit !== undefined
      ? logit >= 0 && (matched >= 1 || entityHit || cosine >= MEMORY_COSINE_RELEVANT)
      : matched >= 1 || entityHit || cosineOnlyAdmits;
  if (!admitted) return undefined;
  return memoryFactScore(fact, scan, { matched, entityHit, cosine });
}

// The collaborators every push-gate lane needs, threaded as one object instead of 5-8 positional parameters.
interface PushGateCtx {
  s: Session;
  cue: Cue;
  ranked: readonly Scored[];
  pool: Scored[];
  head: number;
  cards: Map<string, Card>;
  at: number;
  byDay: boolean;
}

function semanticSeatEligible(x: Scored, held: ReadonlySet<string>): boolean {
  return (x.semantic ?? 0) > 0 && !held.has(x.item.id) && !bulkMail(x.item);
}

function canClearInForce(card: Card, inForce: readonly CardNames[]): boolean {
  return inForce.some((c) => couldClear(cardNames(card), c));
}

/** Constraint/check-named seats keep their order; the implicit ask's relevance order fills beside them without
 * repeating an item both readings chose. */
function withAskEvidence(named: readonly Scored[], askRanked: readonly Scored[] | undefined, cap: number): Scored[] {
  const items = named.slice();
  if (askRanked) {
    const held = new Set(items.map((x) => x.item.id));
    for (const x of askRanked) {
      if (!held.has(x.item.id)) {
        held.add(x.item.id);
        items.push(x);
      }
    }
  }
  return items.slice(0, cap);
}

export abstract class PartnerVerdict extends PartnerCheck {
  /** Body re-reads preparing card items, by user and item id, so two stores of one snippet share one connector call. */
  private readonly cardHydrating = new Map<string, Promise<ContextItem>>();

  /** Work a lookup left running behind its answer (`syncPollBehind`), for harnesses to wait on. */
  protected addBehind(s: Session, work: Promise<void>): void {
    const all = s.behind ? Promise.all([s.behind, work]).then(() => {}) : work;
    const tracked: Promise<void> = all.finally(() => {
      if (s.behind === tracked) s.behind = null;
    });
    s.behind = tracked;
  }

  /**
   * The user's first sighting by a serving route (`observe` does the same for a first event): their sources are
   * tracked and — with `syncKick` — the backfill starts now, not at the first request or a `session_start` the
   * integrator may never send (D2005, o4-new-user). Routes that only thaw (`ready`: a forget broadcasts it to
   * every worker, so a worker that never served the user must not start their backfill) are not sightings.
   * O(1), no I/O; `track` is idempotent, so later calls cost nothing.
   */
  seen(scope: Scope): void {
    // A sighting before the user's thaw tracks after it settles: `ready` resolves once the owner's restore ran,
    // so `track` meets the sync state the blob restored — never a fresh empty one whose existing record the
    // restore would then skip (and a restored user, already warm, is not kicked again). The deferred call goes
    // to `seenNow`, not `seen`: re-entering `ready` would fetch the shared store a second time on a miss or an
    // outage. A whole-user `forget` that lands while the thaw waits is not undone by this sighting.
    const thawing = this.deps.cache.ready(scope);
    if (thawing !== null) {
      const key = scopeKey(scope);
      void thawing.then(
        () => {
          if (!this.forgotten.has(key)) this.seenNow(scope);
        },
        () => {},
      );
      return;
    }
    this.seenNow(scope);
  }

  /**
   * `pushCandidates` (D236): the push's pool and its constraint-like gate. The pool `readAsk` would read (the first
   * `askReaderPool` distinct items of `ranked`) in its own order; per item, `readerGate`'s constraint test, cards
   * included. A pool with no constraint-like item gives no candidates, as `readerGate` would read none. `byDay`: the
   * push was started by the request's day alone (`pushDaySeats`).
   */
  /**
   * `memorySeats` (D2202): the canonical memory's active facts scored against the request's content words,
   * seated beside the pool as the dense lane is. A fact whose item is still ranked seats that copy; one whose
   * item is buried past the lexical cap — or gone from the cache entirely — rides a synthesized item carrying
   * the fact itself, so a constraint read once keeps surfacing after its document stops ranking (the dormancy
   * inversion the long-horizon benchmark measures: backfill-era items surface 3/13 against 4/6 for fresher
   * ones). Facts are extraction-filtered constraints only, so the lane is precise by construction.
   */
  private memorySeatLane(
    lane: { s: Session; cue: Cue; ranked: readonly Scored[]; at: number },
    held: Set<string>,
  ): Scored[] {
    const { s, cue, ranked, at } = lane;
    const facts = this.deps.cards?.memoryFacts(s.scope);
    if (!facts?.length) return [];
    const words = new Set(contentWords(cue.text).filter((w) => w.length >= 4));
    // Lexical matching is only one of the lane's three signals: a request whose content words are all
    // short ("Can I fly to LA?") still scores by entity hit and dense cosine, which need no words at all.
    if (words.size === 0 && cueNames(cue).names.length === 0 && !s.memoryDense?.size) return [];
    const day = new Date(at).toISOString().slice(0, 10);
    const scan: MemoryLaneScan = {
      words,
      names: cueNames(cue).names.map((n) => n.toLowerCase()),
      dense: s.memoryDense,
      rerank: s.memoryRerank,
      maxCosine: bestEligibleCosine(facts, day, s.memoryDense),
      noiseOf: (itemId) => this.deps.semantic?.noiseWeightOf(s.scope, itemId) ?? 1,
    };
    return this.seatMemoryFacts(rankMemoryFacts(facts, day, scan), { s, ranked, held, at });
  }

  // Provenance copies write one fact apiece for the same statement, so the read dedupes: two seats
  // spent on one constraint said twice are a seat stolen from the constraint that differed. Seats
  // deliver rendered text, so the key is the statement itself: one fact per action means a multi-action
  // card writes several facts that render identically. Action is supersession metadata — it changes
  // what the fact retires, not what its seat says.
  private seatMemoryFacts(
    scored: readonly { fact: MemoryFact; score: number }[],
    lane: { s: Session; ranked: readonly Scored[]; held: Set<string>; at: number },
  ): Scored[] {
    const { s, ranked, held, at } = lane;
    const byId = new Map(ranked.map((x) => [x.item.id, x] as const));
    const seatCtx: MemorySeatCtx = { scope: s.scope, byId, held, cache: this.deps.cache, at };
    const out: Scored[] = [];
    const seated = new Set<string>();
    for (const { fact, score } of scored) {
      if (out.length >= this.config.memorySeats) break;
      const statementKey = memoryStatementKey(fact);
      if (seated.has(statementKey)) continue;
      // Coverage already in the pool counts only when it survives downstream filtering: a held copy that
      // is bulk mail is discarded by candidatesOf after this lane has run, so treating it as the
      // statement's representation would seat nothing while the dedupe hides the deliverable copy.
      if (heldCopyCovers(fact, seatCtx)) {
        seated.add(statementKey);
        continue;
      }
      const copy = liveMemoryCopy(fact, score, seatCtx);
      if (copy) {
        held.add(fact.source.itemId);
        seated.add(statementKey);
        out.push(copy);
        continue;
      }
      const id = `memory:${fact.id}`;
      if (held.has(id)) continue;
      held.add(id);
      out.push(memoryFallbackSeat(fact, id, score));
      seated.add(statementKey);
    }
    return out;
  }

  protected pushGate(s: Session, cue: Cue, ranked: readonly Scored[], byDay = false): PushGate {
    const at = cue.arrived ?? this.now();
    const { pool, cards } = this.pushPool(s, ranked, at);
    // `pushDaySeats` (G1, D1400, D1402): items on a day the request names, whatever their words, seated after the
    // first `pushCandidates` so the check reads them. They are handed only when the check names them
    // (`candidatesOf`): a push with no check hands the pool's other items, as before. Seats go to the best of the
    // day's items outside the first `pushCandidates`, those the pool's tail already holds included: they move up
    // rather than being pushed past the cap by the others.
    const head = Math.min(pool.length, Math.max(0, this.config.pushCandidates));
    const { seated, affiliations } = this.gatherGateSeats({ s, cue, ranked, pool, head, cards, at, byDay });
    if (seated.length === 0 && !byDay) return { pool, like: pool.map((x) => this.constraintLike(x, cards)), cards };
    // The pool as it stood, and its own gate: what a push with no check answer hands (`candidatesOf`), so a seat never
    // opens a hand-out no model judged. A push only the day started has no such hand-out at all.
    const before = pool.slice();
    const unchecked = !byDay && before.some((x) => this.constraintLike(x, cards));
    const seats = new Set(seated.map((x) => x.item.id));
    if (seated.length > 0) this.mergeSeatsIntoPool({ s, cue, ranked, pool, head, cards, at, byDay }, seated, seats);
    const all = pool.map((x) => this.constraintLike(x, cards));
    // A push only the day started (`namesComingDay`) is checked only when one of its seats is itself
    // constraint-like: the day's own evidence, not a pool the request's words happened to fill (D1401).
    const quiet = byDay && !pool.some((x, i) => seats.has(x.item.id) && all[i] === true);
    const like = quiet ? all.map(() => false) : all;
    return { pool, like, seats, before, unchecked, cards, affiliations };
  }

  private gatherGateSeats(ctx: PushGateCtx): { seated: Scored[]; affiliations: Map<string, string> } {
    const { s, cue, ranked, pool, head, at, byDay } = ctx;
    const seated = this.daySeats(s, cue, new Set(pool.slice(0, head).map((x) => x.item.id)));
    const headIds = () => new Set([...pool.slice(0, head), ...seated].map((x) => x.item.id));
    if (this.config.semanticRecall && this.config.semanticSeats > 0)
      seated.push(...this.semanticSeatLane(ctx, headIds()));
    if (this.config.memorySeats > 0 && this.config.cards && this.deps.cards && !byDay)
      seated.push(...this.memorySeatLane({ s, cue, ranked, at }, headIds()));
    if (this.config.pushConstraintStemSeats && this.config.pushCheck && this.deps.checker && !byDay)
      seated.push(...this.stemSeatLane(s, cue, new Set([...pool, ...seated].map((x) => x.item.id)), at));
    const affiliations = new Map<string, string>();
    seated.push(
      ...this.partyOrgSeats(s, cue, new Set([...pool, ...seated].map((x) => x.item.id)), byDay, affiliations),
    );
    return { seated, affiliations };
  }

  // Dense recall's leaders sit beside the word-found pool (`semanticSeats`, D2198): their cosine admitted them
  // rank-relative to their leader, and the check alone decides whether they change the action. The pool's own
  // order is lexical, so the items dense recall exists for — the request's words nowhere in the text — never
  // otherwise reach the head. As the day's seats, ones the head already holds seat nowhere.
  private semanticSeatLane(ctx: PushGateCtx, held: Set<string>): Scored[] {
    const { s, ranked, cards, at } = ctx;
    const dense: Scored[] = [];
    let inForce: CardNames[] | undefined;
    const inForceOnce = () => (inForce ??= this.inForce(s, at));
    for (const x of [...ranked].sort((a, b) => (b.semantic ?? 0) - (a.semantic ?? 0))) {
      if (dense.length >= this.config.semanticSeats) break;
      if (!semanticSeatEligible(x, held)) continue;
      if (this.clearanceBlocksSeat(x, cards, inForceOnce)) continue;
      held.add(x.item.id);
      dense.push(x);
    }
    return dense;
  }

  // The pool's own clearance filter (D1456) reads a seat as it reads a pool member: a lift notice with no
  // hold in force beside it would reach the check alone, the exact reading the filter exists to prevent.
  // Only under `pushStateFilter`, as the pool's own: with the filter off the pool never drops the notice,
  // so the lane must not either.
  private clearanceBlocksSeat(x: Scored, cards: ReadonlyMap<string, Card>, inForceOnce: () => CardNames[]): boolean {
    const card = this.config.pushStateFilter ? cards.get(x.item.id) : undefined;
    if (!(card?.kind === "none" && card.state && CLEARED_STATES.has(card.state))) return false;
    return !canClearInForce(card, inForceOnce());
  }

  /** Verdict-confirmed noise, exactly as the memory lane reads it: weights below 0.25 exist only because
   * the reader judged the item — the screen's prior floors there — so the judgment ends lane promotion.
   * Not a ban: organic scoring is untouched, and the boot-wide re-verdict sweep corrects false verdicts. */
  private verdictedNoise(scope: Scope, itemId: string): boolean {
    return (this.deps.semantic?.noiseWeightOf(scope, itemId) ?? 1) < 0.25;
  }

  private stemSeatLane(s: Session, cue: Cue, have: ReadonlySet<string>, at: number): Scored[] {
    const stemmed = this.rank(s, cue, { ignoreLedger: true, stemOnly: true }).filter(
      (x) =>
        x.matched > 0 &&
        !have.has(x.item.id) &&
        !bulkMail(x.item) &&
        !this.verdictedNoise(s.scope, x.item.id) &&
        !this.contradicts(x, cue),
    );
    const stemCards = this.config.cards
      ? (this.deps.cards?.cardsOf(
          s.scope,
          stemmed.map((x) => x.item.id),
          at,
        ) ?? new Map<string, Card>())
      : new Map<string, Card>();
    return stemmed.filter((x) => this.constraintLike(x, stemCards) && !this.staleSelf(x.item, cue)).slice(0, 2);
  }

  private mergeSeatsIntoPool(ctx: PushGateCtx, seated: readonly Scored[], seats: ReadonlySet<string>): void {
    const { s, pool, head, cards, at } = ctx;
    const cap = Math.max(0, Math.min(this.config.askReaderPool, READER_POOL_CAP));
    const rest = pool.slice(head).filter((x) => !seats.has(x.item.id));
    pool.splice(head, pool.length - head, ...seated, ...rest);
    pool.length = Math.min(pool.length, cap);
    // The cards of the items seated from outside the pool (one lookup an item, as the pool's own).
    const fresh = seated.filter((x) => !cards.has(x.item.id)).map((x) => x.item.id);
    const enricher = this.config.cards ? this.deps.cards : undefined;
    if (enricher && fresh.length > 0) for (const [id, c] of enricher.cardsOf(s.scope, fresh, at)) cards.set(id, c);
  }

  /** One party-org edge's search hits: constraint-bearing candidates with their affiliation evidence and conflicts. */
  private scanOrgHits(
    s: Session,
    edge: { person: string; org: string; kind: string; sourceId: string; ref: string },
    terms: { ids: Uint32Array; n: number },
    have: ReadonlySet<string>,
    cue: Cue,
    now: number,
    found: Map<string, Scored>,
    evidence: Map<string, string>,
    blocks: Set<string>,
  ): void {
    const cache = this.deps.cache;
    const ties = new Set(edge.org.toLowerCase().split(/\s+/));
    for (const h of cache.search(s.scope, terms.ids, terms.n, 48, now)) {
      if (have.has(h.item.id) || bulkMail(h.item) || !cache.containsAll(s.scope, h.doc, terms.ids, terms.n)) continue;
      const x: Scored = { item: h.item, doc: h.doc, sketch: h.sketch, score: 0, matched: 0 };
      if (this.contradicts(x, cue)) continue;
      found.set(h.item.id, x);
      evidence.set(
        h.item.id,
        sanitizeForStore(
          `${edge.person} — ${edge.org} (${edge.kind === "signature" ? "sender-matched signature" : "contact Company field"}, ${edge.sourceId}:${edge.ref})`,
        )
          .replace(/\s+/g, " ")
          .slice(0, 240),
      );
      if (assess(this.frame(cue), h.item, localNow(cue), ties) === "conflict") blocks.add(h.item.id);
    }
  }

  private partyOrgSeats(
    s: Session,
    cue: Cue,
    have: ReadonlySet<string>,
    byDay: boolean,
    affiliations: Map<string, string>,
  ): Scored[] {
    if (!this.config.pushPartyOrgLink || !this.config.pushCheck || !this.deps.checker || byDay) return [];
    const cache = this.deps.cache;
    const vocab = cache.peekVocab(s.scope);
    if (!vocab) return [];
    const now = this.now();
    const orgs = new Set<string>();
    const found = new Map<string, Scored>();
    const blocks = new Set<string>();
    const evidence = new Map<string, string>();
    const people = new Set([
      ...cache.affiliationParties(s.scope, cue.raw),
      ...aliasExpand(cache.aliasTable(s.scope), cue.entities),
    ]);
    for (const person of [...people].slice(0, 8)) {
      for (const edge of cache.partyOrgs(s.scope, person, now)) {
        const org = edge.org.toLowerCase();
        if (orgs.has(org) || orgs.size >= 4) continue;
        orgs.add(org);
        const terms = termIds(edge.org, vocab, false);
        if (terms.n === 0) continue;
        this.scanOrgHits(s, edge, terms, have, cue, now, found, evidence, blocks);
      }
    }
    const candidates = [...found.values()];
    const cards = this.config.cards
      ? (this.deps.cards?.cardsOf(s.scope, [...found.keys()], cue.arrived ?? now) ?? new Map<string, Card>())
      : new Map<string, Card>();
    const seats = candidates
      .filter((x) => this.constraintLike(x, cards) && !this.staleSelf(x.item, cue))
      .sort((a, b) => Number(blocks.has(b.item.id)) - Number(blocks.has(a.item.id)))
      .slice(0, 2);
    for (const x of seats) affiliations.set(x.item.id, evidence.get(x.item.id)!);
    return seats;
  }

  /**
   * `pushDaySeats` (G1, D1400): whether a turn of at least `DAY_START_WORDS` words names a day from today on, within
   * `DAY_START_AHEAD` days, in a window the seats take (`DAY_SEAT_DAYS`): read as the push's lookup reads it
   * (`datedText`, the glossary's English beside the turn). Bounded input; nothing is stored, so the turn is read as
   * written. The word count comes first: most turns end there.
   */
  protected namesComingDay(said: string, at: number, offset: number): boolean {
    const text = head(said, MAX_QUESTION_CHARS);
    let words = 0;
    for (const _ of text.matchAll(/\S+/g)) if (++words >= DAY_START_WORDS) break;
    if (words < DAY_START_WORDS) return false;
    const gloss = this.config.requestGloss ? glossOf(text) : "";
    const read = gloss ? `${text}\n${gloss}` : text;
    const days = timeWindow(datedText(read, at, offset), at, offset, { months: this.config.monthWindows })?.days;
    // Only a window whose items can be seated: a longer one, or a period with no day, would start a push that by
    // construction hands nothing.
    if (!days || days.size === 0 || days.size > DAY_SEAT_DAYS) return false;
    const today = new Date(at + offset * 60_000).toISOString().slice(0, 10);
    const last = new Date(at + offset * 60_000 + DAY_START_AHEAD * 86_400_000).toISOString().slice(0, 10);
    for (const d of days) if (d >= today && d <= last) return true;
    return false;
  }

  /**
   * `pushDaySeats` (G1, D1400): the items on a day the request names that the pool does not hold yet, bulk mail out,
   * at most `pushDaySeats`. None for a request that names no day or a window of more than three (a week's listing
   * is not a seat), or with the switch off.
   */
  private daySeats(s: Session, cue: Cue, have: ReadonlySet<string>, all?: Map<number, number>, weak = false): Scored[] {
    const k = this.config.pushDaySeats;
    const days = cue.time?.days;
    if (k <= 0 || !days || days.size === 0 || days.size > DAY_SEAT_DAYS) return [];
    return this.deps.cache
      .dated(
        s.scope,
        days,
        (item) => have.has(item.id) || bulkMail(item) || this.verdictedNoise(s.scope, item.id),
        this.now(),
        k,
        cue.offset,
        all,
        weak,
      )
      .map((h) => ({ item: h.item, matched: 0, score: 0, sketch: h.sketch, doc: h.doc, dayCls: h.dayCls }));
  }

  /**
   * The lookup's day seats (D1978): the push's `daySeats` applied to the scored pool of a request that names a
   * day, so an availability ask on it ("is Thursday free?", "do I have a clash then?") finds the day's items
   * however they write it — `meta.start`, a span, a written date or weekday, a recurrence. `dayCls` marks every
   * scored item that sits on a named day, for `eligible`'s `onNamedDay` and `grounded`'s day filters.
   */
  private seatDays(s: Session, cue: Cue, scored: Scored[]): void {
    const days = cue.time?.days;
    if (!days || days.size === 0) return;
    const all = new Map<number, number>();
    const seats = this.daySeats(s, cue, new Set(scored.map((x) => x.item.id)), all, true);
    const want = dayKeys(days);
    const clsOf = (item: ContextItem): number | undefined => {
      const f = dayFactsOf(item.title, item.text);
      if (f === 0) {
        if (item.meta?.start !== undefined && days.has(item.meta.start.slice(0, 10))) return 0;
        if (item.meta?.day !== undefined && days.has(dayOf(item.meta.day, cue.offset))) return 2;
        return undefined;
      }
      const c = dayFactsClass(f, days, want, item.updatedAt ?? this.now());
      return c > 0 ? c : undefined;
    };
    for (const x of scored) {
      const c = x.doc !== undefined ? all.get(x.doc) : undefined;
      const cls = c ?? clsOf(x.item);
      if (cls !== undefined) x.dayCls = cls;
    }
    for (const seat of seats) scored.push(seat);
  }

  /**
   * `pushCheck` (D500): the push check's answer for this pool, or null (off, unwired, no constraint-like item or no
   * request text). Waits at most `pushCheckWaitMs`; a check
   * that answers later is kept on the session, so a second pass over the same pool (`readerPushBehind`) reads it
   * with no call. The call runs on the session's signal: it ends with the session, not with the wait.
   */
  protected async checkPush(
    s: Session,
    cue: Cue,
    gate: PushGate,
    forRequest?: number,
    deadline?: number,
    readOpts: { implicitAsk?: boolean; askRanked?: readonly Scored[] } = {},
  ): Promise<PushCheckRead | null> {
    const checker = this.deps.checker;
    if (!this.config.pushCheck || !checker) return null;
    const like = gate.like.some(Boolean);
    if (!like) return null;
    const request = sanitizeForStore(cue.raw);
    if (!request.trim()) return null;
    const today = localDay(this.now(), this.deps.cache.offsetOf(s.scope));
    const sheet = this.sheetOf(s, cue, today);
    const focus = readerFocus(cue.raw);
    const read = gate.pool.slice(0, Math.min(this.config.pushCheckItems, CHECK_MAX_ITEMS));
    if (readOpts.implicitAsk && readOpts.askRanked) {
      const held = new Set(read.map((x) => x.item.id));
      for (const x of readOpts.askRanked) {
        if (read.length >= Math.min(this.config.pushCheckItems, CHECK_MAX_ITEMS)) break;
        if (!held.has(x.item.id)) {
          held.add(x.item.id);
          read.push(x);
        }
      }
    }
    const input = {
      request,
      items: read.map((x) => {
        const item = readerItem(x.item, focus, x.memoryFact ? gate.cards.get(x.item.id) : undefined, {
          // A question's answer-axis judgment reads further into the item than the action window (D2300).
          chars: readOpts.implicitAsk ? this.config.pushCheckAskItemChars : this.config.pushCheckItemChars,
          entities: cue.entities,
        });
        const evidence = gate.affiliations?.get(x.item.id);
        return evidence ? { ...item, affiliation: evidence } : item;
      }),
      today,
      ...(this.config.pushCheckedFacts ? { checkedFacts: true } : {}),
      ...(this.config.pushCheckedWhy ? { checkedWhy: true } : {}),
      ...(readOpts.implicitAsk ? { implicitAsk: true } : {}),
      providerSort: this.config.pushCheckProviderSort,
      ...(sheet.length > 0 ? { sheet, ...(this.config.pushCheckSheetRefs ? { sheetRefs: true } : {}) } : {}),
      cacheKey: userCacheKey(s.scope),
    };
    const key = checkKey(input);
    const ids = sheet.map((c) => c.id);
    const withSheet = (r: PushCheckRead): PushCheckRead => (ids.length > 0 ? { ...r, sheet: ids } : r);
    // A kept answer read this sheet too: a card landing or expiring between passes asks again.
    const affiliationKey = read.map((x) => gate.affiliations?.get(x.item.id) ?? "").join("");
    const context = affiliationKey ? `\n${createHash("sha256").update(affiliationKey).digest("hex")}` : "";
    const asked =
      (readOpts.implicitAsk ? "ask\n" : "") +
      context +
      (sheet.length > 0
        ? `${input.today}\n${request}\n${createHash("sha256").update(sheetText(sheet)).digest("hex").slice(0, 16)}`
        : `${input.today}\n${request}`);
    const checks: Map<string, KeptCheck> = (s.pushChecks ??= new Map());
    // A settled check of this request that read every item of this pool, unchanged, answers it with no call: a second
    // pass (`readerPushBehind`) often only reorders the pool or drops an item.
    const items = input.items.slice(0, CHECK_MAX_ITEMS);
    for (const kept of checks.values()) {
      const yes = kept.settled?.yes;
      if (!yes || kept.asked !== asked || !items.every((it) => kept.marks.get(it.id) === itemMark(it))) continue;
      // An answer that named its most (5) may have left out items a fresh read of a smaller pool would name.
      if (yes.size >= 5 && items.length < kept.marks.size) continue;
      return withSheet({
        yes: new Set(items.filter((it) => yes.has(it.id)).map((it) => it.id)),
        ...(kept.settled?.changes ? { changes: kept.settled.changes } : {}),
        ...(kept.settled?.facts ? { facts: kept.settled.facts } : {}),
        ...(kept.settled?.rules ? { rules: kept.settled.rules } : {}),
        ...(kept.settled?.answers !== undefined ? { answers: kept.settled.answers } : {}),
        marks: kept.marks,
        costUsd: 0,
        called: false,
        overBudget: false,
      });
    }
    let kept = checks.get(key);
    const fresh = !kept;
    if (!kept) {
      const entry: KeptCheck = {
        asked,
        ...(forRequest !== undefined ? { request: forRequest } : {}),
        marks: new Map(items.map((it) => [it.id, itemMark(it)])),
        read: checker.check(s.scope, s.key, input, s.abort.signal),
      };
      void entry.read.then((r) => (entry.settled = r));
      kept = entry;
      checks.set(key, entry);
      capOldest(checks, CHECK_KEPT);
    }
    const running = kept.read;
    let waitMs = this.config.pushCheckWaitMs;
    const remaining = deadline === undefined ? 0 : deadline - performance.now() - 25;
    const expected = checker.expectedLatencyMs();
    if (this.config.pushCheckAdaptiveWait && remaining >= waitMs && expected > 0) {
      waitMs = Math.min(remaining, Math.max(waitMs, expected + 50));
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((done) => {
      timer = setTimeout(() => done(null), waitMs);
    });
    try {
      const got = await Promise.race([running, late]);
      // A check this pass did not start (a second pass reading the first's) cost this pass nothing.
      if (got)
        return withSheet(
          fresh ? { ...got, marks: kept.marks } : { ...got, costUsd: 0, called: false, marks: kept.marks },
        );
      // Past the wait: the call goes on behind; the pass that started it traces it when it settles ("check-late"),
      // even after the session closed (the call was paid for), so traces sum to the calls made.
      if (fresh) {
        const t0 = performance.now();
        const requestAt = forRequest ?? s.requests;
        void running.then(
          (r) => {
            if (r.called) this.traceCheck(s, r, t0);
            void this.deliverLateCheck(s, cue, gate, r, requestAt);
          },
          () => undefined,
        );
      }
      return withSheet({ yes: null, costUsd: 0, called: false, overBudget: false, late: true });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * `pushCheckSheet` (F5): the user's rule sheet, at most `pushCheckSheet` of their constraint cards made before the
   * request (no `none` or `preference` card, none whose span ended before `today`), one a statement (the newest
   * item's), newest items first; only items still cached, no bulk mail. No model call and no source call: the card
   * store and the cache, both the user's own.
   */
  private sheetOf(s: Session, cue: Cue, today: string): SheetCard[] {
    const n = Math.min(this.config.pushCheckSheet, SHEET_MAX_CARDS);
    const cards = this.deps.cards;
    if (n <= 0 || !this.config.cards || !cards) return [];
    const ids = cards.carded(s.scope);
    if (ids.length === 0) return [];
    const now = this.now();
    const rows: { id: string; card: Card; item: ContextItem; at: number }[] = [];
    for (const [id, card] of cards.cardsOf(s.scope, ids, cue.arrived ?? now)) {
      if (card.kind === "none" || card.kind === "preference") continue;
      if (card.end !== undefined && card.end < today) continue;
      const item = this.deps.cache.get(s.scope, id, now);
      if (!item || bulkMail(item)) continue;
      rows.push({ id, card, item, at: item.updatedAt ?? 0 });
    }
    rows.sort((a, b) => {
      if (b.at - a.at !== 0) return b.at - a.at;
      if (a.id < b.id) return -1;
      if (a.id > b.id) return 1;
      return 0;
    });
    const out: SheetCard[] = [];
    const said = new Set<string>();
    for (const { id, card, item } of rows) {
      const statement = sanitizeForStore(card.statement);
      const key = statement.toLowerCase().replace(/\s+/g, " ").trim();
      if (!key || said.has(key)) continue;
      said.add(key);
      // A heavy user's rules do not fit: the newest `n` of them speak on neutral requests more than main does
      // (F5 §11d, D1183), so the check reads the pool alone, as without a sheet.
      if (out.length >= n) return [];
      out.push({
        id,
        kind: card.kind,
        statement,
        title: sanitizeForStore(item.title),
        source: sanitizeForStore(item.sourceId),
        ...(card.start ? { start: card.start } : {}),
        ...(card.end ? { end: card.end } : {}),
      });
    }
    return out;
  }

  /**
   * `pushCheckLate` (D2082): a check that answered past `pushCheckWaitMs` still serves the request it read — while
   * that request stays the session's latest, the items it named that no delivery carried go out on the session's
   * `pending` queue, so the agent takes them at its next event instead of a paid-for answer serving nothing
   * (lh10: 98% of check calls settled late). An item already delivered is left out (`isFresh`), copies are
   * re-verified on the wire (`deliverChecked`), and a session that closed or moved to a newer request gets nothing.
   */
  private async deliverLateCheck(
    s: Session,
    cue: Cue,
    gate: PushGate,
    r: PushCheckRead,
    requestAt: number,
  ): Promise<void> {
    try {
      if (!r.yes?.size || s.closed || s.requests !== requestAt) return;
      // The check's answer goes through the same filters the in-time push applies (`candidatesOf`: look-alikes,
      // stale siblings, bulk mail, the candidates cap) — a named item the rules would have kept out stays out —
      // and an item already delivered is left out (`isFresh`).
      const undelivered = this.candidatesOf(s, cue, gate, { check: r }).items.filter((x) =>
        s.ledger.isFresh(x.item.id, s.turn),
      );
      if (undelivered.length === 0) return;
      // `deliverChecked`'s re-reads take a moment: `was` is what the ledger held before them (its own kept-guard
      // drops items marked meanwhile), and `replaced` what its own marks replace — captured at mark time, so a
      // newer request's delivery landing during the await is never rolled back as if it were ours (review).
      const was = new Map(undelivered.map((x) => [x.item.id, s.ledger.entry(x.item.id)] as const));
      const replaced = new Map<string, LedgerEntry | undefined>();
      // The checked frame: `build` marks every item it cites, so a packet cut by the ordinary byte cap
      // would suppress items its text never carried; the lead says a check read the items.
      const injection = await this.deliverChecked(
        s,
        undelivered,
        "proactive",
        `candidates:${cue.id}`,
        cue,
        was,
        this.checkedFrame(false, r),
        replaced,
      );
      if (injection === null) return;
      if (s.closed || s.requests !== requestAt) {
        // A session that closed or moved to a newer request during the re-reads gets no packet — and keeps the
        // marks undone too: the agent never saw the items, so they stay deliverable to what it asks next. Only
        // what `build` marked (`replaced`) is rolled back — an item verify dropped carries another delivery's
        // mark, which stands.
        const marked = undelivered.filter((x) => replaced.has(x.item.id));
        if (this.keepUndo(s, injection, marked, replaced)) this.withdraw(s, injection);
        return;
      }
      this.queuePending(s, injection);
    } catch {
      // Best-effort: a late check's delivery must never break the session it serves.
    }
  }

  /** `pushCheck` (D500): a check's call that no push trace carries (late, or its session closed), traced alone. */
  protected traceCheck(s: Session, r: PushCheckRead, t0: number): void {
    this.trace(s, {
      sessionId: s.id,
      turn: s.turn,
      event: "user_message",
      decision: "check-late",
      reason: "push check",
      latencyMs: Math.round(performance.now() - t0),
      sourceCalls: 0,
      modelCalls: 1,
      costUsd: r.costUsd,
      checkCalls: 1,
      checkCostUsd: r.costUsd,
      itemIds: [],
    });
  }

  /**
   * `pushCandidates` (D236): the push's candidates for the agent to judge, with no model call: the gate's pool, bulk
   * mail out, the first `pushCandidates` of them; none when no pooled item is constraint-like. (Constraint-like items
   * first lost 27 points of hidden facts live: D236.) With a `pushCheck` answer (D500), the pool's items it named
   * instead, in the pool's order, and none when it named none.
   */
  protected candidatesOf(
    s: Session,
    cue: Cue,
    gate: PushGate,
    selection: {
      check?: PushCheckRead | null;
      /** An implicit ask's relevance-ranked seats, used once the push's own opening gate opens. */
      askRanked?: readonly Scored[];
    } | null = {},
  ): {
    items: Scored[];
    pool: Scored[];
    unsettled?: Anchors;
    lookup?: "named" | "head";
    checked?: boolean;
  } {
    const { check = null, askRanked } = selection ?? {};
    const { like } = gate;
    // A check that names nothing sends no packet (D500, silent, D828): that is how the push stays silent on a request
    // with nothing to add.
    const yes = check?.yes ?? null;
    const pool = gate.pool;
    const reported = pool;
    // `pushCheckSheet` (F5): the items of the sheet's rules the check named, after the pool's (current copies only).
    const ruled = yes && check?.rules?.size ? this.ruledItems(s, check.rules, pool) : [];
    if (reported.length === 0 && ruled.length === 0) return { items: [], pool };
    // `pushDaySeats`: a seat is the check's to name. With no answer (no checker, a late or failed check) the push
    // hands what it would have handed with no seats: the pool as it stood, behind that pool's own gate.
    // A look-alike that contradicts the request's anchors (another identifier's, last year's, another
    // organisation's) leaves the pool the push can hand (D1970).
    const open = (yes === null && gate.before ? gate.before : reported).filter(
      (x) => !bulkMail(x.item) && !this.contradicts(x, cue),
    );
    // Last year's look-alike beside this year's record about the named thing: when the pool's entity-anchored
    // items carry a newer record, one dated only earlier is the stale sibling — the same rule `linked` keeps
    // between a companion and its pick, applied between the pool's own items (the request need not name a year:
    // `requestYear` has nothing to be stale against, so `contradicts` never saw it). `staleSibling` covers the
    // document that itself reads stale too: declared superseded or expired, its deadline past.
    // The rule applies per request entity, not across the whole request: a request naming two subjects never
    // lets one's newer record date the other's, and when the check ruled on the pool only items it approved
    // date anything — a newer record it rejected must not suppress the older one it handed.
    // Learned pre-clearance (D2203): when the reranker scored this pass, its squashed logit is a calibrated
    // relevance verdict the tiny model makes in microseconds — measured offline at a separation the check's
    // own 4b judgment never approaches (positives mean +2.5, noise mean −6.1), and the in-pool-but-not-handed
    // failures trace to the check declining items it can see. A strongly positive score therefore counts as
    // named: the check's residual work is what the logit cannot read — currency, conflict — not a second,
    // weaker pass over the same question. The sigmoid's .88 is the logit's own strong-evidence point (+2).
    const precleared = (x: Scored): boolean => this.deps.reranker !== undefined && (x.semantic ?? 0) >= 0.88;
    const approved =
      yes === null
        ? () => true
        : (x: Scored) => yes.has(x.item.id) || precleared(x) || ruled.some((r) => r.item.id === x.item.id);
    const staleOf = this.staleSibling(s, cue, cue.entities, open, (x) => x.entity === true && approved(x));
    const staleSibling = (x: Scored) => this.staleSelf(x.item, cue) || (x.entity === true && staleOf(x.item));
    const current = open.filter((x) => !staleSibling(x));
    // The answer axis can approve evidence from either reading of the request: the ask's relevance order first,
    // then push-pool items it missed. With no checker answer the evidence fails open to that order under the
    // candidates' ordinary hygiene; with an answered implicit-ask check only its `ans` ids seat.
    let askEvidence: Scored[] | undefined;
    if (askRanked) {
      const ordered: Scored[] = [];
      const held = new Set<string>();
      for (const x of [...askRanked, ...current]) {
        if (!held.has(x.item.id)) {
          held.add(x.item.id);
          ordered.push(x);
        }
      }
      const clean = ordered.filter((x) => !bulkMail(x.item) && !this.contradicts(x, cue) && !staleSibling(x));
      askEvidence = check?.answers !== undefined ? clean.filter((x) => check.answers!.has(x.item.id)) : clean;
    }
    // Relevance-triggered delivery (D2204): the constraint-like gate is the alert system's holdover — a push
    // exists to hand what changes the action, so non-constraint facts never deliver no matter their rank
    // (measured: pool-rank-1 hidden facts unhanded in every checker-less row without a pooled constraint).
    // When the reranker scored this pass, a strongly positive score IS the tie the gate always asked for:
    // the item is evidence the request's answer exists, which is what a proactive push is for.
    const strong = (x: Scored): boolean => this.deps.reranker !== undefined && (x.semantic ?? 0) >= 0.88;
    // The window lanes' own evidence opens the gate (D2256): the synthesis and spend floors exist exactly
    // because the enumeration's words never lexically tie its items — "what meetings do I have in December?"
    // shares at most "meetings" with the window's events, whose ISO dates the month name never matches — so
    // constraint-likeness and term ties both read nothing while the window's events sit floored in the pool.
    // Measured on the real corpus through the push path: the ask's own composition seated the window's events
    // while the push handed nothing at all, and the agent honestly disclaimed calendar access. The phrasing
    // the lanes key on is the question's own, so their items can only exist where the user asked.
    const gated =
      (gate.unchecked ?? like.some(Boolean)) ||
      current.some(strong) ||
      current.some((x) => x.timedSynthesis === true || x.spendWindow === true);
    const named = [...current.filter((x) => yes?.has(x.item.id) || precleared(x)), ...ruled];
    if (this.config.pushCheckedWhy && check?.changes) {
      const order = new Map([...check.changes.keys()].map((id, i) => [id, i]));
      named.sort((a, b) => (order.get(a.item.id) ?? Infinity) - (order.get(b.item.id) ?? Infinity));
    }
    let items: typeof named = [];
    // An implicit ask's evidence is additive beside what the action check names: the check still vets
    // constraints and the lanes that need it, but its background reading cannot veto the question's answer.
    if (yes) items = withAskEvidence(named, askEvidence, this.config.pushCandidates);
    else if (gated && askEvidence) items = askEvidence.slice(0, this.config.pushCandidates);
    else if (gated)
      items = current
        // A gated push still hands only what is actually tied: one shared word ("Thursday") is filler that
        // ranked high on a common term, never an answer (D1970).
        // `strong` beside the lexical ties: the dense lane's whole point is retrieval past zero shared
        // words ("home cover" for "contents insurance"), which matched>=2 would filter back out (D2204).
        .filter(
          (x) =>
            x.matched >= 2 ||
            x.entity === true ||
            x.timedSynthesis === true ||
            x.spendWindow === true ||
            strong(x) ||
            namesRef(this.frame(cue), x.item),
        )
        .slice(0, this.config.pushCandidates);
    // `pushLookup` (D1252): the check answered and named nothing (a non-null empty answer: this pass's call, a reused
    // or a late one read by `readerPushBehind`'s second pass; a failed, late-unread or unwired check is null), so the
    // push would be silent; the pool's records that name the request's anchors go out for reference instead, or with
    // `pushLookupAny` the pool's head when none does (`lookupHead`: its lead must not claim they name the request).
    let lookup = false;
    let lookupHead = false;
    // Only on the session's first request: later ones carry the session's own context, and there the records saved
    // the agent almost no search but stayed in its transcript (D1252's days run: agent $ +0.015/1k, −0.08 calls).
    if (yes && yes.size === 0 && !askRanked && this.config.pushLookup > 0 && s.requests <= 1) {
      const a = this.requestAnchors(s.scope, cue.entities, cue);
      // Only plain records: a constraint-like item here is one the check read and judged not to change the request
      // (a look-alike), and handed as reference the agent raised it anyway (round 5: the ISA look-alike on 4 of 4
      // control seeds). What the agent looks up on a silent turn is the meeting, the contact, the thread.
      const flagged = new Set(reported.filter((x, i) => like[i]).map((x) => x.item.id));
      const plain = current.filter((x) => !flagged.has(x.item.id));
      const named = plain.filter((x) => anchored(x.item, a));
      lookupHead = named.length === 0 && this.config.pushLookupAny;
      items = (lookupHead ? plain : named).slice(0, this.config.pushLookup);
      lookup = items.length > 0;
    }
    // `askNudge` (D316): the handed items hold none that names every kind of anchor the request has.
    let unsettled: Anchors | undefined;
    let anchors: Anchors | undefined;
    const fewer = this.config.pushCandidatesSettled;
    if ((this.config.askNudge || fewer > 0) && items.length > 0 && !lookup) {
      anchors = this.requestAnchors(s.scope, cue.entities, cue);
      const handed = items.map((x) => x.item);
      if (!settles(handed, anchors)) {
        if (this.config.askNudge && (!this.config.askNudgeDeep || this.anchoredPast(pool, items, anchors)))
          unsettled = anchors;
      } else if (
        fewer > 0 &&
        // `enumerationUncut` off (the lane ablation, D2350): an enumeration or first/earliest ask is cut as any other.
        !(
          this.config.enumerationUncut &&
          /\bhow (?:many|much)\b|\blist (?:all|every)\b|\bevery (?:payment|receipt|invoice|meeting)\b|\bfirst\b|\bearliest\b/i.test(
            cue.raw,
          )
        )
      ) {
        // `pushCandidatesSettled` (D400, D404): a request its anchors settle gets fewer candidates, never losing the
        // first one that settles it. Never for an enumeration (D2257): "how many times did I pay OpenRouter?" is
        // answered by the complete set — measured on the real corpus, the settling receipt cut the packet to two
        // and the count the agent gave was the packet's size, not the truth's; the same truncation reads a month's
        // spend short wherever the window holds more receipts than the cut.
        items = items.slice(0, settledCut(handed, anchors, fewer));
      }
    }
    // The arguments are built only when the lab's hook is wired (an optional call evaluates none otherwise).
    const read = anchors;
    let checkOutcome: "yes" | "none" | "late" | "failed";
    if (yes) checkOutcome = "yes";
    else if (!check) checkOutcome = "none";
    else if (check.late) checkOutcome = "late";
    else checkOutcome = "failed";
    this.deps.onPushPool?.({
      sessionId: s.id,
      pool: reported.map((x) => x.item.id),
      constraintLike: reported.length > like.length ? [...like, ...reported.slice(like.length).map(() => false)] : like,
      handed: items.map((x) => x.item.id),
      ...(this.config.askNudge ? { unsettled: unsettled !== undefined } : {}),
      ...(read
        ? {
            anchored: reported.map((x) => anchored(x.item, read)),
            anchorKinds: { entities: read.entities.length, day: hasDay(read) },
          }
        : {}),
      ...(this.config.pushCheck && this.deps.checker
        ? {
            // What the check said: an answer naming nothing is still "yes".
            check: checkOutcome,
            ...(yes ? { checked: reported.map((x) => yes.has(x.item.id)) } : {}),
            ...(check?.called ? { checkCalled: true } : {}),
            ...(check?.sheet ? { sheet: [...check.sheet] } : {}),
          }
        : {}),
      // `pushLookup` (D1252): `handed` is reference records, not checked candidates.
      ...(lookup ? { lookup: lookupHead ? "head" : "named" } : {}),
    });
    return {
      items,
      pool,
      ...(unsettled ? { unsettled } : {}),
      ...(lookup ? { lookup: lookupHead ? "head" : "named" } : {}),
      // `pushCheckedCandidates` (D2083): a check answer decided the packet — its items carry CHECKED_LEAD, not
      // the unchecked candidates' hedge (a lookup packet keeps its own frame regardless).
      ...(yes !== null ? { checked: true } : {}),
    };
  }

  /** `pushCheckSheet` (F5): the cached items a check's named rules stand for, not already in the pool, no bulk mail. */
  private ruledItems(s: Session, ids: ReadonlySet<string>, pool: readonly Scored[]): Scored[] {
    const inPool = new Set(pool.map((x) => x.item.id));
    const now = this.now();
    const out: Scored[] = [];
    for (const id of ids) {
      if (inPool.has(id)) continue;
      const item = this.deps.cache.get(s.scope, id, now);
      if (item && !bulkMail(item)) out.push({ item, score: 0, matched: 0, sketch: null });
    }
    return out;
  }

  /**
   * `askNudgeDeep` (D460, D461): whether the pool past the handed candidates holds an item the ask's deeper look would
   * list (not bulk mail, holding one of the request's anchors), judged on the pool's copies as ranked.
   */
  private anchoredPast(pool: readonly Scored[], handed: readonly Scored[], anchors: Anchors): boolean {
    const ids = new Set(handed.map((x) => x.item.id));
    return pool.some((x) => !ids.has(x.item.id) && !bulkMail(x.item) && anchored(x.item, anchors));
  }

  /**
   * A request's anchors (D2009): its entities expanded through the user's alias table (`aliasExpand`), so a person
   * asked for by full name anchors to items naming them by surname and vice versa.
   */
  private requestAnchors(scope: Scope, entities: readonly string[], cue: Cue): Anchors {
    return anchorsOf(
      aliasExpand(this.deps.cache.aliasTable(scope), entities),
      cue.time?.days ?? null,
      cue.raw,
      cue.offset,
    );
  }

  /** `planConflict` (D301): the request the push ran for, kept so items stored later are checked against it. */
  protected noteActed(s: Session, cue: Cue): void {
    if (s.closed) return;
    const acted = (s.acted ??= []);
    acted.push(cue);
    if (acted.length > PLAN_REQUESTS) acted.shift();
    const key = scopeKey(s.scope);
    let set = this.acting.get(key);
    if (!set) this.acting.set(key, (set = new Set()));
    set.add(s);
  }

  /**
   * `readerReuse` (D193): the push's verdict for an ask made in the same request (no newer user message), cut
   * to the ask's pool: its bearings and rejections on items the push read with the same content. `all` says whether
   * the push read every candidate of this pool. "late" when the push's reading is not in within `waitMs`; null when
   * there is nothing to reuse (no push in this request, or it gave no verdict), and the ask reads as usual.
   */
  protected async reusePush(
    s: Session,
    pool: readonly Scored[],
    main: string,
    waitMs: number,
  ): Promise<{ verdict: ReaderVerdict; all: boolean } | "late" | null> {
    if (!this.config.readerReuse || !this.config.readerPush) return null;
    const prior = s.pushRead;
    // Only an ask read against the push's own request: one that acts on its own is another request.
    if (!prior || prior.request !== s.requests || prior.main !== main) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const v = await Promise.race([
      prior.verdict,
      new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), Math.max(0, waitMs)))),
    ]).finally(() => clearTimeout(timer));
    if (v === "late") return "late";
    if (!v) return null;
    // An item the push flagged whose copy changed since it read it (the push's own re-read, D192, or another): its
    // bearing was of the old copy, so the ask reads the current one with a call of its own.
    const now = new Map(pool.map((x) => [x.item.id, cardKey(x.item)]));
    if (v.bears.some((b) => now.has(b.id) && now.get(b.id) !== prior.hashes.get(b.id))) return null;
    const same = new Set(pool.filter((x) => prior.hashes.get(x.item.id) === cardKey(x.item)).map((x) => x.item.id));
    return {
      verdict: {
        bears: v.bears.filter((b) => same.has(b.id)),
        rejected: (v.rejected ?? []).filter((id) => same.has(id)),
        checked: same.size,
      },
      all: same.size === pool.length,
    };
  }

  /**
   * `intent` (D87): an ask's pool with its intent hits fused in. The pool (its rule paths' order) and the intent hits
   * (their requests' order) are fused by weighted reciprocal rank, 1/(k+rank) for the pool and `intentWeight`/(k+rank)
   * for the intent list, ties in the pool's order. An item in both lists is kept once and scores both.
   */
  protected fuseIntent(pool: Scored[], scored: readonly Scored[], intents: ReadonlyMap<string, IntentFind>): Scored[] {
    const k = ASK_FUSE_K;
    const w = this.config.intentWeight;
    const fused = new Map<Scored, { score: number; first: number }>();
    pool.forEach((x, i) => fused.set(x, { score: 1 / (k + i), first: i }));
    for (const x of scored) {
      const f = intents.get(x.item.id);
      if (!f) continue;
      const add = w / (k + f.rank);
      const e = fused.get(x);
      if (e) e.score += add;
      else fused.set(x, { score: add, first: pool.length + f.rank });
    }
    const order = [...fused].sort((a, b) => b[1].score - a[1].score || a[1].first - b[1].first).map(([x]) => x);
    return order;
  }

  /**
   * Drops everything held for a user, or for one of their sources (a revoked connector): cached items, source-map
   * rows, and the user's live sessions (their windows and queued injections hold content). In-flight lookups are
   * aborted, and their results discarded.
   */
  /** Users a whole-user `forget` dropped, so a sighting deferred behind their thaw does not track them again. */
  protected override readonly forgotten = new Set<string>();

  /**
   * The newest record (`docSpan`) an item already handed in this session carries, among those sharing a
   * request entity (whole content words of one in the delivery's kept terms): the reference a stale
   * same-entity sibling is judged against once the newer record has itself left the pool (delivered is
   * not fresh, so it stops ranking) — without it last year's notice goes out a turn after this year's did.
   */
  private deliveredEntitySpans(s: Session, cue: Cue): Map<string, [number, number]> {
    const entities = cleanEntities(cue.entities)
      .map((e) => (e.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !isStopword(w)))
      .filter((words) => words.length > 0);
    const out = new Map<string, [number, number]>();
    for (const d of s.delivered ?? []) {
      for (const words of entities) {
        if (!words.every((w) => d.terms.includes(w))) continue;
        const key = words.join(" ");
        const span = d.span ?? null;
        if (span === null) {
          // Deliveries recorded before spans were kept still date their entity by `years`.
          let n = 0;
          for (const y of d.years) if (y > n) n = y;
          if (n > 0 && (out.get(key)?.[0] ?? 0) < Date.UTC(n, 0, 1))
            out.set(key, [Date.UTC(n, 0, 1), Date.UTC(n + 1, 0, 1)]);
          continue;
        }
        const have = out.get(key);
        if (have === undefined || span[0] > have[0]) out.set(key, span);
      }
    }
    return out;
  }

  /**
   * Whether the item itself reads stale: it declares its own death ("[OLD]", "(superseded)", "no longer
   * valid") or the deadline it names is already past. When the request asks for an old or previous state
   * the stale copy is the answer (`ASKS_OLD`), so nothing counts as stale.
   */
  protected staleSelf(item: ContextItem, cue: Cue): boolean {
    // A request that names its own year asks for that year's record: whatever state it is in now is the
    // answer. The year is the raw text's alone — "today" resolving to a day of this year is no exemption.
    if (ASKS_OLD.test(cue.raw)) return false;
    const r = staleOf(item, item.updatedAt ?? cue.at);
    // A dated ask looks up the period's records, so a deadline since passed is no staleness; a record that
    // declares itself dead is dead whatever day the ask names, though (D2060) — "Cancelled: Hotel Alfama"
    // is no more the booking "move my Lisbon flight on 12 November" wants than it is an undated ask's.
    if (cue.raw.match(YEARS) !== null || MONTH_NAME.test(cue.raw)) return r.declared;
    return r.declared || (r.expiry !== null && r.expiry <= cue.at);
  }

  /** Per-entity phrase words and the anchored entity indexes of an item, read once for a pool scan. */
  private entityAnchorer(
    s: Session,
    cue: Cue,
    entities: readonly string[],
  ): { phrases: string[][]; anchoredOf: (item: ContextItem) => number[] } {
    const phrases = entities.map((e) => (e.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !isStopword(w)));
    const anchorsPer = entities.map((e) => this.requestAnchors(s.scope, [e], cue));
    return {
      phrases,
      anchoredOf: (item) =>
        entities
          .map((e, i) =>
            phrases[i]!.length > 0 && (titleNames([e], item) === "whole" || namesEntity(item, anchorsPer[i]!)) ? i : -1,
          )
          .filter((i) => i >= 0),
    };
  }

  /**
   * The stale-sibling predicate for a request's entities (D1982, generalized to `docSpan`): an item dated
   * earlier than the newest record the pool (or a delivered item, `deliveredEntitySpans`) carries for
   * every entity it anchors to — last year's notice beside this year's, the January statement beside
   * March's — and an item that declares itself dead or whose named deadline has passed. A request naming
   * its own year asks for that year's record, so the sibling rule is for the yearless case only; a timed
   * item (`meta.start`) is a dated occurrence, not a record, and never the stale sibling.
   * `peers` are the items a newer record may be found among (the same pool `stale` runs on), `approve` the
   * pass's own gate on which of them may date anything (a newer record a check rejected must not suppress
   * the older one it handed).
   */
  protected staleSibling(
    s: Session,
    cue: Cue,
    entities: readonly string[],
    peers: readonly Scored[],
    approve: (x: Scored) => boolean = () => true,
  ): (item: ContextItem) => boolean {
    if (!this.config.staleSibling) return () => false;
    const { phrases, anchoredOf } = this.entityAnchorer(s, cue, entities);
    const yearless = cue.raw.match(YEARS) === null && !MONTH_NAME.test(cue.raw);
    const deliveredSpans = yearless ? this.deliveredEntitySpans(s, cue) : new Map<string, [number, number]>();
    // `anchorRarity` (D2297): supersession reads only the entities whose evidence discriminates — the idf of
    // the entity's rarest term against the best the query offers, exactly as the sender bonus reads it
    // (D2296). A corpus-ubiquitous entity — the mailbox owner's own name, borne by 80% of a 675-mail corpus
    // measured offline — anchors nearly every item, and some bearer is always newer, so every older item was
    // its sibling: the unique mail matching eight of the question's nine terms staled out of the pool while
    // noise a quarter its score stayed fresh. An entity worth less than a quarter of the request's best term
    // forms no thread a newer record can supersede within; a query with no known terms keeps them all.
    const vocab = this.deps.cache.peekVocab(s.scope);
    let queryTop = 0;
    const entityTop = entities.map((e) => {
      if (!vocab) return 0;
      const t = termIds(e, vocab, false);
      let top = 0;
      for (let i = 0; i < t.n; i++) top = Math.max(top, this.deps.cache.idfOf(s.scope, t.ids[i]!));
      return top;
    });
    if (vocab) {
      const tq = termIds(cue.text, vocab, false);
      for (let i = 0; i < tq.n; i++) queryTop = Math.max(queryTop, this.deps.cache.idfOf(s.scope, tq.ids[i]!));
    }
    const anchored = entities.map((_, i) => queryTop <= 0 || entityTop[i]! >= queryTop / 4);
    // Per entity, the newest start among the pool's approved, anchored, not-self-stale records: a newer
    // record itself declared dead cannot make anything its sibling.
    const newestE = entities.map((e, i) => {
      if (!yearless || !anchored[i]) return -Infinity;
      let n = -Infinity;
      const d = cleanEntities([e])[0] !== undefined ? deliveredSpans.get(phrases[i]!.join(" ")) : undefined;
      if (d !== undefined) n = d[0];
      for (const x of peers)
        if (approve(x) && !this.staleSelf(x.item, cue) && anchoredOf(x.item).includes(i)) {
          const span = docSpan(x.item, x.item.updatedAt ?? cue.at);
          if (span !== null && span[0] > n) n = span[0];
        }
      return n;
    });
    return (item: ContextItem) => {
      if (item.meta?.start !== undefined) return false;
      if (!yearless || ASKS_OLD.test(cue.raw)) return false;
      const span = docSpan(item, item.updatedAt ?? cue.at);
      if (span === null) return false;
      const an = anchoredOf(item);
      return an.length > 0 && an.every((i) => span[1] <= newestE[i]!);
    };
  }

  /**
   * Whether the candidate contradicts the request rather than answering it, on the anchors that pin a request down
   * (D1970): its identifier numbers disagree with the one the request names (invoice 4390 against "invoice 4471"),
   * it is dated only in years before the request's own (last year's booking or renewal, a hold since lifted), or it
   * ties a name the request uses to a name it did not ("Jordan Pike (Contoso)" for "Jordan Pike from Northwind").
   * Checked wherever a no-model path hands an item, so a look-alike fails at the gate the agent never sees.
   */
  protected contradicts(x: Scored, cue: Cue): boolean {
    const want = idNumbers(cue.raw);
    if (want.size > 0) {
      const have = itemRefs(x.item);
      if (have.size > 0 && ![...want].some((n) => have.has(n))) return true;
    }
    const ref = requestYear(cue, this.config.dayYearFloor);
    if (ref !== null) {
      const years = itemYears(x.item);
      if (years.size > 0 && Math.max(...years) < ref) return true;
    }
    const names = cueNames(cue).names;
    for (const e of names) {
      const qualifier = qualifierOf(e, x.item.title);
      if (
        qualifier !== null &&
        // Only a request that names a second thing asks a qualifier to disambiguate: "Dana Lee (CEO)" answers
        // "email Dana Lee" as well as "Dana Lee (Northwind)" does when no organisation was named at all.
        cue.entities.some((o) => o.toLowerCase() !== e.toLowerCase()) &&
        !cue.entities.some((o) => {
          const other = o.toLowerCase();
          return qualifier.includes(other) || other.includes(qualifier);
        })
      )
        return true;
    }
    // Two-word names the request uses, by first word, with possessives folded away ("Lee's" → "lee", "Logistics'"
    // → "logistics"): a title whose second word completes one of the request's pairs is that person or vendor,
    // not a look-alike — and "introduce Sarah Chen to Sarah Cole" keeps the item of either Sarah.
    const pairs = new Map<string, { first: string; seconds: Set<string> }>();
    for (const e of names) {
      const w = e.trim().split(/\s+/);
      if (w.length < 2) continue;
      const key = w[0]!.toLowerCase();
      const entry = pairs.get(key) ?? { first: w[0]!, seconds: new Set<string>() };
      // The name's own letters: "Stark-like" in "an Arya Stark-like heroine" is Arya Stark, and the title's
      // "Arya Stark" is no look-alike of it (D2360).
      entry.seconds.add(nameWord(w[1]!));
      pairs.set(key, entry);
    }
    // An ask the encoder reads (`ENCODER_READ`, D2367) keeps a title naming another second word: on blind questions
    // the check read "Simon DASH Amendment" as a look-alike of "Simon Property Group" and dropped the answer unread.
    if (!ENCODER_READ.has(cue))
      for (const { first, seconds } of pairs.values()) {
        const esc = escapeRegExp(first);
        const other = new RegExp(`\\b${esc}\\s+(\\p{Lu}[\\p{L}'’-]+)`, "u").exec(x.item.title);
        if (other === null) continue;
        // The name pair reads letters alone: a file item's title carries its extension ("Lunch with Priya
        // Raman.md"), and the dot once read into the surname — "raman.md" never matches the request's "raman",
        // so the very event the request acts on was judged its own look-alike and dropped.
        const second = nameWord(other[1]!);
        if (!seconds.has(second)) return true;
      }
    // A thing a forwarded document declares a named party's, when the request claims that thing for the
    // user (D2060): "Fwd: Sam Okoro's flight to Lisbon" is not the booking "move my flight" acts on. The
    // forward mark is what makes the owner a third party — "Kai Nihalani's appointment" on the user's own
    // calendar is the user's own, however the request phrases it. The owner the request itself names is
    // no look-alike ("reschedule Sam's flight"), nor is a bare possessive at the title's end ("Brunch at
    // Rosa's"), which names no owned thing.
    if (FIRST_PERSON.test(cue.raw) && FORWARDED.test(x.item.title)) {
      const raw = cue.raw.toLowerCase();
      OWNED_BY.lastIndex = 0;
      for (const m of x.item.title.matchAll(OWNED_BY)) {
        const owner = m[1]!.toLowerCase();
        if (raw.includes(owner) || owner.split(/\s+/).some((p) => raw.includes(p))) continue;
        if (raw.includes(m[2]!.toLowerCase())) return true;
      }
    }
    return false;
  }

  protected confident(s: Session, scored: Scored[], cue: Cue): Scored[] {
    // One pass that stops at the cap: every test judges one item alone, so stopping early returns what filtering all
    // and then slicing returned. The cheap tests run first; `cleared` (the conflict test, about half the fast path's
    // CPU in pipeline.bench) and `beyondName` run only on what survives them, and only until the cap is reached.
    const cap = Math.min(this.config.maxItemsPerInjection, this.config.confidentItems);
    const staleOf = this.staleSibling(s, cue, cue.entities, scored);
    const sure: Scored[] = [];
    for (const x of scored) {
      // D2088: the cap paces the agent's attention, not the engine's confidence — past it, one more item still rides
      // when it is at least twice as sure as the floor. Scores fall monotonically, so the first candidate below the
      // bar ends the scan.
      if (sure.length > cap) break;
      // A zero cap turns the path off (COUNT configs read 0 as off); no overflow slot opens then.
      // A zero cap turns the path off (COUNT configs read 0 as off); no overflow slot opens then.
      if (sure.length === cap && (cap === 0 || x.score < this.config.confidentScore * 2)) break;
      if (x.score < this.config.confidentScore || x.matched < this.config.minMatchedTerms) continue;
      // Bulk mail is never pushed without a model's say: a newsletter arriving is no reason to speak.
      if (bulkMail(x.item)) continue;
      // Nor, with `quietSettled`, an item that only says things stand as expected (`settled`); nor, with
      // `groundAway`, an absence on other days than the request names (`awayElsewhere`).
      if (this.config.quietSettled && settledOf(x.item)) continue;
      if (this.awayElsewhere(x.item, cue)) continue;
      // Nor, with `quietClear`, one about what the request names whose decisive value does not conflict with it.
      if (this.cleared(x, cue)) continue;
      // Nor a look-alike: another identifier's, last year's or another organisation's item (D1970).
      if (this.contradicts(x, cue)) continue;
      // Nor the copy that reads stale: it declares itself superseded, the deadline it names has passed, or a
      // newer record about the same thing sits beside it.
      if (this.staleSelf(x.item, cue) || staleOf(x.item)) continue;
      // Nor, with `quietNameOnly`, one only a name ties to the request.
      if (!this.beyondName(x, cue)) continue;
      // Nor, however the flag reads, one a bare name alone ties when the request acts: an imperative about
      // someone needs what the act is about or the event it means — with participants indexed as widely as
      // senders (D2349) every thread of theirs matches their name in full, and confidence is the claim that
      // this item is the answer, which no name alone can make. A passing mention still reads loose (D44).
      if (!this.bearsOnAct(x, cue)) continue;
      sure.push(x);
    }
    return sure;
  }

  /**
   * With no model's say, what the request's people and days ground (D44), from the item's structure rather than the
   * words it shares with the request:
   * - an item a person the request names takes part in (`namesParticipant`), when the request acts on someone
   *   (scheduling, writing to them, a task) or arrives from outside; on a named day or, for "the next", the earliest
   *   upcoming such item, else the best scored, nearer in time first;
   * - events on a day the request names that share a name with it ("a call on 12 November" from Globex Ventures
   *   finds "Globex <> Robin" that day), or, when the user asks what is on their calendar, every event that day.
   * Bulk mail is never grounded. Empty when nothing is.
   */
  protected grounded(
    s: Session,
    cue: Cue,
    candidates: Scored[],
    eventKind: string,
    bridged: ReadonlySet<string> = new Set(),
    cls?: ActionClass,
    carded: ReadonlyMap<string, CardFind> = new Map(),
  ): { items: Scored[]; how: string } {
    const none = { items: [] as Scored[], how: "" };
    const acts = this.acts(s, cue, eventKind);
    // A look-alike that contradicts the request's anchors is not grounded either (D1970), nor the copy that
    // reads stale beside the current one.
    const staleOf = this.staleSibling(s, cue, cue.entities, candidates);
    const pool = candidates.filter(
      (x) => !bulkMail(x.item) && !this.contradicts(x, cue) && !this.staleSelf(x.item, cue) && !staleOf(x.item),
    );
    const time = cue.time;
    // A `dayCls` seat counts as on the day beside a timed `meta.start` day (D1978) — except a bare-weekday one
    // (class 3), which only a clash's overlap test may hand (D1979).
    const onDay = (x: Scored) =>
      time !== null && (time.days.has(startDay(x.item, cue.offset) ?? "") || (x.dayCls !== undefined && x.dayCls <= 2));
    const upcoming = (x: Scored) => startMs(x.item) >= cue.at;
    // Items whose start lives only in text sort after the timed ones (NaN compares false); their day seat holds.
    const soonest = (a: Scored, b: Scored) =>
      (startMs(a.item) || Number.POSITIVE_INFINITY) - (startMs(b.item) || Number.POSITIVE_INFINITY);
    // A run that starts the sentence may carry the verb with it ("Email Dana Lee"): try it without its first word too.
    const people = cue.entities
      .flatMap((e) => {
        const w = e.trim().split(/\s+/);
        return w.length >= 3 ? [e, w.slice(1).join(" ")] : [e];
      })
      .filter((e) => e.includes("@") || e.trim().split(/\s+/).length >= 2);
    const meeting = ABOUT_MEETING.test(cue.raw);
    // Who is named is not enough to say which item: a meeting needs an event with them; anything else needs the
    // item to hold a word of the request beyond the person's name (the topic).
    const nameWords = (p: string) => p.trim().split(/\s+/).length;
    const fits = (x: Scored, p: string) => (meeting ? startDay(x.item) !== null : x.matched > nameWords(p));
    const withPerson = acts ? pool.filter((x) => people.some((p) => namesParticipant(p, x.item) && fits(x, p))) : [];
    // With probes on: an action on a named day at a named time, and an event already there near that time, is a clash
    // the agent should see before it acts, whoever the event is with.
    const clash = this.config.probes && !this.config.probeOff.includes("clash");
    let range: { from: number; to: number } | null = null;
    if (clash && time && time.days.size > 0 && (isScheduling(cue.raw) || ASKS_CLASH.test(cue.raw))) {
      range = requestedSpan(cue.raw);
      // "a clash at that time?" names no span — the time it means is the one the last turns just said (D1979).
      if (range === null && ANAPHORIC_TIME.test(cue.raw)) {
        for (const line of [...(cue.window ?? s.window)].reverse().slice(0, 6)) {
          range = requestedSpan(line);
          if (range) break;
        }
      }
    }
    // A departure/return trip occupies its days as a whole: a timed commitment anywhere in that window bears on
    // booking it even when no hour is named and no word overlaps. A copy whose decisive statement clears the date
    // ("client cancelled … date now clear") is not a clash.
    if (time && time.days.size > 1 && isScheduling(cue.raw) && AWAY_TRIP.test(cue.raw)) {
      const onTripDay = (x: Scored) => {
        const sd = startDay(x.item, cue.offset);
        return sd !== null && time.days.has(sd);
      };
      const weight = (x: Scored) => {
        const text = `${x.item.title}\n${x.item.text}`;
        let n = /\b(?:full|all)[- ]day\b/i.test(text) ? 2 : 0;
        const start = startMinutes(x.item) ?? textMinutes(x.item);
        if (start !== null && endMinutes(x.item, start) - start >= 4 * 60) n++;
        return n;
      };
      const overlapsTrip = pool
        .filter((x) => onTripDay(x) && this.verdict(x.item, cue) !== "clear")
        .sort((a, b) => weight(b) - weight(a) || soonest(a, b));
      if (overlapsTrip.length > 0) return { items: overlapsTrip.slice(0, this.max()), how: "trip" };
    }
    if (range && time) {
      // An event in the time asked for, other than the one the request is about (D48). Its minutes come from
      // `meta.start`, or from the clock its own text writes ("Thursday 16:15-17:00", D1979).
      const near = (x: Scored) => {
        const m = startMinutes(x.item) ?? textMinutes(x.item);
        return m !== null && overlaps(x.item, m, range) && !isSubject(x.item, cue.raw);
      };
      // A dated item (meta.start) is a clash only on its own day; a weekday in its text is just how it
      // says when it happens, not which week's ("Thursday" next week is not this Thursday's clash).
      const onDay = (x: Scored) => {
        const sd = startDay(x.item, cue.offset);
        return sd === null ? x.dayCls !== undefined : time.days.has(sd);
      };
      const clashes = pool.filter((x) => onDay(x) && near(x)).sort(soonest);
      if (clashes.length > 0) {
        // What the request is about still belongs beside the clash the move would make — but the clash is the
        // answer: the clashing items come first, so subject records can never crowd them out of the cap (D1984).
        const subjectItems = pool.filter((x) => isSubject(x.item, cue.raw));
        const seen = new Set(clashes.map((x) => x.item.id));
        const items = [...clashes, ...subjectItems.filter((x) => !seen.has(x.item.id))].slice(0, this.max());
        return { items, how: "clash" };
      }
    }
    // With `groundConflict`: what would change the action (or the answer), tied to what the request names or asks
    // (`conflict.ts`): a hold over the day it acts on, a limit below its amount, a thing done already (D49).
    if (this.config.groundConflict) {
      const hits = this.conflicts(cue, pool, bridged, cls);
      if (hits.length > 0) return { items: hits.slice(0, this.max()), how: "conflict" };
      // `cards`: an item whose card the request violates (a freeze over its day, an expiry before it, a limit under
      // its amount, a standing constraint on what it names), read by the model when the item arrived. At most
      // `cardItems`, the best tied first: a card is a model's reading, and one wrong one is noise.
      const byCard = pool
        .filter((x) => carded.get(x.item.id)?.violated)
        .sort((a, b) => cardRank(carded.get(b.item.id)!) - cardRank(carded.get(a.item.id)!))
        .slice(0, this.config.cardItems);
      if (byCard.length > 0) return { items: byCard, how: "card" };
    }
    // With `groundAway`: a person the request names, away on a day it names ("ask Jamie to feed the cat next weekend"
    // and Jamie's "away on Skye 6–9 Nov"), whatever the words: the agent should know before it asks them (D48).
    if (this.config.groundAway && time && time.days.size > 0) {
      const { words } = cueNames(cue);
      const away = pool.filter((x) => {
        const span = absenceSpan(x.item, cue.at);
        return (
          span !== null && [...time.days].some((d) => d >= span.from && d <= span.to) && mentionsAny(words, x.item)
        );
      });
      if (away.length > 0) return { items: away.slice(0, this.max()), how: "away" };
    }
    if (this.config.groundOccasion) {
      const occasion = this.occasion(cue, pool, eventKind, acts, meeting);
      if (occasion.items.length > 0) return occasion;
    }
    if (withPerson.length > 0) {
      const dated = withPerson.filter(onDay);
      if (dated.length > 0) return { items: [dated[0]!], how: "person-day" };
      if (time?.next) {
        const next = withPerson.filter(upcoming).sort(soonest);
        if (next.length > 0) return { items: [next[0]!], how: "person-next" };
      }
      // Equal scores: the one nearer in time (a meeting this week over one in March); undated items keep their order.
      const near = (x: Scored) => Math.abs((startMs(x.item) || cue.at) - cue.at);
      const byPerson = [...withPerson].sort((a, b) => b.score - a.score || near(a) - near(b));
      return { items: byPerson.slice(0, 1), how: "person" };
    }
    // `groundSubject` (D1976): a request about a subject it names gets the context around it, not the best match alone.
    // An availability ask on a named day is not about the subject but about the day: `time-free` answers it below.
    const asksFree =
      time !== null &&
      time.days.size > 0 &&
      (eventKind === "user_message" || eventKind === "ask") &&
      ((onlyTime(cue) && ASKS_SCHEDULE.test(cue.raw)) || (/\?\s*$/.test(cue.raw) && ASKS_FREE.test(cue.raw)));
    if (
      this.config.groundSubject &&
      !asksFree &&
      cue.entities.length > 0 &&
      (acts || /\?\s*$/.test(cue.raw) || isAction(cue.raw))
    ) {
      const subject = this.subject(s, cue, pool);
      if (subject.length > 0) return { items: subject.slice(0, this.max()), how: "subject" };
    }
    // A wh-question about a thing of the user's own (D1980): "When is my physio appointment?" names its subject
    // in no entity ("physio" is no name) — the item the question is about answers it.
    if (ASKS_OWN.test(cue.raw) && (eventKind === "user_message" || eventKind === "ask")) {
      const subject = pool.filter((x) => {
        if (!isSubject(x.item, cue.raw)) return false;
        if (!time || time.days.size === 0) return true;
        const sd = startDay(x.item, cue.offset);
        return sd === null ? x.dayCls !== undefined : time.days.has(sd);
      });
      if (subject.length > 0) return { items: subject.slice(0, this.max()), how: "subject" };
    }
    if (!time) return none;
    const events = pool.filter((x) => (time.days.size > 0 ? onDay(x) : time.next && upcoming(x)));
    // A title that holds a name the request uses whole ("Priya Raman talk"); one shared uncommon word ("Globex" for
    // "Globex Ventures") only from an arriving message naming a day, where the sender's name is what the event is filed
    // under ("your next payment" from Globex names no day, and no event). A
    // first name alone ("Elena" in "Robin / Elena 1:1") names the event only when the request is about meeting them:
    // "the agenda with Elena this week" asks for something other than the 1:1.
    const whole = meeting ? cue.entities : cue.entities.filter((e) => nameWords(e) >= 2);
    const named = events
      .filter((x) => {
        if (titleNames(whole, x.item) === "whole") return true;
        return eventKind === "external" && time.days.size > 0 && titleNames(cue.entities, x.item) === "word";
      })
      .sort(soonest);
    if (named.length > 0) {
      return { items: time.next && time.days.size === 0 ? [named[0]!] : named.slice(0, this.max()), how: "time-named" };
    }
    // The whole day only for a question about the calendar and nothing else ("what's on my calendar on Sunday?"): any
    // other word, even a lowercase first name ("the agenda with sam this week"), says the day's events are not all
    // that is asked.
    if (
      (eventKind === "user_message" || eventKind === "ask") &&
      time.days.size > 0 &&
      ((onlyTime(cue) && ASKS_SCHEDULE.test(cue.raw)) || (/\?\s*$/.test(cue.raw) && ASKS_FREE.test(cue.raw)))
    ) {
      // "Is Thursday morning free?": the day's events are the answer however the rest of the request reads
      // (D44). A clash/conflict ask is not that listing: it asks about one time, and with no span resolved
      // to check against ("at that time" naming none yet) it stays silent rather than handing the day (D1978).
      if (!ASKS_CLASH.test(cue.raw)) {
        return { items: events.sort(soonest).slice(0, this.max()), how: "time-free" };
      }
    }
    return none;
  }

  /**
   * `subject` (D1976): a request about a subject it names ("my Lisbon flight", "the Smeg kettle") gets the context
   * around it, not the best match alone: the items about the named thing, the timed items of a day the request
   * moves it to (the train Saturday a new flight would clash with), and a companion the context needs beside the
   * subject (the booking's change policy, the shop's returns window). Single-word entities anchor here — the
   * whole-word title/text match, a date or a second shared term, and `contradicts`/bulk mail/`maxItemsPerInjection`
   * bound it the way every ground is bound.
   */
  private subject(s: Session, cue: Cue, pool: Scored[]): Scored[] {
    // Entities the request uses as its subject, not its setting ("my Lisbon flight", never "novels set in Delhi");
    // a stop-word the extractor keeps ("The Smeg") is not part of the name.
    const entities = cue.entities
      .map((e) =>
        e
          .trim()
          .split(/\s+/)
          .filter((w) => !isStopword(w.toLowerCase()))
          .join(" "),
      )
      .filter((e) => e.length > 0 && !SETTING_WORDS.has(wordBefore(cue.raw, e)));
    if (entities.length === 0) return [];
    const anchors = this.requestAnchors(s.scope, entities, cue);
    const entityWords = Math.max(1, ...entities.map((e) => e.trim().split(/\s+/).length));
    const dated = (item: ContextItem) => namedDays(itemText(item)).length > 0;
    // About the named thing: the entity a whole word of its title or of its text, and the item a dated record or
    // one also holding another of the request's terms — a bare mention is a lookalike until a second term binds it.
    const subject = pool.filter(
      (x) =>
        (titleNames(entities, x.item) === "whole" || namesEntity(x.item, anchors)) &&
        (dated(x.item) || x.matched > entityWords),
    );
    if (subject.length === 0) return [];
    // The newest dated record a pick carries is the one the request means: an item about the named thing
    // dated only earlier is the stale sibling — last year's renewal notice beside this year's — a sibling,
    // not a pick, the same rule `linked` applies when a chosen item's companions are found, and the same
    // `staleSibling` keeps in the push pool (per entity: a request naming two subjects never lets one's
    // newer record date the other's, D1982).
    const year = docYears;
    const staleOf = this.staleSibling(s, cue, entities, subject);
    const { anchoredOf } = this.entityAnchorer(s, cue, entities);
    const picks = subject.filter((x) => !this.staleSelf(x.item, cue) && !staleOf(x.item));
    // A payment ask reads the payment-shaped picks first (D2251): the lane's about-test is the entity's name —
    // measured on the production shape, "what did I last pay Link?" seated the vendor's verification-code mail
    // here, dated exactly as the receipts are and about Link exactly as they are, positionally ahead of the
    // candidates packet that ordered them correctly. The shape is the ordering's own (D2250): the payment's
    // vocabulary in the document's title, the amount reading against it — each class keeps the pool's order within.
    // `paymentOrder` off (the lane ablation, D2350): the picks keep the pool's order.
    if (
      this.config.paymentOrder &&
      /\b(pay|paid|payment|payments|cost|costs|invoice|invoices|receipt|receipts|charge|charged|spent|spend|bill|billed|price|prices|expensive|cheaper|cheapest)\b/i.test(
        // The carried frame is the question exactly as the typed one (D2255): an entity-swapping follow-up's
        // raw names no payment word, and the terms it inherits are the ask it repeats.
        `${cue.raw} ${cue.text}`,
      )
    ) {
      const paymentShaped = (x: Scored) =>
        /\b(receipt|invoice|invoices|payment|payments|charge|charged|order confirmation|billing|bill)\b/i.test(
          x.item.title ?? "",
        ) && /[£$€]\s?\d/.test(`${x.item.title ?? ""} ${x.item.text ?? ""}`);
      picks.sort((a, b) => Number(paymentShaped(b)) - Number(paymentShaped(a)));
    }
    // A when-ask about a meeting reads the timed record first (D2253): the event IS the answer — the mail about
    // it is its context. Measured on the production shape, "When is my meeting with Suyog?" seated the Cal.com
    // confirmations ahead of the event and the agent answered "November 30th" — a mail's own Date, no meeting
    // time at all — while the event's `When:` sat uncited beside them; the person-meeting lane never governs a
    // question (`acts` reads what the user is about to do), so this lane's order is what the agent sees. Each
    // class keeps the pool's order within, exactly as the payment shape does.
    // `timedFirst` off (the lane ablation, D2350): the picks keep the pool's order.
    if (this.config.timedFirst && /(?:\bwhen\b|\bwhat time\b)/i.test(cue.raw) && ABOUT_MEETING.test(cue.raw)) {
      const timed = (x: Scored) => Number.isFinite(startMs(x.item));
      picks.sort((a, b) => Number(timed(b)) - Number(timed(a)));
    }
    // The year a companion is judged against is per anchored entity of the picks, so a pick on another
    // subject's year cannot keep this one's stale sibling alive.
    const pickYearsE = entities.map(() => new Set<number>());
    for (const x of picks) for (const i of anchoredOf(x.item)) for (const y of year(x.item)) pickYearsE[i]!.add(y);
    const subjectYears = new Set(picks.flatMap((x) => year(x.item)));
    if (picks.length === 0) return [];
    const out = [...picks];
    const has = new Set(out.map((x) => x.item.id));
    const add = (x: Scored) => {
      if (!has.has(x.item.id)) {
        has.add(x.item.id);
        out.push(x);
      }
    };
    // The day the request moves it to: the day's other timed items are the clash it would make — never a day the
    // subject's items sit on, the one it moves from (a move naming both days finds those too). The day it moves
    // from is one the request names that a subject's item also names — the booking's other days ("back Sunday 15
    // Nov") are not it.
    const requestNamed = namedDays(cue.raw);
    const fromDays =
      cue.time !== null && cue.time.days.size > 0 && MOVES.test(cue.raw)
        ? namedDays(picks.map((x) => itemText(x.item)).join(" ")).filter((f) =>
            requestNamed.some((r) => r.day === f.day && r.month === f.month),
          )
        : [];
    const onFromDay = (item: ContextItem) => {
      const on = startDay(item, cue.offset);
      const d = on === null ? null : /^\d{4}-(\d{2})-(\d{2})$/.exec(on);
      return (
        (d !== null && fromDays.some((f) => f.day === Number(d[2]) && f.month === Number(d[1]) - 1)) ||
        namesDay(itemText(item), fromDays)
      );
    };
    if (fromDays.length > 0 || (cue.time !== null && cue.time.days.size > 0 && MOVES.test(cue.raw))) {
      for (const x of pool) if (!onFromDay(x.item) && namesRequestDay(x.item, anchors)) add(x);
    }
    // A companion the subject's context needs beside it: a term of the request's and one of the subject's (the
    // returns policy that answers "can I still get a refund"), or two of the subject's (the booking's change
    // policy — the request may share no word with it at all).
    const subjectTerms = new Set<string>();
    for (const x of picks) for (const t of itemWords(x.item)) subjectTerms.add(t);
    const requestTerms = new Set(cue.text.split(" ").filter(Boolean));
    // Shared terms count on letters only: a bare number ("5") binds two items on nothing.
    const companion = (item: ContextItem) => {
      // The dead copy and the older sibling are never the companion either (`staleSibling`'s same rule).
      if (this.staleSelf(item, cue) || staleOf(item)) return false;
      // A document naming a different year than the picks' is that topic's sibling, not its companion —
      // last year's renewal notice beside this year's (the same rule `linked` keeps).
      const ys = year(item);
      const relevant =
        anchoredOf(item).length > 0 ? new Set(anchoredOf(item).flatMap((i) => [...pickYearsE[i]!])) : subjectYears;
      if (ys.length > 0 && relevant.size > 0 && !ys.some((y) => relevant.has(y))) return false;
      let shared = 0;
      let req = false;
      for (const t of itemWords(item)) {
        if (subjectTerms.has(t)) {
          if (/\p{L}/u.test(t)) shared++;
        } else if (requestTerms.has(t)) req = true;
      }
      return shared >= 2 || (shared >= 1 && req);
    };
    for (const x of pool) if (!has.has(x.item.id) && !onFromDay(x.item) && companion(x.item)) add(x);
    // Companions the request's own words never ranked in (a policy sharing nothing but the subject's terms).
    const vocab = this.deps.cache.peekVocab(s.scope);
    if (vocab !== undefined && out.length < this.max()) {
      const query = contentTermIds([...subjectTerms].join(" "), vocab);
      if (query.length > 0) {
        for (const h of this.deps.cache.search(s.scope, query, query.length, 12, this.now())) {
          if (out.length >= this.max()) break;
          if (
            has.has(h.item.id) ||
            bulkMail(h.item) ||
            !s.ledger.isFresh(h.item.id, s.turn) ||
            s.delivered.some((d) => nearDuplicate(d.sketch, h.sketch) && sameRef(d.refs, h.item)) ||
            // A copy `rank` folded away is no more welcome as a companion (the same near-duplicate fold).
            out.some(
              (o) =>
                nearDuplicate(o.sketch, h.sketch) &&
                startDay(o.item, cue.offset) === startDay(h.item, cue.offset) &&
                sameRef(itemRefs(h.item), o.item),
            ) ||
            this.alreadyHas(s, h.item, h.doc, vocab)
          ) {
            continue;
          }
          const x: Scored = { item: h.item, matched: h.matched, score: h.coverage, sketch: h.sketch, doc: h.doc };
          if (this.contradicts(x, cue) || !companion(h.item)) continue;
          add(x);
        }
      }
    }
    return out;
  }

  /**
   * `companions` (D1977): once a request's subject items are chosen — the grounded subject, the sources' sure
   * pick, the fallback — a bounded second pass hands the injection what a delivered item pulls: its companions,
   * the items holding a strong link to a chosen one — the same identifier `sameRef` reads (`idNumbers`), or two
   * of its rare letter terms, or one of them beside a term of the request's. The pass reads the lookup's own
   * candidates and the cache the request's words never ranked in; with `companionSearch` it then asks the
   * sources once more on the picks' own terms — one bounded call each, counted with the lookup's `sourceCalls` —
   * so a companion the request's phrasing could not fetch still links in: the deck for the meeting, the thread's
   * other mail, the invoice's bill in another system. Every bound the subject's own companions keep still applies:
   * `contradicts`, bulk mail, delivered/`sameRef` and near-duplicate suppression, `alreadyHas`, and
   * `maxItemsPerInjection`. An item naming an identifier the item it links to does not is a look-alike (last
   * year's invoice beside this one's), never a companion.
   */
  private async withCompanions(
    s: Session,
    cue: Cue,
    chosen: Scored[],
    scored: readonly Scored[],
    was: Map<string, LedgerEntry | undefined>,
    onCalls?: (calls: number) => void,
  ): Promise<Scored[]> {
    // Ledger entries at selection time, like `deliverChecked`'s own `was`: the pass's await hands the event loop to
    // the request's fast path, which may deliver (and mark) one of these meanwhile — it is dropped at delivery.
    for (const x of chosen) if (!was.has(x.item.id)) was.set(x.item.id, s.ledger.entry(x.item.id));
    return [...chosen, ...(await this.companions(s, cue, chosen, scored, was, onCalls))];
  }

  private async companions(
    s: Session,
    cue: Cue,
    chosen: readonly Scored[],
    scored: readonly Scored[],
    was: Map<string, LedgerEntry | undefined>,
    onCalls?: (calls: number) => void,
  ): Promise<Scored[]> {
    const room = this.max() - chosen.length;
    if (!this.config.companions || chosen.length === 0 || room < 0 || s.closed) return [];
    // Terms and identifiers per pick: a candidate must link to one pick on that pick's own evidence — a union
    // over every pick's words would let a wrong-numbered invoice in on another pick's identifier pass.
    const picks = chosen.map((x) => ({
      src: x.item.sourceId,
      refs: itemRefs(x.item),
      terms: new Set(itemWords(x.item)),
      caps: itemCaps(x.item),
      years: itemYears(x.item),
    }));
    const requestTerms = new Set(cue.text.split(" ").filter(Boolean));
    // Words of an entity the request names ("Acme Supplies", "Jordan Pike", "Lisbon") bind nothing here: every
    // look-alike of the named thing — the vendor's promo mail, the near-namesake's card, the other event in that
    // city — shares exactly those. A companion links on what the item is about: an identifier, its topic words.
    const entityTerms = new Set<string>();
    const entityPhrases: string[][] = [];
    for (const e of cleanEntities(cue.entities)) {
      // Stopwords drop out of both sides' term sets, so the shared-name check counts only the name's
      // content words ("The North Face" links on "north face").
      const words = (e.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !isStopword(w));
      if (words.length >= 1) entityPhrases.push(words);
      for (const w of words) entityTerms.add(w);
    }
    // A link term is a real word: a fragment ("s" of "client's"), a bare digit, a clock or day word, an entity
    // the request names, and the redaction placeholder sanitize left in the text bind nothing.
    const term = (t: string) =>
      // A two-letter code of a letter and a digit (the "q3" of a board pack) binds like a word; a fragment does not.
      (t.length >= 3 || (t.length === 2 && /\p{L}/u.test(t) && /\p{N}/u.test(t))) &&
      /\p{L}/u.test(t) &&
      !TIME_WORD.test(t) &&
      !entityTerms.has(t) &&
      t !== "redacted";
    // The link to a chosen item: a shared identifier, two shared topic terms, or one beside a term of the
    // request's (the shop's returns policy beside the order that leaks). Numbers count per pair: an item
    // carrying an identifier the linked item does not is a sibling, not a companion.
    const linked = (item: ContextItem, needReq = false): boolean => {
      const n = itemRefs(item);
      const candidateYears = itemYears(item);
      // A Set: a word the item repeats counts once, so "shared two" is two different words of the pick's.
      const own = new Set(itemWords(item).filter(term));
      const ownAll = new Set(itemWords(item));
      const isPolicy = ruleDoc(own);
      for (const p of picks) {
        // A document of a different year is that topic's sibling, not its companion — last year's renewal
        // notice beside this year's (their day numbers can agree by chance).
        if (candidateYears.size > 0 && p.years.size > 0 && ![...candidateYears].some((y) => p.years.has(y))) continue;
        let shareNumber = false;
        for (const id of n)
          if (p.refs.has(id)) {
            shareNumber = true;
            break;
          }
        if (!shareNumber && p.refs.size > 0 && n.size > 0) continue;
        if (shareNumber) return true;
        // A rule document of the pick's own matter — the fare rules beside the booking they govern —
        // links on one shared term. It asks for no request word: a policy's own words are common by
        // nature, and the pick already names the matter. Another party's policy is not its rules —
        // Lufthansa's beside the TAP booking shares "booking" alone — so a proper name both carry
        // (the carrier) must bind it; rarity over the small request-time cache would misread a word
        // common in the unfetched corpus as rare.
        if (isPolicy && [...own].some((t) => p.terms.has(t)) && [...itemCaps(item)].some((c) => p.caps.has(c)))
          return true;
        // Only a rare word binds: "Nadia" or "lunch" sit on most of the user's items, so another event named
        // with them is a look-alike; "Globex" or a project name few items hold is the item's own topic. The
        // cache index holds raw words, so a word whose stem differs ("meeting" -> "meet") looks absent under
        // the stem — and absent reads rare; either form being common is evidence enough to say it is not.
        const sharedWords = new Set<string>();
        for (const t of own)
          if (
            p.terms.has(t) &&
            this.deps.cache.isRare(s.scope, t, RARE_SHARE) &&
            this.deps.cache.isRare(s.scope, stemWord(t), RARE_SHARE)
          )
            sharedWords.add(t);
        // A proper name written capitalized on both sides binds beside request evidence even when it is not
        // rare: the rare-word bar exists for words anyone could use (the shop's name is on most of its mail),
        // and a name like "Lakeland" is exactly the link a returns policy has to the order that leaks. It
        // never feeds the two-words-alone rule — common capitalized words ("Perfect", "Reply") are noise.
        const ownCaps = itemCaps(item);
        const sharedCaps = new Set<string>();
        for (const t of ownAll)
          if (
            !sharedWords.has(t) &&
            t.length >= 2 &&
            !TIME_WORD.test(t) &&
            !entityTerms.has(t) &&
            t !== "redacted" &&
            ownCaps.has(t) &&
            p.caps.has(t)
          )
            sharedCaps.add(t);
        // A name the request names, carried whole on both sides — the mail the meeting's sender sent — is a
        // link of its own; a first-name fragment of a multi-word entity is not.
        let entityShared = false;
        for (const e of entityPhrases) if (e.every((w) => ownAll.has(w) && p.terms.has(w))) entityShared = true;
        // A request word that isn't one of the counted link words is a second reason beside the link.
        const req = [...own].some((t) => requestTerms.has(t) && !sharedWords.has(t) && !sharedCaps.has(t));
        // A hit the re-search fetched from beyond the scored pool and the cache must tie to the request
        // (shared link words alone are what any mail of one sender shares), or across sources — a document
        // of another kind that shares two of the pick's rare words is not sender noise (D1984).
        if (sharedWords.size + sharedCaps.size >= 1 && (req || entityShared)) return true;
        if (sharedWords.size >= 2 && (!needReq || item.sourceId !== p.src)) return true;
      }
      return false;
    };
    const has = new Set(chosen.map((x) => x.item.id));
    const vocab = this.deps.cache.peekVocab(s.scope);
    const staleOf = this.staleSibling(s, cue, cue.entities, [...chosen, ...scored]);
    const out: Scored[] = [];
    // One rule document may ride beside the packet the pick cap already closed: the fare rules belong
    // next to the booking they govern whether or not a slot is free — the cap counts picks, not the
    // rules that constrain them (D2058). The allowance is spent only when a rule document actually
    // rides beside the cap — one admitted inside it holds a normal slot like any companion, and a
    // decrement there would spend the allowance twice and close the passes on free slots.
    let policyRoom = 1;
    const take = (x: Scored, strictLink = false): void => {
      const pol = ruleDoc(new Set(itemWords(x.item).filter(term)));
      if (out.length >= room + (pol ? policyRoom : 0)) return;
      if (has.has(x.item.id) || bulkMail(x.item) || !s.ledger.isFresh(x.item.id, s.turn)) return;
      if (s.delivered.some((d) => nearDuplicate(d.sketch, x.sketch) && sameRef(d.refs, x.item))) return;
      // A near-duplicate of a chosen one — the same occasion on another day, the same note a quarter on — is a
      // sibling, not a companion: a link that is the item itself read once more adds nothing.
      if (
        [...chosen, ...out].some(
          (o) =>
            (nearDuplicate(o.sketch, x.sketch) ||
              // Two timed items — the lunch last week beside the lunch asked about — are the occasion's
              // recurrences, not a companion (the thread's other mail, the meeting's deck have no start).
              (o.item.meta?.start !== undefined &&
                x.item.meta?.start !== undefined &&
                startDay(o.item, cue.offset) !== startDay(x.item, cue.offset))) &&
            sameRef(itemRefs(x.item), o.item),
        )
      )
        return;
      if (vocab !== undefined && x.doc !== undefined && this.alreadyHas(s, x.item, x.doc, vocab)) return;
      if (this.contradicts(x, cue) || this.staleSelf(x.item, cue) || staleOf(x.item) || !linked(x.item, strictLink))
        return;
      if (pol && out.length >= room) policyRoom--;
      has.add(x.item.id);
      // Its ledger entry at selection time, like `deliverChecked`'s `was`: a delivery that lands during the
      // pass's await (this request's own fast path) already handed it out.
      was.set(x.item.id, s.ledger.entry(x.item.id));
      out.push(x);
    };
    // What the request's own words already ranked: a companion is often a candidate scored under them.
    for (const x of scored) take(x);
    // Companions the request's words never ranked in: the cache searched for the chosen items' terms.
    if (vocab !== undefined && out.length < room + policyRoom) {
      const query = contentTermIds([...new Set(picks.flatMap((p) => [...p.terms]))].join(" "), vocab);
      if (query.length > 0)
        for (const h of this.deps.cache.search(s.scope, query, query.length, 12, this.now()))
          take({ item: h.item, matched: h.matched, score: h.coverage, sketch: h.sketch, doc: h.doc });
    }
    // `companionSearch` (D1984): a companion the request's own words never fetched sits outside the cache, so the
    // picks' terms ask the sources once more — one search call per source, capped at `companionSearch` sources and
    // counted with the lookup's `sourceCalls`. What they return is stored, then read back through the cache and
    // the same `take` gate every companion takes: the pool still decides, and silence-by-default holds.
    if (vocab !== undefined && out.length < room + policyRoom && this.config.companionSearch > 0 && !s.closed) {
      // The query a source gets is link vocabulary, not record prose: the picks' terms that pass `term` (real
      // words and letter+digit codes) plus the picks' refs — a companion two records share only by a number
      // still reaches its connector — sanitized like any text that leaves the engine: a connector sees a
      // pick's topic words, never a secret the gate already stripped.
      const subjectText = sanitizeForStore(
        [...[...new Set(picks.flatMap((p) => [...p.terms]))].filter(term), ...picks.flatMap((p) => [...p.refs])]
          .slice(0, 32)
          .join(" "),
      );
      const all = await this.deps.sources(s.scope).catch(() => [] as Source[]);
      // A source the sync reads is never re-searched: a current copy already sits in the cache the first pass
      // searched, and a poll in flight reads its boundary off what is stored — a re-search's finds, held early,
      // would fake that boundary (`sync.isWarm`).
      const sv = this.sync?.view(s.scope);
      const toSearch = all.filter((x) => !(sv?.isWarm(x.id) ?? false)).slice(0, this.config.companionSearch);
      if (subjectText.length > 0 && toSearch.length > 0) {
        const readMark = this.sync?.mark() ?? 0;
        const span = cue.span
          ? this.spans?.open("search.behind", cue.span, { async: true, sources: toSearch.length })
          : undefined;
        const turn = cue.turn ?? s.turn;
        const started = performance.now();
        let madeEarly = 0;
        let made = 0;
        let serving = true;
        // One call per source, stored as it settles (as `searchCutBehind` does for asks): a connector slower
        // than `companionSearchMs` never hides what the others already answered. Only a page that reached its
        // source is stored — a fan-out cache page was stored by the search that fetched it, under its own
        // read mark; putting it again would mark an older copy freshly read over a newer one.
        const searching = Promise.all(
          toSearch.map((x) =>
            this.fanout
              .search(
                [span ? this.traced(x, span.id) : x],
                { scope: s.scope, text: subjectText, entities: [], limit: 8 },
                {
                  timeoutMs: this.config.sourceTimeoutMs,
                  signal: s.abort.signal,
                },
              )
              .then(([o]) => {
                if (!o || !reachedSource(o)) return o;
                made++;
                if (serving) madeEarly++;
                if (!s.closed) this.store(s, o.items, span?.id ?? cue.span ?? 0, false, readMark, true);
                return o;
              }),
          ),
        );
        const finished = searching
          .then((results) => {
            const outcomes = results.filter((o): o is FanoutOutcome => o !== undefined);
            this.noteLiveRead(s, cue, outcomes);
            if (span) this.spans!.close(span, outcomeAttrs(outcomes));
            // Calls that answered inside the wait counted with the lookup's `sourceCalls` already; the rest
            // get a trace of their own, as a search behind does.
            const late = made - madeEarly;
            if (late > 0) {
              this.trace(s, {
                sessionId: s.id,
                turn,
                event: "search",
                decision: "skipped",
                reason: "companion search behind",
                latencyMs: Math.round(performance.now() - started),
                sourceCalls: late,
                modelCalls: 0,
                costUsd: 0,
                itemIds: [],
              });
            }
            return true;
          })
          .catch(() => {
            if (span) this.spans!.close(span, {});
            return false;
          });
        // Serving never waits on the re-search: what has not answered inside `companionSearchMs` still settles
        // behind, its finds stored for the next read.
        await Promise.race([
          finished,
          new Promise<boolean>((r) => setTimeout(() => r(false), this.config.companionSearchMs)),
        ]);
        serving = false;
        onCalls?.(madeEarly);
        const query = contentTermIds(subjectText, vocab);
        // Any shared subject term reads a hit back; what a hit must still prove is the link (`take`). A page
        // that only refreshed existing items' dates still counts — a corrected date can be the link.
        if (madeEarly > 0 && query.length > 0)
          for (const h of this.deps.cache.search(s.scope, query, query.length, 12, this.now()))
            take({ item: h.item, matched: h.matched, score: h.coverage, sketch: h.sketch, doc: h.doc }, true);
      }
    }
    return out;
  }

  /**
   * `carry`: a user message that names nothing of its own (no entity, at most two content terms) is a follow-up
   * on the request before it — "and the cable?", "who is he again?", "is that time free instead?". Its cue
   * takes the last request's terms and entity words, the content terms of the items that request's answer
   * delivered, and its named days when it names none, so the lookup reads what it is about. A cue with an entity
   * or three terms of its own stands on its own.
   */
  protected carry(s: Session, cue: Cue): void {
    const last = s.lastUser;
    if (!last || s.turn - last.turn > 6) return;
    const own = cue.text ? cue.text.split(" ") : [];
    if (own.length > 2) return;
    // Only a question-shaped follow-up reads the request before it: a bare statement this sparse is chatter
    // about its own words, not a pointer back.
    if (!/\?\s*$/.test(cue.raw)) return;
    if (cue.entities.length > 0) {
      // `frameCarry` off (the lane ablation, D2350): the follow-up stands on its own entity, as before D2255.
      if (!this.config.frameCarry) return;
      // An entity-swapping follow-up asks the same question of a new subject (D2255): "and what about
      // Cloudflare?" after "what did I last pay Link?" is the payment question again — but the sparse typing
      // carries none of its frame, so measured on the real corpus the composition seated the vendor's
      // coverage-heavy noise (domain registrations hold more of the corpus's words) where the exact question
      // seats its receipts. What carries is the frame alone: the request's terms less its entities' words —
      // the prior entities and the delivered items' terms are the old subject's, and carrying them would
      // seat the old vendor's items beside the new question. The lanes that read the question's shape read
      // the carried terms exactly as the typed ones (the payment shape tests the cue's text beside its raw).
      const ownWords = new Set(own);
      const entityWords = new Set(last.entities.flatMap((e) => e.toLowerCase().split(/\s+/)));
      const frame: string[] = [];
      for (const t of last.terms) {
        if (frame.length >= CARRY_TERMS) break;
        if (!entityWords.has(t) && !ownWords.has(t)) frame.push(t);
      }
      if (frame.length > 0) cue.text = `${cue.text} ${frame.join(" ")}`.trim();
      return;
    }
    // A stop-word-only message that is not question-shaped ("and him", "about it") never reaches here —
    // `wantsLookup` drops it as chatter. A question ("who is he again?") does, when a recent request is here
    // to carry (`carryQuestions`); with no own terms it anchors entirely on the request before it.
    const have = new Set(own);
    const extra: string[] = [];
    // What the last request's answer delivered carries its topic first: "order", "shipped", "arrives" live on the
    // item handed, not in the request's words, so a sparse question otherwise shares only its own term with the
    // sibling it asks after ("and the cable?" next to the other order). Bounded to the items sent since that
    // request; the just-delivered item itself stays out through the delivered suppression above (`sameRef`).
    // Kept few: every term the cue adds costs the candidates' coverage, so the cap must leave a follow-up's
    // match a share.
    // The last request's named person is what a follow-up points back at ("Who is he again?"), so the name's
    // words go ahead of the delivered items' and the request's other terms: within the same cap, half a name
    // ("leo" without "park") matches the right person nowhere and everything mentioning a first name.
    const add = (words: readonly string[]) => {
      for (const w of words) {
        if (extra.length >= CARRY_TERMS) break;
        if (!have.has(w)) {
          have.add(w);
          extra.push(w);
        }
      }
    };
    for (const e of last.entities) add(e.toLowerCase().split(/\s+/));
    for (const d of s.delivered) {
      // At or after the request's turn: a packet handed out a turn late (an intervening tool or agent event)
      // still belongs to the answer the follow-up follows.
      if (d.turn < last.turn) continue;
      add(d.terms);
      if (extra.length >= CARRY_TERMS) break;
    }
    add(last.terms);
    if (extra.length > 0) cue.text = `${cue.text} ${extra.join(" ")}`.trim();
    // A pronoun-person follow-up ("Who is he again?", D1983) names nobody: its question words are noise, so the
    // carried name is the whole query and joins the entities the name-paths match on.
    if (ASKS_WHO.test(cue.raw) && last.entities.length > 0) {
      // "who is he" asks after a person: of the last request's names only the person-shaped ones (two
      // words, or an address) can answer it — "Leo Park from Acme" leaves Acme's own record out.
      const people = last.entities.filter(isPersonName);
      const named = people.length > 0 ? people : last.entities;
      cue.entities = [...named];
      cue.text = named.join(" ").toLowerCase();
      // The name is now the cue's identity: rebuild key and id as a hash of the full carried name list, so a
      // who-ask after a different person is no repeat of this one and reads its own cache — "Who is he?" and
      // "Who is she?" start as the same empty key, and no name list is long enough to truncate a digest.
      cue.key = `who:${createHash("sha256")
        .update(
          cue.entities
            .map((e) => e.toLowerCase())
            .sort()
            .join("|"),
        )
        .digest("hex")
        .slice(0, 24)}`;
      cue.id = `cue:${createHash("sha256").update(cue.key).digest("hex").slice(0, 10)}`;
    }
    cue.time ??= last.time;
  }

  /**
   * Whether a request acts on someone (scheduling, writing to them, a task) or arrives from outside.
   */
  private acts(s: Session, cue: Cue, eventKind: string): boolean {
    return (
      eventKind === "external" ||
      eventKind === "ask" ||
      ACTING.has(cue.situation ?? s.situation) ||
      ACTS_ON.test(cue.raw)
    );
  }

  /**
   * The conflict ground's finds (`groundConflict`, D49): candidates about what the request names, tied beyond a name,
   * that `conflict.ts` says conflict with it, with the conflicting consequence finds (`bridged`).
   */
  private conflicts(cue: Cue, pool: Scored[], bridged: ReadonlySet<string>, cls: ActionClass | undefined): Scored[] {
    // A question conflicts with nothing: it changes no action, so there is no action for an item to conflict
    // with — measured on the production shape (D2249), "what did I last pay Link?" read its "pay" as an action,
    // and the vendor's verification-code mail seated as the done-already conflict ahead of the candidates
    // packet's receipts, positionally first in the agent's context. The ask's own composition carries what the
    // question asks after exactly as before; this lane is for what the user is about to do, not what they ask.
    if (
      /^(what|how|when|which|who|whom|whose|why|did|do|does|is|are|was|were|has|have|had|can|could|would|should)\b/i.test(
        cue.raw.trim(),
      ) ||
      cue.raw.trim().endsWith("?")
    )
      return [];
    const hits = pool.filter(
      (x) => this.about(x, cue) && this.beyondName(x, cue) && this.verdict(x.item, cue) === "conflict",
    );
    // A consequence find that conflicts (`bridged`) is about the request by its class's words: for a class whose
    // constraints bind everyone (a change freeze, the user's own passport), whoever it names; for one whose bind one
    // party, when the request names no one or the find names someone it does: a legal hold on another client's
    // records is not this one's. The class's words are a tie beyond a name, so `quietNameOnly` does not gate it.
    const { names, words } = cueNames(cue);
    for (const x of pool) {
      if (!bridged.has(x.item.id) || hits.includes(x)) continue;
      if (cls?.scope === "general" || names.length === 0 || mentionsAny(words, x.item)) hits.push(x);
    }
    return hits;
  }

  /**
   * With `groundAway`, whether an item says someone is away only on days other than the ones the request names: no
   * reason, with no model's say, to raise it (the person is there then).
   */
  private awayElsewhere(item: ContextItem, cue: Cue): boolean {
    const time = cue.time;
    if (!this.config.groundAway || !time || time.days.size === 0) return false;
    const span = absenceSpan(item, cue.at);
    if (span === null || [...time.days].some((d) => d >= span.from && d <= span.to)) return false;
    // An item that names a day the request names is about that day too ("Offsite Fri 6 Nov … Sam is away 9-10 Nov").
    return !daysNamed(item, cue.at).some((d) => time.days.has(d)) && !time.days.has(startDay(item, cue.offset) ?? "");
  }

  /**
   * Each candidate's facts (`decide.ts`), as the rule paths read them, for the lab's candidate dump (`onCandidates`):
   * computed only when a harness wires it. CPU only; at most `decideCandidates` candidates, best scored first.
   */
  protected factsOf(
    s: Session,
    cue: Cue,
    scored: Scored[],
    eventKind: string,
    ctx: {
      probed?: ReadonlySet<string>;
      bridged?: ReadonlySet<string>;
      carded?: ReadonlyMap<string, CardFind>;
    } = {},
  ): { x: Scored; facts: Facts }[] {
    const top = scored[0]?.score ?? 0;
    const days = cue.time?.days;
    const hasDays = days !== undefined && days.size > 0;
    const { words } = cueNames(cue);
    const people = cue.entities.filter((e) => e.includes("@") || e.trim().split(/\s+/).length >= 2);
    const acts = this.acts(s, cue, eventKind);
    const imperative = isImperative(cue.raw);
    const question = /\?\s*$/.test(cue.raw);
    const frame = this.frame(cue);
    const b = (v: boolean) => (v ? 1 : 0);
    return scored.slice(0, this.config.decideCandidates).map((x, rank) => {
      const item = x.item;
      const card = ctx.carded?.get(item.id);
      const day = startDay(item, cue.offset);
      const at = startMs(item);
      const span = hasDays ? absenceSpan(item, cue.at) : null;
      const verdict = this.verdict(item, cue);
      const beyondName = this.beyondName(x, cue);
      const about = this.about(x, cue);
      const unmeasured = unmeasuredLimit(frame, item);
      // Read once: the away test and the fact itself ask the same question.
      const named = mentionsAny(words, item);
      const facts: Facts = {
        score: x.score,
        matched: x.matched,
        rank,
        relScore: top > 0 ? x.score / top : 0,
        entity: b(x.entity === true),
        semantic: x.semantic ?? 0,
        beyond: x.beyond ?? -1,
        beyondName: b(beyondName),
        about: b(about),
        conflict: b(verdict === "conflict"),
        clear: b(verdict === "clear"),
        conflictHit: b(
          verdict === "conflict" && about && beyondName && !bulkMail(item) && !settledOf(item) && !unmeasured,
        ),
        bulk: b(bulkMail(item)),
        settled: b(settledOf(item)),
        awayElsewhere: b(this.awayElsewhere(item, cue)),
        onNamedDay: b(hasDays && days!.has(day ?? "")),
        namesDay: b(hasDays && daysNamed(item, cue.at).some((d) => days!.has(d))),
        dated: b(day !== null),
        upcoming: b(day !== null && at >= cue.at),
        awayOnDay: b(span !== null && [...days!].some((d) => d >= span.from && d <= span.to) && named),
        probed: b(ctx.probed?.has(item.id) === true),
        bridged: b(ctx.bridged?.has(item.id) === true),
        carded: b(card !== undefined),
        cardViolated: b(card?.violated === true),
        cardByName: b(card?.tied === "name"),
        participant: b(people.some((p) => namesParticipant(p, item))),
        mentions: b(named),
        namesRef: b(namesRef(frame, item)),
        unmeasured: b(unmeasured),
        ageDays: day !== null ? Math.log1p(Math.abs(at - cue.at) / 86_400_000) : 0,
        acts: b(acts),
        imperative: b(imperative),
        question: b(question),
        hasDays: b(hasDays),
        external: b(cue.external === true),
      };
      return { x, facts };
    });
  }

  /** The lab's candidate dump (`onCandidates`), when it is wired: ids and numbers, no content. */
  protected dump(
    s: Session,
    path: CandidateDump["path"],
    facts: { x: Scored; facts: Facts }[],
    delivered: readonly Scored[],
    how: string,
    pool?: string[],
  ): void {
    const sink = this.deps.onCandidates;
    if (!sink) return;
    sink({
      sessionId: s.id,
      turn: s.turn,
      path,
      candidates: facts.map((f) => ({ id: f.x.item.id, facts: f.facts })),
      delivered: delivered.map((x) => x.item.id),
      how,
      ...(pool ? { pool } : {}),
    });
  }

  /** The request's frame (`conflict.ts`), read once per cue. */
  private frame(cue: Cue): Frame {
    let f = FRAMES.get(cue);
    if (!f) {
      const names = cleanEntities(cue.entities).filter((e) => !e.includes("@"));
      // The user's wall clock, so "today" and a date's nearest year are their own (D44), as `cue.time.days` are.
      FRAMES.set(cue, (f = frameOf(cue.raw, cue.time?.days ?? null, localNow(cue), names, this.config.conflictVocab)));
    }
    return f;
  }

  /** What an item says about the request's frame: conflict, clear or none (`conflict.ts` `assess`). */
  private verdict(item: ContextItem, cue: Cue, ties?: ReadonlySet<string>): Verdict {
    return assess(this.frame(cue), item, localNow(cue), ties);
  }

  /**
   * Whether an item is about what the request names: a person or organisation it names, a reference it names
   * ("INV-5842"), or two of its terms. A conflict or a clearance is only read from such an item.
   */
  private about(x: Scored, cue: Cue): boolean {
    if (x.matched >= 2 || namesRef(this.frame(cue), x.item)) return true;
    return mentionsAny(cueNames(cue).words, x.item);
  }

  /**
   * With `quietNameOnly`, whether something besides a name ties an item to the request: a word of the request beyond
   * its names and time words, a day it names (the item's own, or one its text names), or a reference it names. A
   * passing mention ("Leila says hi by the way") ties every item of Leila's by her name alone, and no item by anything
   * else: with no model to ask, nothing is pushed. True when the flag is off.
   */
  private beyondName(x: Scored, cue: Cue): boolean {
    if (!this.config.quietNameOnly || x.beyond === undefined || x.beyond > 0) return true;
    // A message arriving from someone is their act, and a request to act on someone ("Book a table for me and Sam",
    // "Send Priya a hamper") is the user's: what bears on that person bears on the act (D44). Neither is a mention.
    if (cue.external || this.imperative(cue)) return true;
    const days = cue.time?.days;
    if (days && days.size > 0) {
      if (days.has(startDay(x.item, cue.offset) ?? "") || daysNamed(x.item, cue.at).some((d) => days.has(d)))
        return true;
    }
    return namesRef(this.frame(cue), x.item);
  }

  /** Whether an imperative's candidate holds evidence beyond the bare participant name
   * (`beyondName` exempts the act). */
  private bearsOnAct(x: Scored, cue: Cue): boolean {
    return x.beyond !== 0 || !this.imperative(cue);
  }

  /** Whether a request is in the imperative; with `conflictVocab`, by its wider verbs too (`MORE_VERBS`). */
  private imperative(cue: Cue): boolean {
    return isImperative(cue.raw, this.config.conflictVocab ? MORE_VERBS : undefined);
  }

  /** With `quietClear`, whether an item is about the request and says its decisive value does not conflict. */
  private cleared(x: Scored, cue: Cue): boolean {
    return this.config.quietClear && this.about(x, cue) && this.verdict(x.item, cue) === "clear";
  }

  private max(): number {
    return this.config.maxItemsPerInjection;
  }

  /**
   * `groundOccasion`: with no model's say, the event a request means by what its title says, the way people name
   * one: by the occasion and who it is with ("dinner with Elena", "push coffee with Kofi"), by the occasion and the
   * day ("where are we having lunch on Monday?"), or, for a message from someone about meeting ("running late, still
   * ok to meet?"), by the event that names them. An event's title holds the request's occasion word (a word of the
   * request other than a name, a date or a stopword) and every word of a name it uses, a first name alone included;
   * or, for a question, the occasion word on a day the request names; or, for a meeting message, the person's name.
   * The one on a day the request names wins, else the soonest still to come (with no day named, a past one is never
   * taken). A named day no such event is on grounds nothing. Only for a request that asks or acts.
   */
  private occasion(
    cue: Cue,
    pool: Scored[],
    eventKind: string,
    acts: boolean,
    meeting: boolean,
  ): { items: Scored[]; how: string } {
    const none = { items: [] as Scored[], how: "" };
    const asks = acts || /\?\s*$/.test(cue.raw) || isAction(cue.raw);
    if (!asks) return none;
    const time = cue.time;
    const names = cleanEntities(cue.entities)
      .filter((e) => !e.includes("@"))
      .map((e) => e.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
      .filter((w) => w.length > 0 && w.every((x) => !TIME_WORD.test(x)));
    const inNames = new Set(names.flat());
    const kinds = (cue.raw.toLowerCase().match(/[\p{L}]{3,}/gu) ?? []).filter(
      (w) => !inNames.has(w) && !isStopword(w) && !TIME_WORD.test(w) && !LEADING.has(w),
    );
    const titleWordsOf = (x: Scored) => new Set(x.item.title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
    const events = pool.filter((x) => startDay(x.item) !== null);
    const onDay = (x: Scored) => time !== null && time.days.has(startDay(x.item, cue.offset) ?? "");
    const pick = (xs: Scored[], how: string, many = false) => {
      const dated = xs.filter(onDay).sort((a, b) => startMs(a.item) - startMs(b.item));
      if (dated.length > 0) return { items: many ? dated.slice(0, this.max()) : [dated[0]!], how: `${how}-day` };
      // A day the request names that no such event is on: the request may be about a new one ("an invite for drinks
      // Saturday"), or where one is going ("move my dinner to Friday"). Which is not for words to say: no ground.
      if (time !== null && time.days.size > 0) return none;
      const next = xs.filter((x) => startMs(x.item) >= cue.at).sort((a, b) => startMs(a.item) - startMs(b.item));
      return next.length > 0 ? { items: [next[0]!], how } : none;
    };
    const named = (t: Set<string>) => names.some((n) => n.every((w) => t.has(w)));
    // An occasion word that is a participant's name is a person the cue did not read as one (lowercase, "with elena").
    const kind = (x: Scored, t: Set<string>) => {
      const people = participantWords(x.item);
      return kinds.some((w) => t.has(w) && !people.has(w));
    };
    const withName = events.filter((x) => {
      const t = titleWordsOf(x);
      return named(t) && kind(x, t);
    });
    if (withName.length > 0) {
      const r = pick(withName, "occasion-person");
      if (r.items.length > 0) return r;
    }
    // By occasion and day alone only for a question about it: an action on a day's occasion ("send the pack before
    // next week's board meeting") is about the action, and the occasion standing as planned is no news.
    if (time !== null && time.days.size > 0 && names.length === 0 && /\?\s*$/.test(cue.raw)) {
      const r = pick(
        events.filter((x) => onDay(x) && kind(x, titleWordsOf(x))),
        "occasion",
        true,
      );
      if (r.items.length > 0) return r;
    }
    if (eventKind === "external" && meeting && names.length > 0) {
      return pick(
        events.filter((x) => named(titleWordsOf(x))),
        "occasion-sender",
      );
    }
    return none;
  }

  /**
   * With no model's say, the best candidate alone, if it is strong enough: several distinct query terms and a score
   * of at least `fallbackScore` (coverage plus the entity bonus, D36). An asking request gets every one of the
   * first three that stands up to it at half that score, since it names more than one fact (D1970).
   */
  private fallback(unsure: Scored[], cue?: Cue): Scored[] {
    const top = unsure[0];
    const c = this.config;
    if (!top || c.fallbackMatchedTerms <= 0 || (c.quietSettled && settledOf(top.item))) return [];
    if (cue && this.awayElsewhere(top.item, cue)) return [];
    if (cue && this.cleared(top, cue)) return [];
    // `fallbackAsks`: a request that asks (a question, or an action) needs an item two of its terms, not three, and
    // half the fallback score: what it asks for is what it means, and a fact that names it is the answer. A
    // question about the world at large ("a good stretch for back pain") names nothing of the user's, and words
    // like "good" or "week" match anything, so the item still needs the two terms its words earn.
    const asks = cue !== undefined && c.fallbackAsks && (/\?\s*$/.test(cue.raw) || isAction(cue.raw));
    const { names: named, words } = asks ? cueNames(cue) : NO_NAMES;
    if (asks) {
      // Every one of the first three that stands up to the request, not only the first that does: a request names
      // more than one fact ("pay the Acme invoice" wants the invoice and the hold on it), and the top one may be
      // about something else. A request that names nothing of the user's still needs two shared terms and half the
      // bar — one common word alone is not evidence (D1970). Look-alikes that contradict it are not handed.
      const hits = unsure
        .slice(0, 3)
        .filter(
          (x) =>
            (named.length === 0 || (/\?\s*$/.test(cue!.raw) && x.matched >= 2) || mentionsAny(words, x.item)) &&
            !bulkMail(x.item) &&
            x.matched >= 2 &&
            x.score >= c.fallbackScore * 0.5 &&
            !(c.quietSettled && settledOf(x.item)) &&
            !this.contradicts(x, cue!) &&
            !this.staleSelf(x.item, cue!) &&
            !this.awayElsewhere(x.item, cue!) &&
            !this.cleared(x, cue!) &&
            this.beyondName(x, cue!) &&
            this.bearsOnAct(x, cue!),
        )
        .slice(0, Math.min(this.config.maxItemsPerInjection, this.config.confidentItems));
      // "Who is he?" asks for the person, not the threads about them: where a hit is the record of the named one —
      // its title is just their name — the mails merely naming them are not the answer.
      if (hits.length > 1 && named.length > 0 && /\bwho\b/i.test(cue!.raw)) {
        const record = hits.filter((x) => named.some((n) => x.item.title.trim().toLowerCase() === n.toLowerCase()));
        if (record.length > 0) return record;
      }
      if (hits.length > 0) return hits;
    }
    const strong =
      !bulkMail(top.item) &&
      top.matched >= c.fallbackMatchedTerms &&
      top.score >= c.fallbackScore &&
      !(cue && this.contradicts(top, cue)) &&
      !(cue && this.staleSelf(top.item, cue));
    return strong && (!cue || (this.beyondName(top, cue) && this.bearsOnAct(top, cue))) ? [top] : [];
  }

  /**
   * Routes, searches the chosen sources live, caches what they return and records which entities they hold. Returns
   * the sources called and the planner's plans for this lookup alone: a session can run an ask and a slow path at once,
   * so plans are never kept on the session where the other could read them.
   */
  /**
   * Re-reads the few hits a connector found but returned as truncated snippets (`lookupHydrateItems`). Connectors
   * commonly search a whole body and answer with only its head: the hit is relevant, but the cached words cannot
   * show why. Only first-party/flat-rate sources are re-read here; a per-call connector is never bought another call.
   * Best-effort and bounded by the lookup's own deadline.
   */
  private async hydrateHits(
    s: Session,
    cue: Cue,
    ids: readonly string[],
    all: readonly Source[],
    readMark: number,
    deadlineAt: number,
    cap = this.config.lookupHydrateItems,
  ): Promise<number> {
    if (cap <= 0 || ids.length === 0 || s.closed) return 0;
    const byId = new Map(all.map((x) => [x.id, x]));
    const picks: { item: ContextItem; source: Source }[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (picks.length >= cap) break;
      if (seen.has(id)) continue;
      seen.add(id);
      const item = this.deps.cache.get(s.scope, id, this.now());
      if (!item || !item.text.endsWith("…")) continue;
      const source = byId.get(item.sourceId);
      if (!source?.fetch || source.callPriced !== false) continue;
      picks.push({ item, source });
    }
    if (picks.length === 0) return 0;
    let calls = 0;
    await Promise.all(
      picks.map(async ({ item, source }) => {
        const left = deadlineAt - performance.now();
        if (s.closed || left < 50) return;
        const got = await this.fanout.fetchChecked(source, s.scope, item.ref, {
          timeoutMs: Math.min(left, this.config.verifyTimeoutMs),
          signal: s.abort.signal,
        });
        if (got.status === "failed" && (got.why === "refused" || got.why === "no-fetch" || got.why === "aborted"))
          return;
        calls++;
        if (got.status !== "ok" || s.closed) return;
        // The source's id and our id; the ref as the fan-out's gate left it. A lookup's copy of a synced item leaves
        // the item synced (`ItemCache.put`), so the sync still owns its freshness and deletion lifecycle.
        const copy = { ...got.item, id: item.id, sourceId: item.sourceId, ref: item.ref };
        if (copy.text === item.text && copy.title === item.title) return;
        this.store(s, [copy], cue.span ?? 0, false, readMark);
      }),
    );
    return calls;
  }

  protected async searchLive(
    s: Session,
    cue: Cue,
    limit: number,
    behind = false,
  ): Promise<{
    calls: number;
    plans?: Trace["plans"];
    probed?: string[];
    looked?: string[];
    consequence?: { cls: ActionClass; ids: string[]; unverified?: string[] };
    /** With `sync`: sources answered from the local index, and listing calls of on-demand polls (in `calls`). */
    local?: number;
    syncCalls?: number;
    /** Every resolved source the sync can copy, whether this lookup routed it or not. */
    listable?: string[];
    /**
     * How each source this lookup chose fared (D127): the fan-out's status, or "local" for one answered from the
     * synced index. A sync poll that failed leaves its source not current, so it is searched live and its status is
     * that search's; probes are extra queries beside a chosen source's own search, which gives the source's status.
     */
    sources?: SourceStatus[];
    /** The user's sources could not be resolved at all: nothing was searched, which is not an empty result. */
    unresolved?: true;
    /** The session ended before the search ran: nothing was searched, which is not an empty result either (D127). */
    closed?: true;
    /**
     * `askBehind` (D430): the chosen sources answered from a copy that was not whole (cut) or not current when the
     * lookup ran, whose poll or live search runs behind. Their "local" status stands only once that work is done.
     */
    behindLocal?: string[];
  }> {
    // Before any call: what this lookup stores was read under it, so a signal while it runs doubts it (D133).
    const readMark = this.sync?.mark() ?? 0;
    let unresolved = false;
    const all = await this.deps.sources(s.scope).catch((): Source[] => {
      unresolved = true;
      return [];
    });
    if (unresolved) return { calls: 0, sources: [], unresolved: true };
    if (s.closed) return { calls: 0, sources: [], closed: true };
    if (all.length === 0) return { calls: 0, sources: [] };
    // `routeLocalHits` (D265): which sources hold the request's best local matches, for routing. Only past the
    // lookup's own width: with as few sources as it searches, every one is searched whatever the order.
    const wide = all.length > Math.min(limit, this.config.lookupSources);
    const localHits = this.config.routeLocalHits && wide ? this.localRouteHits(s, cue) : undefined;
    const boost = addBoosts(
      localHits,
      // `routeSketch` (D322): the sources whose sketches hold the request's rarer terms, read or trimmed.
      this.config.routeSketch && wide ? this.sketchRouteHits(s, cue) : undefined,
    );
    // `sourceKindPrior` (D2015): a cold user's draw favours the kinds a person's requests usually land in.
    const priors = sourcePriors(all, this.config.sourceKindPrior, this.config.sourceKindPriorExtra);
    // Sources search on the request's entities: those mean the user's names as the user's data writes them —
    // "Amex" is "American Express" in the mail — so what is searched is the set `aliasExpand` gives (D2094),
    // the same one `requestAnchors` settles against.
    const entities = aliasExpand(this.deps.cache.aliasTable(s.scope), cue.entities);
    // One deadline for the whole lookup (D140): the on-demand poll, the live search, the planner's cascade and the
    // probes share it. An ask with `askBehind` off waits for its poll, so a poll and a search with deadlines of their
    // own could hold the reader back twice `sourceTimeoutMs` (a listing that hangs, then the search that follows it).
    const deadlineAt = performance.now() + this.config.sourceTimeoutMs;
    const left = () => Math.max(0, deadlineAt - performance.now());
    // The background sync (D57): a source whose synced copy is current answers from the user's local index, at no
    // call; with `syncOnDemand`, a stale one is polled first (one listing call, rather than its search and probes).
    let local: Set<string> | null = null;
    let syncCalls = 0;
    let preRanked: ReturnType<SourceMap["route"]> | null = null;
    let pollable: Set<string> | null = null;
    let cutBehind: Set<string> | undefined;
    let probeLocal: Set<string> | null | undefined;
    // `sourceYield` (D505): the warm copies whose unused live reads are spent: no probe, no cut-copy poll, and on a
    // lookup that does not wait for its poll no search behind. A lookup that waits for its poll still searches a spent
    // cut copy with the rest (more reads, never fewer facts).
    const spent = this.spentSources(s, cue, all, boost);
    const routeSources = (routeLimit: number) =>
      this.deps.sourceMap.route({
        scope: s.scope,
        entities,
        situation: cue.situation ?? s.situation,
        sourceIds: all.map((x) => x.id),
        limit: routeLimit,
        ...(boost ? { boost } : {}),
        ...(priors ? { priors } : {}),
      });
    if (this.sync) {
      // `syncPollWidth` (D263): over that many sources, only the best routed are polled. The lookup is routed once,
      // here, before its poll, and searches the head of the same ranking, so every source it searches was polled
      // (two routes would draw apart: an ask then answered unpolled stale copies as "nothing", review of D263). Under
      // the width nothing changes: the route runs after the poll, as before, and draws as before.
      const width = this.config.syncOnDemand ? this.config.syncPollWidth : 0;
      if (width > 0 && all.length > width) {
        preRanked = routeSources(Math.max(width, limit));
        pollable = new Set(preRanked.map((r) => r.sourceId));
      }
      if (this.config.syncOnDemand) {
        const signal = AbortSignal.any([s.abort.signal, AbortSignal.timeout(left())]);
        const freshening = this.spans?.open("sync.freshen", cue.span, { async: true });
        const tally = { fresh: 0 };
        // A spent copy the cap cut is not polled either: it is answered as held and named "unsearched". A whole copy
        // keeps its poll (a listing is no live read, and without it an ask would call the copy failed).
        const sync = this.sync;
        const sv = sync.view(s.scope);
        const skipPoll =
          spent && this.config.sourceYieldPolls ? (id: string) => spent.has(id) && !sv.complete(id) : null;
        const toPoll = all.filter((x) => (!pollable || pollable.has(x.id)) && !(skipPoll && skipPoll(x.id)));
        const polled = this.sync.freshen(s.scope, toPoll, signal, tally, s.abort.signal).then((calls) => {
          if (freshening) this.spans!.close(freshening, { calls, fresh: tally.fresh, ...(behind ? { behind } : {}) });
          return calls;
        });
        // `syncPollBehind`: the poll is not waited for. This lookup answers from the index as it stands (every warm
        // synced source, current or not); if the poll stores anything, the lookup is made again once it is done
        // (`afterPoll`). The agent's ask waits for it only with `askBehind` off (D430); on, it runs behind too.
        if (behind) {
          // The poll's listing calls are in no lookup's trace (this one's is out before they are counted, and a
          // follow-up runs only when the poll stored something), so the poll gets a trace of its own when it settles:
          // "skipped", not "silent" (it decided nothing), and emitted even if the session has closed by then, as a
          // late reader call is ("reader-late"): the calls were made. A poll that only waited on another's made none.
          const turn = cue.turn ?? s.turn;
          const started = performance.now();
          cue.polled = polled
            .then((calls) => {
              if (calls > 0) {
                this.trace(s, {
                  sessionId: s.id,
                  turn,
                  event: "sync",
                  decision: "skipped",
                  reason: "sync poll behind",
                  latencyMs: Math.round(performance.now() - started),
                  sourceCalls: calls,
                  modelCalls: 0,
                  costUsd: 0,
                  itemIds: [],
                  syncCalls: calls,
                });
              }
              return tally.fresh > 0;
            })
            .catch(() => false);
        } else syncCalls = await polled; // `freshen` stops waiting at the deadline itself (D140, D283)
        if (s.closed) return { calls: syncCalls, syncCalls, sources: [], closed: true };
      }
      // `pushCutBehind` (D405): on a lookup that does not wait for its poll, a cut copy answers here too and is
      // searched behind (below); a follow-up reads what that search stored and starts none of its own.
      if (behind && this.config.pushCutBehind && this.config.syncLocalComplete) {
        cutBehind = new Set();
        local = this.localOf(s, all, behind, cutBehind);
        // The probes keep D264: they search a cut copy live and are not waited for (`probeGraceMs`).
        probeLocal = this.localOf(s, all, behind);
      } else local = this.localOf(s, all, behind);
      // A spent copy answers the probes from what is held too.
      if (spent && spent.size > 0) {
        const base = probeLocal === undefined ? local : probeLocal;
        probeLocal = new Set([...(base ?? []), ...spent]);
      }
    }
    // `askBehind` (D430): which copies answered here before they were whole or current (read once the route is known).
    const now0 = this.now();
    const svNow = this.sync?.view(s.scope);
    const notYet =
      cue.cutStatus && local && svNow
        ? (id: string) => local!.has(id) && (cutBehind?.has(id) === true || !svNow.current(id, now0))
        : null;
    const routing = this.spans?.open("route", cue.span);
    const ranked = preRanked?.slice(0, limit) ?? routeSources(limit);
    if (routing) this.spans!.close(routing, { sources: ranked.length, local: local?.size ?? 0, syncCalls });
    const byId = sourcesById(all);
    const routed = ranked.map((r) => byId.get(r.sourceId)!).filter(Boolean);
    // A source routed on evidence of its items (a name it mentioned, the request's words among its held items), not on
    // the prior's draw or its sketch alone: what `cardsSourceAware` and `syncEngagedDeep` count as one the user uses.
    // A sketch match routes a search but engages no source: counted, it doubled the card calls at 1,000 sources for
    // no more hidden facts (a13-scale.md).
    this.engageSources(
      s,
      cue,
      ranked
        .filter((r) => r.entityHits > 0 || (localHits?.get(r.sourceId) ?? 0) > 0)
        // `sourceYieldEngage` (D601): a source this request reads nothing live of has not earned a deep copy, a
        // daily sweep or the card model either.
        .filter((r) => !(this.config.sourceYieldEarn && this.config.sourceYieldEngage && spent?.has(r.sourceId)))
        .map((r) => r.sourceId),
    );
    // Only the sources not answered locally are searched live; the local ones answer the same query below.
    const found = local ? routed.filter((x) => !local.has(x.id)) : routed;
    // Serving through the planner only in "serve" mode; in "shadow" the lookup is served as without one.
    const planner = this.deps.planner?.mode === "serve" ? this.deps.planner : undefined;
    // Wrapped per lookup (cheap: no state of its own). The fan-out admits each lookup per source id as before (breaker,
    // concurrency, one rate token); every extra call the planner makes takes its own rate token through `permit`, and
    // a shape's query answered recently comes from the fan-out's cache (`planCalls`), at no call.
    // A request about nothing but a time ("what's on my calendar on Sunday?") is sent as a listing of those days, with
    // no words: a calendar that filters by text and time together would find nothing for "calendar sunday" (D44).
    // Any other request keeps its words and no window: its days may be the new slot, not the item it is about.
    // A listing goes only to sources that list by time (a calendar): with no words, any other would return nothing, or
    // everything. With none such, the request is sent with its words as any other.
    const days = cue.time ? [...cue.time.days].sort() : [];
    const listers = onlyTime(cue) ? routed.filter((x) => x.listsByTime === true) : [];
    const listing = listers.length > 0;
    const window = listing
      ? {
          start: days[0]!,
          end: new Date(Date.parse(days.at(-1)!) + 86_400_000).toISOString().slice(0, 10),
          offsetMinutes: cue.offset,
        }
      : undefined;
    // The planner's cascade sends only the calls that can still answer by `deadlineAt`. A listing goes to each source
    // as it is: the planner's shapes are ways of sending words, and it has none.
    const spans = this.spans;
    const searchSpan = spans?.open("search", cue.span, { async: true, listing });
    // With spans on, each call a source answers is a child span of this search (`traced`).
    const sendTo = searchSpan ? (xs: Source[]) => xs.map((x) => this.traced(x, searchSpan.id)) : (xs: Source[]) => xs;
    // With `probeShare`: what the planner and the probes of this lookup send alike is sent once (`SharedCalls`).
    const shared: SharedCalls | undefined = this.config.probeShare ? new Map() : undefined;
    // A planned source's calls, as counted where they reach the connector (`made`), by its index in `chosen`.
    const planned: CountedPlanCalls[] = [];
    const chosen =
      planner && !listing
        ? sendTo(found).map((x) => {
            const via = this.fanout.planCalls(x, shared);
            planned.push(via);
            return new PlannedSource(x, planner, () => this.fanout.permit(s.scope, x.id), via, deadlineAt);
          })
        : listing
          ? sendTo(listers.filter((x) => !local?.has(x.id)))
          : sendTo(found);
    // Probes (`probe`) go out with the lookup, not after it: the slow path waits for the slower of the two, not both.
    // A probe that fails is no probe; a session that closes mid-search leaves it to finish on its own (it checks).
    // The lookup's own search starts first: the fan-out admits a call when it starts (a per-source concurrency slot),
    // and probes started before it could take the slots and leave the request itself skipped as busy.
    const query: SearchQuery = {
      scope: s.scope,
      text: listing ? "" : cue.text,
      entities,
      limit: 8,
      ...(window ? { window } : {}),
    };
    // A poll that used up the deadline leaves no time to search: each chosen source answers from the page the fan-out
    // holds for this query ("cached", or "stale" as a cut-off call would get), else is a timeout with no call. No rate
    // token, concurrency slot or breaker failure is spent on a call that could not answer (the probes' 50 ms).
    const searching =
      left() < MIN_SEARCH_MS
        ? Promise.resolve(
            chosen.map(
              (x): FanoutOutcome =>
                this.fanout.held(x.id, query) ?? { sourceId: x.id, status: "timeout", items: [], latencyMs: 0 },
            ),
          )
        : // What the poll left of the lookup's deadline (D140).
          this.fanout.search(chosen, query, { timeoutMs: left(), signal: s.abort.signal });
    const settled = searching.catch(() => null);
    // As the lookup's own search (D140, D148): with under `MIN_SEARCH_MS` left, no call that could not answer is sent.
    if (spent && cue.cutStatus && cutBehind) {
      // An ask names a copy it did not search (D127): never "local" for a cut copy.
      for (const id of spent) if (cutBehind.has(id)) cue.cutStatus.set(id, UNSEARCHED);
    }
    if (cutBehind && cutBehind.size > 0 && !cue.followUp && left() >= MIN_SEARCH_MS) {
      const behindOf = (listing ? listers : routed).filter((x) => cutBehind!.has(x.id) && !spent?.has(x.id));
      // Sent as the lookup's own search would be: through the planner's cascade (its shapes find what the request's
      // words alone miss), its calls counted where they reach the connector.
      const via: (CountedPlanCalls | undefined)[] = [];
      const behindChosen =
        planner && !listing
          ? sendTo(behindOf).map((x) => {
              const calls = this.fanout.planCalls(x, shared);
              via.push(calls);
              return new PlannedSource(x, planner, () => this.fanout.permit(s.scope, x.id), calls, deadlineAt);
            })
          : sendTo(behindOf);
      if (behindOf.length > 0) this.searchCutBehind(s, cue, behindChosen, via, query, deadlineAt, readMark);
    } else if (cue.cutStatus && cutBehind) {
      // `askBehind` (D430): no search behind was sent (too little of the deadline left, D148), so nothing is reading
      // these copies: "timeout" at once, never "searching" (whose answer promises what follows).
      for (const id of cutBehind) if (!cue.cutStatus.has(id)) cue.cutStatus.set(id, "timeout");
    }
    const probed: ProbeOut = { calls: 0, kept: [] };
    const probing = this.config.probes
      ? this.probe(s, cue, routed, all, listing, probed, settled, shared, {
          local: probeLocal === undefined ? local : probeLocal,
          deadlineAt,
          ...(boost ? { boost } : {}),
        }).catch(() => {})
      : null;
    // The same query answered by the synced sources from the local index (D57): no call, nothing to store.
    const answeredHere = local
      ? this.localAnswer(
          s,
          new Set((listing ? listers : routed).filter((x) => local!.has(x.id)).map((x) => x.id)),
          listing ? "" : cue.text,
          8,
          window,
        ).map((i) => i.id)
      : [];
    const outcomes = await searching;
    this.noteLiveRead(s, cue, outcomes);
    if (searchSpan) spans!.close(searchSpan, outcomeAttrs(outcomes));
    const plans = planner
      ? chosen.flatMap((x) => {
          const last = (x as PlannedSource).last;
          return last ? [{ sourceId: x.id, shapes: last.shapes, calls: last.calls, found: last.found }] : [];
        })
      : undefined;
    // The calls the connectors received: not a source answered by the fan-out's cache, one that joined another
    // lookup's call in flight (the slow path and `readerPush`'s ask search the same words at once), or one a guard
    // refused. A planned source counts the shape calls it sent that reached the connector (a cascade sends two).
    const made = countMadeCalls(outcomes, planned);
    // Each source the lookup chose, as it fared (D127): a listing goes to the sources that list by time, anything else
    // to every routed one; a synced source answered here from the local index, the rest by the fan-out's outcome.
    const statusOf = new Map(outcomes.map((o) => [o.sourceId, o.status]));
    const sources: SourceStatus[] = (listing ? listers : routed).map((x) => ({
      sourceId: x.id,
      status: local?.has(x.id) ? "local" : (statusOf.get(x.id) ?? "error"),
    }));
    const behindLocal = notYet ? sources.filter((x) => notYet(x.sourceId)).map((x) => x.sourceId) : undefined;
    const result = {
      calls: made + syncCalls,
      sources,
      listable: all.filter((x) => typeof x.list === "function").map((x) => x.id),
      ...(plans ? { plans } : {}),
      ...(this.sync ? { local: local?.size ?? 0, syncCalls } : {}),
      ...(behindLocal ? { behindLocal } : {}),
    };
    if (s.closed) return result; // Forgotten or ended mid-search: keep nothing.
    // One shadow lookup per session at a time: shadowing must not pile up work behind a slow connector.
    if (this.deps.planner?.mode === "shadow" && !s.shadowing) {
      const shadowSpan = spans?.open("shadow", cue.span, { async: true });
      s.shadowing = this.shadowLookup(s, found, cue, outcomes).finally(() => {
        s.shadowing = undefined;
        if (shadowSpan) spans!.close(shadowSpan);
      });
    }
    for (let k = 0; k < outcomes.length; k++) {
      const o = outcomes[k]!;
      // One source's items at a time, yielding between: storing a lookup's items (tokenizing, indexing, sketching) is
      // ~80 µs each, and other users' events should not wait behind all of them at once.
      if (k > 0) await yieldToLoop();
      if (s.closed) return result;
      // Mentions are recorded for items new to the cache or changed, so an item many lookups return is not counted
      // each time (that let one item dominate routing, and was ~10% of server CPU). They are written with the put,
      // before the next yield: a session closing in between must not leave items cached whose mentions never land.
      this.store(s, o.items, cue.span ?? 0, false, readMark, true);
    }
    let probeIds: string[] = [];
    let consequenceOut: { cls: ActionClass; ids: string[]; unverified?: string[] } | undefined;
    if (probing) {
      const graceSpan = spans?.open("probes.grace", cue.span, { async: true });
      // The lookup waits at most `probeGraceMs` past its own search for the probes: a slow probe must not hold up
      // what the lookup found. One still running finishes on its own and caches what it finds for later turns; this
      // lookup ranks what the probes found by then, and counts the calls they had sent.
      const grace = this.config.probeGraceMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([probing, new Promise<void>((done) => (timer = setTimeout(done, grace)))]);
      clearTimeout(timer);
      if (graceSpan) spans!.close(graceSpan);
      probeIds = probed.kept.slice(0, 20);
      consequenceOut = probed.consequence;
    }
    // What the request's own search returned, beside the probes' finds: an item both found is twice supported.
    const looked = [...outcomes.flatMap((o) => o.items.map((i) => i.id)), ...answeredHere];
    if (probing && this.config.probeYield) this.economy.claimed(s.scope, looked);
    // A consequence hit is first: its warning is the one kind of find that can reverse the action, and the
    // constraint term that made the probe hit may itself live in the snippet's omitted tail. Other probes come
    // before the request's own search hits: a lexical hit can still rank on its terms in a snippet, while a
    // semantic/topic hit often cannot.
    result.calls += await this.hydrateHits(
      s,
      cue,
      consequenceOut?.ids ?? [],
      all,
      readMark,
      deadlineAt,
      this.config.consequenceHydrateItems,
    );
    result.calls += await this.hydrateHits(
      s,
      cue,
      [...(consequenceOut?.ids ?? []), ...probeIds, ...looked],
      all,
      readMark,
      deadlineAt,
    );
    // A truncated consequence hit is admitted only so its body can verify the class term. If the bounded re-read
    // did not happen or the body still does not show one, it is only a fuzzy probe hit and must not borrow the
    // class's generic ties as a warning.
    if (consequenceOut?.unverified?.length) {
      const unverified = new Set(consequenceOut.unverified);
      const verified = consequenceOut.ids.filter((id) => {
        if (!unverified.has(id)) return true;
        const item = this.deps.cache.get(s.scope, id, this.now());
        if (!item) return false;
        // Verification reads the body the connector matched, not only the first scan window: a long notice can put
        // its class term after the prohibition that term legitimises.
        const text = `${item.title}\n${item.text}`;
        return matchesClass(consequenceOut!.cls, text, text.length);
      });
      consequenceOut = verified.length > 0 ? { cls: consequenceOut.cls, ids: verified } : undefined;
    }
    if (probing) {
      return {
        ...result,
        calls: result.calls + probed.calls,
        probed: probeIds,
        looked,
        ...(consequenceOut ? { consequence: consequenceOut } : {}),
      };
    }
    return result;
  }

  /**
   * `sourceYield` (D505): the user's warm synced copies this request skips live reads of (no probe, no cut-copy
   * poll, no search behind; a lookup that waits for its poll still searches a spent cut copy): a source whose own run
   * of reads with nothing used has reached `sourceYieldRun` (never for a request that names an entity the source
   * mentioned), or, with `sourceYieldEarn` (D600, D603), one with no item ever used that the request has no strong
   * evidence for. Only a warm copy: it answers from what is held, where a source with no copy would answer nothing.
   * Null when the switch is off or no source is spent.
   */
  private spentSources(
    s: Session,
    cue: Cue,
    all: readonly Source[],
    boost: ReadonlyMap<string, number> | undefined,
  ): Set<string> | null {
    const c = this.config;
    // `sourceYieldEarn` (D600) acts from a user's first request: nothing has been read yet, and nothing has earned.
    if (!this.yields || !this.sync || (!c.sourceYieldEarn && this.yields.size(s.scope) === 0)) return null;
    const now = this.now();
    const evidence = this.evidenceFor(s, cue, boost);
    const sv = this.sync.view(s.scope);
    let out: Set<string> | null = null;
    for (const x of all) {
      const kind = evidence(x.id);
      const run = this.yields.run(s.scope, x.id, now);
      const limit = kind === 2 ? 0 : c.sourceYieldRun;
      // The earn rule reads a copy's never-yielded state as unearned reads. A copy the cap or horizon cut can never
      // yield while it is never searched, and its search is the only path to the tail the copy does not hold
      // (D2306): the earn clause is for whole copies, whose index answers for them. Fruitless searches of a cut
      // copy still spend it by the run.
      const unearned = c.sourceYieldEarn && sv.complete(x.id) && kind < 2 && !this.yields.hasYielded(s.scope, x.id);
      // Half a read of slack: a run decays from the moment of its last read, so 4 reads read 3.999 a minute later.
      const spent = (limit > 0 && run > limit - 0.5) || unearned;
      if (spent && sv.isWarm(x.id)) (out ??= new Set()).add(x.id);
    }
    return out;
  }

  /**
   * `sourceYield` (D505): what the request has for a source: 2, it names an entity the source's items mentioned (the
   * source map); 1, its words are among the source's held items or in its sketch (`boost`); 0, nothing. With
   * `sourceYieldEarn` (D600) a word of the request that few of the user's sources hold counts as a name (2), and
   * with `sourceYieldNames` (D601) a name many of them mention counts only for a source with an item used.
   */
  private evidenceFor(s: Session, cue: Cue, boost: ReadonlyMap<string, number> | undefined): (id: string) => Evidence {
    let named: Set<string> | undefined;
    return (id) => {
      if (!named) {
        named = new Set();
        // `sourceYieldNames` (D601): a name more sources than that mention says little about any one of them; it
        // stays evidence for a source that has had an item used (the user's own mailbox names most people).
        const common = this.config.sourceYieldEarn ? this.config.sourceYieldNames : 0;
        // The entities as expanded (D2094): the source map records an item's names as its data writes them —
        // the mail's party is "american express", which "amex" only reaches through the alias table.
        for (const e of aliasExpand(this.deps.cache.aliasTable(s.scope), cue.entities)) {
          const holders = this.deps.sourceMap.sourcesFor(s.scope, e);
          const weak = common > 0 && holders.length > common;
          for (const m of holders) if (!weak || this.yields?.hasYielded(s.scope, m.sourceId)) named.add(m.sourceId);
        }
        if (this.config.sourceYieldEarn && this.config.sourceYieldRare > 0 && this.sync) {
          const terms = sketchTerms(
            `${cue.text} ${aliasExpand(this.deps.cache.aliasTable(s.scope), cue.entities).join(" ")}`,
          ).slice(0, MAX_SKETCH_TERMS);
          const rare = this.sync.rareHolders(s.scope, terms.map(termHashes), this.config.sourceYieldRare);
          for (const id of rare) named.add(id);
        }
      }
      if (named.has(id)) return 2;
      if ((boost?.get(id) ?? 0) > 0) return 1;
      return 0;
    };
  }

  /**
   * `sourceYield` (D505): books a live read against each source that answered one, once a source a turn: the push,
   * its probes and an ask of the same turn often join one call. Only an answer counts ("ok": the connector was
   * called and replied): a failure, a timeout or a guard's refusal says nothing about what the source holds, and a
   * page from the fan-out's cache was no call. Only a warm copy's source: no other is ever skipped, so its run
   * would count reads the rule cannot act on.
   */
  private noteLiveRead(s: Session, cue: Cue, outcomes: readonly FanoutOutcome[]): void {
    if (!this.yields || !this.sync || s.closed) return;
    if (s.liveReads?.turn !== s.turn) s.liveReads = { turn: s.turn, ids: new Set() };
    const seen = s.liveReads.ids;
    const fresh: string[] = [];
    for (const o of outcomes) {
      if (o.status !== "ok" || seen.has(o.sourceId) || !this.sync.isWarm(s.scope, o.sourceId)) continue;
      seen.add(o.sourceId);
      fresh.push(o.sourceId);
    }
    if (fresh.length === 0) return;
    this.yields.read(s.scope, fresh, this.now());
  }

  /**
   * `pushCutBehind` (D405): the live search D264 makes of cut copies, run behind a lookup that answered them from the
   * index. Same query, same deadline, same fan-out (breaker, rate, a call in flight joined). What it returns is stored
   * as the lookup's own finds are, and it joins `cue.polled`: if it stored anything new, the lookup's follow-up and
   * the push's second reading run on the index it refreshed. Its calls get a trace of their own when it settles, as a
   * poll behind does. Never throws.
   */
  private searchCutBehind(
    s: Session,
    cue: Cue,
    sources: Source[],
    via: readonly (CountedPlanCalls | undefined)[],
    query: SearchQuery,
    deadlineAt: number,
    readMark: number,
  ): void {
    const turn = cue.turn ?? s.turn;
    const started = performance.now();
    const span = this.spans?.open("search.behind", cue.span, { async: true, sources: sources.length });
    const opts = { timeoutMs: Math.max(0, deadlineAt - performance.now()), signal: s.abort.signal };
    // `askBehind` (D430): one source at a time (the same calls as one fan-out), each stored as it settles and its
    // outcome noted only then, so an ask that stops waiting ranks every source it calls answered on what it found.
    const each = cue.cutStatus;
    let early = 0;
    const searching = each
      ? Promise.all(
          sources.map((x) =>
            this.fanout.search([x], query, opts).then(([o]) => {
              if (!s.closed) early += this.store(s, o!.items, cue.span ?? 0, false, readMark, true);
              each.set(o!.sourceId, o!.status);
              return { ...o!, items: [] };
            }),
          ),
        )
      : this.fanout.search(sources, query, opts);
    // On the ask's path the outcomes come back with no items: each page was stored above as its source answered.
    const work = searching
      .then(async (outcomes) => {
        const made = countMadeCalls(outcomes, via);
        this.noteLiveRead(s, cue, outcomes);
        if (span) this.spans!.close(span, outcomeAttrs(outcomes));
        if (made > 0) {
          this.trace(s, {
            sessionId: s.id,
            turn,
            event: "search",
            decision: "skipped",
            reason: "cut search behind",
            latencyMs: Math.round(performance.now() - started),
            sourceCalls: made,
            modelCalls: 0,
            costUsd: 0,
            itemIds: [],
          });
        }
        let fresh = early;
        for (let k = 0; k < outcomes.length; k++) {
          if (k > 0) await yieldToLoop();
          if (s.closed) return false;
          fresh += this.store(s, outcomes[k]!.items, cue.span ?? 0, false, readMark, true);
        }
        return fresh > 0;
      })
      .catch(() => false);
    const before = cue.polled;
    cue.polled = before ? Promise.all([before, work]).then(([a, b]) => a || b) : work;
  }

  /**
   * The checks a request implies but does not ask for (`probes.ts`): its people, their organisations and its topic as
   * short queries, and the day an action names listed from sources that list by time. Their items are cached as the
   * lookup's are; the ids found for people, organisations and the day are returned for this lookup alone to rank and
   * seat with the judge (never kept on the session, where a later turn or a concurrent ask would see them). At most
   * `probeCalls` source calls, all within one `sourceTimeoutMs` deadline: the day, the people and the topic go out
   * together, the organisation after the people it is read from.
   */
  private async probe(
    s: Session,
    cue: Cue,
    found: Source[],
    all: Source[],
    listed: boolean,
    out: ProbeOut,
    searched: Promise<unknown>,
    shared?: SharedCalls,
    opts: ProbeOpts = {},
  ): Promise<void> {
    // Before the probes' calls: what they store was read under it (D133).
    const readMark = this.sync?.mark() ?? 0;
    const lanes = new Map<string, Promise<unknown>>();
    const budget = opts.budget ?? this.config.probeCalls;
    const local = opts.local ?? null;
    const spans = this.spans;
    const probesSpan = spans?.open("probes", cue.span, { async: true });
    // Calls the consequence probe made (outside `budget`).
    let extra = 0;
    const deadline = opts.deadlineAt ?? performance.now() + this.config.sourceTimeoutMs;
    const kept = out.kept;
    const send = async (
      kind: ProbeKind,
      sources: Source[],
      text: string,
      window?: SearchQuery["window"],
      keep = true,
      onAnswer?: (sourceId: string, page: ContextItem[]) => void,
    ): Promise<ContextItem[]> => {
      if (!spans) return sendOne(kind, sources, text, window, keep, onAnswer, 0);
      const sp = spans.open(`probe.${kind}`, probesSpan!.id, { async: true, sources: sources.length });
      const callsBefore = out.calls;
      try {
        return await sendOne(kind, sources, text, window, keep, onAnswer, sp.id);
      } finally {
        spans.close(sp, { calls: out.calls - callsBefore });
      }
    };
    const sendOne = async (
      kind: ProbeKind,
      sources: Source[],
      text: string,
      window: SearchQuery["window"] | undefined,
      keep: boolean,
      onAnswer: ((sourceId: string, page: ContextItem[]) => void) | undefined,
      parent: number,
    ): Promise<ContextItem[]> => {
      // Synced sources whose copy is current answer from the local index (D57), at no call and outside `probeCalls`.
      let here: ContextItem[] = [];
      if (local) {
        const localSources = sources.filter((x) => local.has(x.id));
        if (localSources.length > 0) {
          here = this.localAnswer(s, new Set(localSources.map((x) => x.id)), text, window ? 20 : 5, window);
          if (keep) for (const i of here) if (!kept.includes(i.id)) kept.push(i.id);
          // With hydration on, a synced copy can be an index of snippets rather than of the bodies the connector
          // searches. An empty local answer is then no evidence of absence: a first-party/flat-rate source is asked
          // live once, but only one that can read the hit whole: a fetchless connector's second snippet cannot
          // supply the omitted words, yet its slot can crowd out a connector that can. Priced or unknown sources
          // keep the local answer rather than buying another call.
          const answered = new Set(here.map((i) => i.sourceId));
          const incomplete = new Set(
            localSources
              .filter(
                (x) =>
                  text.length > 0 &&
                  (this.config.lookupHydrateItems > 0 ||
                    (kind === "consequence" && this.config.consequenceHydrateItems > 0)) &&
                  x.callPriced === false &&
                  x.fetchesById === true &&
                  !answered.has(x.id),
              )
              .map((x) => x.id),
          );
          sources = sources.filter((x) => !local.has(x.id) || incomplete.has(x.id));
        } else {
          sources = sources.filter((x) => !local.has(x.id));
        }
        if (sources.length === 0) return here;
      }
      const ids = sources.map((x) => x.id);
      const key = `${text}|${window ? `${window.start}/${window.end}` : ""}|${ids.join(",")}`;
      // Probed recently by this user (any of their sessions): its finds at no call, while every one is still cached.
      const hits = this.deps.cache.probeHits(s.scope, key, this.config.probeMemoMs, this.now());
      if (hits) {
        if (keep) for (const h of hits) if (!kept.includes(h.item.id)) kept.push(h.item.id);
        return [...here, ...hits.map((h) => h.item)];
      }
      // The probe economy (`economy.ts`): a source whose answer to this query has likely not changed, or where this
      // kind of probe has not been yielding, is not called; its last answer, while still cached, stands in.
      const asked = `${text}|${window ? `${window.start}/${window.end}` : ""}`;
      const reused: ContextItem[] = [];
      let live = sources;
      if (this.config.probeFresh || this.config.probeYield) {
        live = [];
        const now = this.now();
        for (const source of sources) {
          const unchanged =
            this.config.probeFresh &&
            this.economy.changeChance(s.scope, source.id, asked, now) < this.config.probeFreshFloor;
          const idle =
            !unchanged &&
            this.config.probeYield &&
            !this.economy.worth(s.scope, kind, source.id, this.config.probeYieldFloor);
          const last = unchanged || idle ? this.economy.lastIds(s.scope, source.id, asked) : null;
          const held = last ? this.deps.cache.hits(s.scope, last, now) : [];
          // Unchanged but no longer cached: asked again, since nothing stands in for it.
          if (!idle && (!unchanged || !last || held.length < last.length)) {
            live.push(source);
            continue;
          }
          for (const h of held) reused.push(h.item);
        }
        if (keep) for (const i of reused) if (!kept.includes(i.id)) kept.push(i.id);
      }
      // The consequence probe is bounded by its own `consequenceSources`, on top of `probeCalls`: it must never take
      // the calls an organisation probe, sent after the people it is read from, would need.
      const own = kind === "consequence";
      const to = own ? live : live.slice(0, Math.max(0, budget - (out.calls - extra)));
      if (to.length === 0 || s.closed || deadline - performance.now() < 50) return [...here, ...reused];
      out.calls += to.length;
      if (own) extra += to.length;
      // A day's listing is the whole day (a busy one has more than a search's page); a query, its first page.
      const query = {
        scope: s.scope,
        text,
        entities: text ? [text] : [],
        // Shared with the planner's queries (`probeShare`), its page size: either may answer for the other.
        limit: probeLimit(window, shared),
        ...(window ? { window } : {}),
      };
      const attempt = async (source: Source): Promise<FanoutOutcome | null> => {
        const left = deadline - performance.now();
        if (s.closed || left < 50) return null;
        // The planner sent the same query to this source in this lookup: its answer, at no call.
        const sk = shared && !window ? sharedKey(source.id, query) : "";
        const had = sk ? shared!.get(sk) : undefined;
        if (had) {
          const items = await had.catch(() => null);
          if (items) return { sourceId: source.id, status: "cached", items, latencyMs: 0 };
        }
        const run = this.fanout.search([parent ? this.traced(source, parent) : source], query, {
          timeoutMs: left,
          signal: s.abort.signal,
        });
        if (sk) {
          const answered = new Set(["ok", "cached", "stale"]);
          shared!.set(
            sk,
            run.then(([o]) => (o && answered.has(o.status) ? o.items : null)),
          );
        }
        const [o] = await run;
        return o ?? null;
      };
      // One probe call per source at a time, in this lookup: with the lookup's own call, that is two, the fan-out's
      // starting concurrency per source. One skipped as busy anyway (another lookup of the user's holds the slots)
      // is tried once more when the lookup's own search is done.
      const one = (source: Source) => {
        const run = (lanes.get(source.id) ?? Promise.resolve()).then(async () => {
          const o = await attempt(source);
          if (o?.status !== "busy") return o;
          await searched;
          return attempt(source);
        });
        lanes.set(
          source.id,
          run.catch(() => null),
        );
        return run;
      };
      const outcomes = (await Promise.all(to.map(one))).filter((o): o is FanoutOutcome => o !== null);
      this.noteLiveRead(s, cue, outcomes);
      // A page of the probe's own size from each source, even when the call was the planner's (8 items): more would
      // crowd the probes' seats with the judge (live, the judge passed fewer planted items with them).
      const items = outcomes.flatMap((o) => o.items.slice(0, window ? 20 : 5));
      const whole = window ? 20 : 5;
      // A call the fan-out did not make (busy, limited, open, answered from its cache, joined in flight, past the
      // deadline) is no call.
      const unmade = to.length - outcomes.filter(reachedSource).length;
      out.calls -= unmade;
      if (own) extra -= unmade;
      // A consequence probe's answers are always recorded: which of its terms each source was asked, and when, is
      // what rotates them and what its later lookups recall (`consequence`).
      const learn = this.config.probeFresh || this.config.probeYield || this.config.consequenceProbe;
      if (!s.closed && learn) {
        const now = this.now();
        for (const o of outcomes) {
          if (o.status !== "ok") continue;
          const page = o.items.slice(0, whole);
          this.economy.answered(s.scope, o.sourceId, asked, page, now, kind === "consequence");
          onAnswer?.(o.sourceId, page);
          // A name of several words teaches how the source searches them (`consequenceProbe` picks its query by it).
          if (this.config.consequenceProbe && (kind === "person" || kind === "second" || kind === "org")) {
            const words = text
              .toLowerCase()
              .split(/\s+/)
              .filter((w) => w.length > 1);
            this.economy.observeForm(s.scope, o.sourceId, words, page);
          }
          if (!this.config.probeYield) continue;
          // New to the user's cache (read before it is stored): what this call alone brought.
          const fresh = page.filter((i) => this.deps.cache.fetchedAt(s.scope, i.id) === undefined).map((i) => i.id);
          this.economy.called(s.scope, kind, o.sourceId, fresh);
        }
      }
      if (!s.closed) {
        const kept = whole > 5 && !window ? outcomes.flatMap((o) => o.items.slice(0, whole)) : items;
        this.store(s, kept, parent, false, readMark, true);
      }
      if (keep) for (const i of items) if (!kept.includes(i.id)) kept.push(i.id);
      // Only a complete answer is remembered: a source that failed or timed out is asked again next time.
      if (outcomes.length === to.length && live.length === to.length && outcomes.every((o) => o.status === "ok")) {
        this.deps.cache.rememberProbe(
          s.scope,
          key,
          [...items, ...reused].map((i) => i.id),
          PROBE_MEMO,
          this.now(),
        );
      }
      return [...here, ...items, ...reused];
    };
    const c = this.config;
    const off = new Set(c.probeOff);
    // An action on a named day: what is already that day is what it may clash with. Runs of consecutive days, each
    // listed whole: one span over separate days would page out the days asked for.
    const days = cue.time ? [...cue.time.days].sort() : [];
    const windows: SearchQuery["window"][] = [];
    if (
      !off.has("day") &&
      !listed &&
      days.length > 0 &&
      days.length <= RANGE_MAX_DAYS &&
      (isScheduling(cue.raw) || ASKS_FREE.test(cue.raw) || (onlyTime(cue) && ASKS_SCHEDULE.test(cue.raw)))
    ) {
      const next = (d: string) => new Date(Date.parse(d) + 86_400_000).toISOString().slice(0, 10);
      for (let i = 0; i < days.length;) {
        let j = i;
        while (j + 1 < days.length && days[j + 1] === next(days[j]!)) j++;
        windows.push({ start: days[i]!, end: next(days[j]!), offsetMinutes: cue.offset });
        i = j + 1;
      }
    }
    const listers = all.filter((x) => x.listsByTime === true);
    // A person or organisation goes to the sources most likely to hold them, by the source map's own record of which
    // sources mention which names (any source may, not only the lookup's): three per name, not every source.
    const byId = sourcesById(all);
    const allIds = all.map((x) => x.id);
    // `sourceKindPrior` (D2015): the same cold-user prior as the lookup's own route.
    const priors = sourcePriors(all, this.config.sourceKindPrior, this.config.sourceKindPriorExtra);
    const routeFor = (name: string, limit = c.probePeopleSources) =>
      this.deps.sourceMap
        .route({
          scope: s.scope,
          entities: [name],
          situation: cue.situation ?? s.situation,
          sourceIds: allIds,
          limit,
          ...(opts.boost ? { boost: opts.boost } : {}),
          ...(priors ? { priors } : {}),
        })
        .map((r) => byId.get(r.sourceId)!)
        .filter(Boolean);
    const people = off.has("people") ? [] : cue.entities.slice(0, 2);
    // `probeTopicAlone`: the topic only for a request that names no one (with people, their probes find what the topic
    // would: held-out funnels returned as many planted items without it, at fewer calls).
    const topic =
      off.has("topic") || (c.probeTopicAlone && people.length > 0) ? "" : topicOf(cue.text.split(" "), cue.entities);
    // The organisations of the request's people, from what came back for them; what is said of someone's
    // organisation (a hold, a policy) applies to them.
    const byPeople = (async () => {
      // The request's first person to `probePeopleSources` sources, a second to `probeSecondSources`. With
      // `probeYield`, the first goes to every source, best first, and the user's own yields drop the sources where
      // their person probes find nothing: which sources hold a user's people is learned, not guessed at three.
      const wide = c.probeYield ? all.length : c.probePeopleSources;
      const first = await Promise.all(
        people.map((q, i) =>
          send(i === 0 ? "person" : "second", routeFor(q, i === 0 ? wide : c.probeSecondSources), q),
        ),
      );
      const reading = off.has("org") ? undefined : spans?.open("orgs", probesSpan!.id);
      const orgs = off.has("org") ? [] : orgsOf(people, first.flat()).slice(0, 1);
      if (reading) spans!.close(reading, { orgs: orgs.length });
      for (const org of orgs) {
        if (!cue.entities.includes(org)) await send("org", routeFor(org), org);
      }
    })();
    // `probeRoles`: someone named by their relation ("my manager"), to the lookup's best two sources.
    const roles = c.probeRoles && !off.has("roles") ? rolesOf(cue.raw) : [];
    // `consequenceProbe`: a request that acts, of an action class (`consequence.ts`), asks its class's constraint
    // vocabulary of the sources best for that class: what would stop the action, in words the request never uses.
    // An imperative or an arriving message, not `isAction` or `ACTS_ON` (which match "tell", "ping" anywhere): a
    // question that mentions a release ("did Sam tell you whether the release went out?") is no release.
    const intent =
      /\b(?:i (?:need|want|have|plan|mean|intend) to|i'm (?:going|planning) to|we (?:need|want|have|plan|mean|intend) to|we should|let's|should i|can i|it's time to|(?:can|could) you (?:sort|book|send|arrange|confirm|check whether|check if|get|draft))\b/i.exec(
        cue.raw.trim(),
      );
    const terseAction =
      cue.raw.trim().length <= 100 &&
      !/^(?:what|why|how|when|did|does|do|is|are|was|were|have|has|can you tell me|could you tell me)\b/i.test(
        cue.raw.trim(),
      ) &&
      /\b(?:book|send|confirm|cancel|pay|arrange|schedule|sort)\b/i.test(cue.raw) &&
      /\?\s*$/.test(cue.raw);
    const acts = isImperative(cue.raw) || cue.external === true || intent !== null || terseAction;
    const actionText = intent ? cue.raw.slice(intent.index) : cue.raw;
    const cls = c.consequenceProbe && !off.has("consequence") ? actionClass(actionText, acts) : null;
    await Promise.all([
      ...windows.map((w) => send("day", listers, "", w)),
      byPeople,
      ...roles.map((r) => send("role", found.slice(0, 2), r)),
      // The topic's finds share the request's words, and rank on them; the others get seats of their own.
      ...(topic
        ? [
            send(
              "topic",
              found.slice(0, this.config.probeTopicSources),
              topic,
              undefined,
              // Ordinarily a topic find ranks on the request's own words, so it needs no probe seat. When hits are
              // hydrated, keep it: a snippet index may not hold those words until the hit's body is re-read.
              this.config.lookupHydrateItems > 0,
            ),
          ]
        : []),
      // Last: a source's probe calls go one at a time, and the request's own probes go first.
      ...(cls ? [this.consequence(s, cls, all, found, send, out)] : []),
    ]);
    if (probesSpan) spans!.close(probesSpan, { calls: out.calls });
  }

  /**
   * The consequence probe (`consequenceProbe`, `consequence.ts`): the request's action class's constraint vocabulary,
   * to the `consequenceSources` sources best for that class. With `probeYield`, best is learned per user (the upper
   * bound of what that class's probes have yielded at each source, an untried source first); without, the lookup's own
   * routing. A source learned to search any word gets every term in one query; one learned to need every word gets one
   * term, the next not yet asked (`nextTerm`), so a run of lookups of the class covers its vocabulary at one call each.
   * Its finds that hold a class term, with those its class's earlier queries found that are still cached, are this
   * lookup's consequence finds (never kept on the session).
   */
  private async consequence(
    s: Session,
    cls: ActionClass,
    all: Source[],
    found: Source[],
    send: ProbeSend,
    out: ProbeOut,
  ): Promise<void> {
    // One arm per source for every class: where a user's notices, policies and alerts live (their mail, a chat's
    // channels, a shared drive) is the same whatever the action.
    const kind: ProbeKind = "consequence";
    const now = this.now();
    const joined = cls.terms.join(" ");
    const ids = new Set<string>();
    const unverified = new Set<string>();
    const take = (items: ContextItem[]) => {
      for (const i of items) {
        // Cached and recalled items can already be hydrated bodies. Read the same span verification did, or a
        // warning verified on one request disappears from the cache's own consequence matches on the next.
        const text = `${i.title}\n${i.text}`;
        if (matchesClass(cls, text, text.length)) ids.add(i.id);
      }
    };
    // The user's cache first, at no call: an item an earlier lookup or probe brought in that holds a class term. The
    // sources such items came from are where the user's constraints of this kind are written (a #legal channel, a
    // calendar of freeze windows): they are asked first, while no yield is learned.
    const where = new Map<string, number>();
    const vocab = this.deps.cache.peekVocab(s.scope);
    const t = vocab ? termIds(joined, vocab, false) : null;
    const cached =
      t && t.n > 0 ? this.deps.cache.search(s.scope, Array.from(t.ids.subarray(0, t.n)), t.n, 12, now) : [];
    for (const h of cached) where.set(h.item.sourceId, (where.get(h.item.sourceId) ?? 0) + 1);
    const order = [...found, ...all.filter((x) => !found.includes(x))];
    const ranked = order
      .map((x, i) => ({
        x,
        i,
        b: this.config.probeYield ? this.economy.bound(s.scope, kind, x.id) : 1,
        w: where.get(x.id) ?? 0,
      }))
      .sort((a, b) => b.b - a.b || b.w - a.w || a.i - b.i)
      .map((r) => r.x);
    await Promise.all(
      ranked.slice(0, this.config.consequenceSources).map(async (source) => {
        // Every term at once only where the source is known to search any word; one term works everywhere.
        const text = this.economy.formOf(s.scope, source.id) === "any" ? joined : this.nextTerm(s, cls, source.id, now);
        if (!text) return;
        // What a source answers to every term at once teaches how it searches (`ProbeEconomy.observeForm`).
        const learn = (id: string, page: ContextItem[]) => {
          if (text === joined) this.economy.observeForm(s.scope, id, cls.terms, page, true);
        };
        const got = await send(kind, [source], text, undefined, false, learn);
        // With hydration on, a truncated live consequence hit needs no term visible in its snippet: the connector
        // was asked only this class's constraint vocabulary, and connectors that search the whole body can return a
        // snippet before the matching term. A complete hit still must show one (`take`), as cached and recalled
        // hits must: without that gate a fuzzy or irrelevant payment hit can borrow the class's generic ties.
        for (const i of got) {
          if (matchesClass(cls, `${i.title}\n${i.text}`)) ids.add(i.id);
          else if (
            (this.config.lookupHydrateItems > 0 || this.config.consequenceHydrateItems > 0) &&
            i.text.endsWith("…")
          ) {
            ids.add(i.id);
            unverified.add(i.id);
          }
        }
      }),
    );
    if (s.closed) return;
    // This lookup's own finds first (the bound below keeps the first), then the cache's.
    take(cached.map((h) => h.item));
    // What the class's queries found at earlier lookups, at any source, while still cached: a freeze found when the
    // last release was asked for still stands in the way of this one.
    for (const source of all) {
      for (const q of [joined, ...cls.terms]) {
        const last = this.economy.lastIds(s.scope, source.id, `${q}|`);
        if (last) take(this.deps.cache.hits(s.scope, last, now).map((h) => h.item));
      }
    }
    if (ids.size > 0) {
      const chosen = [...ids].slice(0, MAX_CONSEQUENCE);
      const pending = chosen.filter((id) => unverified.has(id));
      out.consequence = { cls, ids: chosen, ...(pending.length > 0 ? { unverified: pending } : {}) };
    }
  }

  /**
   * The class term to ask a source that needs every word: the first never asked there, else the one asked longest
   * ago once its answer may have changed (past `probeMemoMs`); null when every term was asked recently.
   */
  private nextTerm(s: Session, cls: ActionClass, sourceId: string, now: number): string | null {
    let best: string | null = null;
    let bestAt = Infinity;
    for (const t of cls.terms) {
      const at = this.economy.askedAt(s.scope, sourceId, `${t}|`);
      if (at === null) return t;
      if (at < bestAt) [best, bestAt] = [t, at];
    }
    return best !== null && now - bestAt >= this.config.probeMemoMs ? best : null;
  }

  /**
   * Caches sanitized items, read under `readMark` (`Sync.mark` when their read began), and records the entity mentions
   * of those new to the cache or changed.
   */
  protected store(
    s: Session,
    items: ContextItem[],
    parent: number,
    synced: boolean,
    readMark: number,
    snippets = false,
  ): number {
    const spans = this.spans;
    const putting = items.length > 0 ? spans?.open("cache.put", parent, { items: items.length }) : undefined;
    const added = this.deps.cache.put(s.scope, items, this.now(), true, synced, readMark, 0, snippets);
    if (putting) spans!.close(putting, { added: added.length });
    this.deps.semantic?.prepare(s.scope, added);
    // An item seen again unchanged keeps its card alive; one evicted by the same put is not carded at all.
    if (this.config.cards)
      this.deps.cards?.touch(
        s.scope,
        items.map((i) => i.id),
      );
    this.enqueueCards(s.scope, added);
    this.recordMentions(s.scope, added, parent);
    return added.length;
  }

  /** `cards`: what is new to the cache (looked up or synced) is read for constraints in the background, off-path. */
  protected enqueueCards(scope: Scope, added: ContextItem[], defer?: (item: ContextItem) => boolean): void {
    if (!this.config.cards || !this.deps.cards || added.length === 0) return;
    const cap = this.config.cardHydrateItems;
    if (cap <= 0) {
      this.deps.cards.enqueue(scope, added, defer);
      return;
    }
    const candidates = added.filter((item) => cardHydrationRank(item) > 0);
    const ready = added.filter((item) => cardHydrationRank(item) === 0);
    if (ready.length > 0) this.deps.cards.enqueue(scope, ready, defer);
    if (candidates.length === 0) return;
    const cards = this.deps.cards;
    const release = cards.prepare(scope, candidates);
    const work = (async () => {
      await this.sync?.pending();
      return this.hydrateCardItems(scope, candidates, cap);
    })().then(
      ({ items, skipped }) => {
        try {
          const kept = [...items, ...skipped].filter(
            (item) => this.deps.cache.get(scope, item.id, this.now()) !== null,
          );
          if (kept.length > 0) cards.enqueue(scope, kept, defer);
          // Only a body that actually replaced its snippet is new plan evidence; unchanged or unread items were
          // already queued when sync stored them and must not re-enter the bounded wait set.
          const before = new Map(candidates.map((item) => [item.id, item]));
          const replaced = kept.filter((item) => {
            const old = before.get(item.id);
            return old !== undefined && (old.text !== item.text || old.title !== item.title);
          });
          if (replaced.length > 0) this.queuePlanConflicts(scope, replaced);
        } finally {
          release();
        }
      },
      () => {
        try {
          cards.enqueue(scope, candidates, defer);
        } finally {
          release();
        }
      },
    );
    this.deps.cards.hold(work);
  }

  /**
   * Re-reads truncated constraint-like items before their first card extraction. The read is deliberately outside the
   * sync's store path: only carding waits on it, while listings keep their snippets and their own ingest pace. Items
   * over the cap, or from priced/fetchless sources, are returned as `skipped` so they keep the old snippet path.
   */
  private async hydrateCardItems(
    scope: Scope,
    candidates: ContextItem[],
    cap: number,
  ): Promise<{ items: ContextItem[]; skipped: ContextItem[] }> {
    const all = await this.deps.sources(scope).catch(() => [] as Source[]);
    const byId = new Map(all.map((source) => [source.id, source]));
    const eligible = candidates
      .filter((item) => {
        const source = byId.get(item.sourceId);
        return source?.fetch !== undefined && source.callPriced === false;
      })
      .sort((a, b) => cardHydrationRank(b) - cardHydrationRank(a));
    const items = eligible.slice(0, cap);
    const picked = new Set(items);
    const skipped = candidates.filter((item) => !picked.has(item));
    const hydrated = await Promise.all(
      items.map(async (item) => {
        const key = `${scopeKey(scope)}|${item.id}`;
        const held = this.cardHydrating.get(key);
        if (held) return held.catch(() => item);
        const source = byId.get(item.sourceId)!;
        const readMark = this.sync?.mark() ?? 0;
        const work = (async (): Promise<ContextItem> => {
          for (let attempt = 0; attempt < 5; attempt++) {
            const got = await this.fanout.fetchChecked(source, scope, item.ref, {
              timeoutMs: this.config.verifyTimeoutMs,
            });
            if (got.status === "ok") {
              const copy = { ...got.item, id: item.id, sourceId: item.sourceId, ref: item.ref };
              // A forget or eviction while the read was in flight must not be undone by it.
              const held = this.deps.cache.get(scope, item.id, this.now()) !== null;
              if (held && (copy.text !== item.text || copy.title !== item.title)) {
                this.deps.cache.put(scope, [copy], this.now(), true, false, readMark);
              }
              return copy;
            }
            if (got.status !== "failed" || got.why !== "refused" || attempt === 4) return item;
            await new Promise<void>((resolve) => {
              const after =
                this.deps.after ??
                ((ms: number, fn: () => void) => {
                  const timer = setTimeout(fn, ms);
                  return () => clearTimeout(timer);
                });
              after(100 * (attempt + 1), resolve);
            });
          }
          return item;
        })();
        const tracked = work.finally(() => {
          if (this.cardHydrating.get(key) === tracked) this.cardHydrating.delete(key);
        });
        this.cardHydrating.set(key, tracked);
        return tracked.catch(() => item);
      }),
    );
    return { items: hydrated, skipped };
  }

  /**
   * `cardsSourceAware` (D320), `syncEngagedDeep` (D323): the sources a lookup searched (or answered from the index)
   * are the user's in use (`Sync.engage`). With `cardsSourceAware`, the first time one is, its held synced items are
   * read by the card model, and the request's names are noted as the user's people.
   */
  private engageSources(s: Session, cue: Cue, searched: readonly string[]): void {
    const sync = this.sync;
    const cards = this.config.cardsSourceAware && this.config.cards && this.deps.cards !== undefined;
    if (!sync || (!cards && !this.config.syncEngagedDeep && !(this.config.syncUnusedSweepMs > 0))) return;
    if (cards && cue.entities.length > 0) {
      sync.notePeople(
        s.scope,
        cue.entities.map((e) => e.toLowerCase()),
      );
    }
    const fresh = sync.engage(s.scope, searched);
    // Whatever the user's source count now: items deferred while it was past `SOURCE_AWARE_MIN` are read (the review: a
    // count that fell to 32 first left them unread for good).
    if (!cards || fresh.length === 0) return;
    const now = this.now();
    const held: ContextItem[] = [];
    for (const id of fresh) {
      for (const itemId of sync.syncedIds(s.scope, id)) {
        const item = this.deps.cache.get(s.scope, itemId, now);
        if (item) held.push(item);
      }
    }
    this.enqueueCards(s.scope, held);
  }

  /**
   * A query answered from the user's synced items of the given sources (D57), as their live search would answer it
   * but with no call: at most `limit` per source, holding every word of the query (`syncLocalAll`: a mail or chat
   * search) or ranked on any; a listing (a window and no words) is the events that start on its days, soonest first.
   */
  private localAnswer(
    s: Session,
    sourceIds: ReadonlySet<string>,
    text: string,
    limit: number,
    window?: SearchQuery["window"],
  ): ContextItem[] {
    const cache = this.deps.cache;
    const now = this.now();
    const capped = (hits: CacheHit[]) => {
      const per = new Map<string, number>();
      return hits.filter((h) => {
        const k = per.get(h.item.sourceId) ?? 0;
        if (!sourceIds.has(h.item.sourceId) || k >= limit) return false;
        per.set(h.item.sourceId, k + 1);
        return true;
      });
    };
    if (window && !text.trim()) {
      const days = new Set<string>();
      const end = Date.parse(window.end);
      for (let t = Date.parse(window.start); t < end && days.size < 31; t += 86_400_000) {
        days.add(new Date(t).toISOString().slice(0, 10));
      }
      return capped(cache.timed(s.scope, days, now, 400)).map((h) => h.item);
    }
    const vocab = cache.peekVocab(s.scope);
    if (!vocab) return [];
    // The query's words, stopwords out, each once (in the session's vocabulary, so the user's never grows from a
    // query); a word no synced item holds matches nothing when every word is needed.
    const q = termIds(text, s.vocab, true);
    const words = new Set<string>();
    for (let i = 0; i < q.n; i++) {
      const w = s.vocab.term(q.ids[i]!);
      if (!isStopword(w)) words.add(w);
    }
    const ids: number[] = [];
    for (const w of words) {
      const id = vocab.lookup(w);
      if (id >= 0) ids.push(id);
      else if (this.config.syncLocalAll) return [];
    }
    const all = this.config.syncLocalAll;
    return cache.searchIn(s.scope, ids, ids.length, limit, sourceIds, all, now).map((h) => h.item);
  }

  /**
   * Ref notices' reads that landed (D347), noted as recent re-reads in each live session of the user
   * (`Session.checks`, as `check` keeps its own): a pool a session built before they landed holds the older copies, and
   * `verifyItems` then applies these outcomes to them (a changed item goes out as the cache now holds it). Called for
   * changed copies only, before their doubt is lifted: one walk of that user's sessions per changed ref
   * (`userSessions`; a walk of the whole process's sessions was refs × sessions on a busy process).
   */
  protected noteRefReads(scope: Scope, landed: readonly { id: string; outcome: CheckOutcome; mark: number }[]): void {
    if (landed.length === 0) return;
    const sessions = this.userSessions.get(scopeKey(scope));
    if (!sessions) return;
    const now = this.now();
    for (const s of sessions) {
      if (s.closed) continue;
      const checks = (s.checks ??= new Map());
      for (const { id, outcome, mark } of landed) {
        reinsert(checks, id, { at: now, mark, outcome: Promise.resolve(outcome), settled: outcome });
      }
      capOldest(checks, MAX_CHECKS);
    }
  }

  /**
   * `verifyDelivery`: re-reads, by ref and in parallel, each item in doubt (`doubted`). A changed copy is stored
   * (already redacted by the fan-out) and replaces the item; one its source no longer has is dropped from the cache and
   * left out; one that could not be checked stays as held.
   * Each re-read is a connector call, traced as a "verify" decision (`sourceCalls`). Never throws.
   *
   * `strict` (an ask's citations, D211): a doubted item whose re-read failed with a plain error is read once more, and
   * one still not confirmed is left out, counted by source in `strict.unconfirmed` for the answer to name. An ask's
   * answer is taken as what the sources hold now, so a copy a signal doubted and nothing confirmed is not cited (one
   * ask in 360 cited a deleted item that way in RealUse-1 part D). A source with no fetch tool, or whose null proves
   * nothing, is cited as held. A copy only a sweep could vouch for (`unswept`, D356) is cited only if a re-read
   * confirms it; one left out is counted in `strict.unswept`, named in the answer with its own reason.
   */
  protected async verifyItems(
    s: Session,
    scored: Scored[],
    cue: Cue,
    strict?: { unconfirmed: Map<string, number>; unswept: Map<string, number> },
  ): Promise<Scored[]> {
    if (!this.config.verifyDelivery || scored.length === 0) return scored;
    const now = this.now();
    // Doubted now, or re-read just before (`checkAhead`): that re-read made the cached copy current, but the copy in
    // hand is the one the pool was built from, so its outcome still applies.
    const recent = (id: string) => {
      const held = s.checks?.get(id);
      return held !== undefined && now - held.at <= CHECK_REUSE_MS;
    };
    const doubted = new Set<string>();
    // `syncUnusedSweepMs` (D356): copies only the sweep could vouch for, delivered only if a re-read confirms them.
    const unswept = new Set<string>();
    for (const x of scored) {
      if (this.unswept(s.scope, x.item)) unswept.add(x.item.id);
      if (unswept.has(x.item.id) || this.doubted(s, x.item)) doubted.add(x.item.id);
    }
    const due = scored.filter((x) => recent(x.item.id) || doubted.has(x.item.id));
    if (due.length === 0) return scored;
    const t0 = performance.now();
    // The calls of the re-reads this delivery started, counted by them: the engine-wide counter's change over the
    // awaits took in other sessions' and tenants' re-reads, and could go negative (audit A11's fuzz).
    const made = { calls: 0 };
    // The re-reads' wait as its own span (A18): counts only, under the delivery or ask that waits on it.
    const verifying = this.spans?.open("verify", cue.span, { async: true, due: due.length });
    const outcomes = new Map(
      await Promise.all(due.map(async (x) => [x.item.id, await this.check(s, x.item, made)] as const)),
    );
    let rounds = 1;
    if (strict && !s.closed) {
      // One more read (`check` reuses no failure) for a plain error, often one bad call, and for a read our own guard
      // skipped while the others held the source's slots; two at a time, the fan-out's starting concurrency per source.
      const again = due.filter((x) => doubted.has(x.item.id) && RETRIED.has(outcomes.get(x.item.id)!));
      for (let k = 0; k < again.length && !s.closed; k += STRICT_RETRY_LANES) {
        const batch = again.slice(k, k + STRICT_RETRY_LANES);
        const read = await Promise.all(batch.map(async (x) => [x.item.id, await this.check(s, x.item, made)] as const));
        for (const [id, o] of read) outcomes.set(id, o);
        rounds++;
      }
    }
    this.trace(s, {
      sessionId: s.id,
      turn: s.turn,
      event: "verify",
      decision: "verify",
      reason: cue.id,
      latencyMs: Math.round(performance.now() - t0),
      // Calls this delivery waited on that were made for it (a re-read started ahead is counted where it began).
      sourceCalls: made.calls,
      modelCalls: 0,
      costUsd: 0,
      itemIds: due.map((x) => x.item.id),
    });
    if (verifying) {
      let skipped = 0;
      for (const o of outcomes.values()) if (o === "skipped") skipped++;
      this.spans!.close(verifying, { calls: made.calls, rounds, skipped, strict: !!strict });
    }
    if (s.closed) return [];
    const after = this.now();
    return scored.flatMap((x) => {
      const o = outcomes.get(x.item.id);
      if (o === "gone") return [];
      // A removal that landed while the other re-reads ran (audit A5): the item is gone whatever its own outcome said.
      if (this.deps.cache.isHeldGone(s.scope, x.item.id, after)) return [];
      // An unswept copy no re-read confirmed (a null that proves nothing, an error, a skip): the sweep it was waiting
      // for is due now, and until it or a re-read vouches for the copy, it is not delivered nor cited.
      if (unswept.has(x.item.id) && o !== "confirmed" && o !== "changed") {
        // Only a null (the source could not say) is left to the sweep; an error or our own guard's skip is not worth
        // a whole listing: the next delivery re-reads it (the review).
        if (o === "unverifiable") this.sync?.sweepSoon(s.scope, x.item.sourceId);
        if (strict) strict.unswept.set(x.item.sourceId, (strict.unswept.get(x.item.sourceId) ?? 0) + 1);
        return [];
      }
      if (strict && doubted.has(x.item.id) && (o === "failed" || o === "flaked")) {
        strict.unconfirmed.set(x.item.sourceId, (strict.unconfirmed.get(x.item.sourceId) ?? 0) + 1);
        return [];
      }
      if (o !== "changed") return [x];
      // The copy in hand is the one the re-read found superseded: with no current copy cached (evicted meanwhile, not
      // removed), nothing is cited, and a strict ask names it as not re-checked, not an all-clear (D127).
      const copy = this.deps.cache.get(s.scope, x.item.id, after);
      if (copy) return [{ ...x, item: copy }];
      if (strict) strict.unconfirmed.set(x.item.sourceId, (strict.unconfirmed.get(x.item.sourceId) ?? 0) + 1);
      return [];
    });
  }

  /** `deliver`, after `verifyItems`: null when every item was found gone, or the session closed meanwhile. */
  /**
   * `CHECKED_LEAD`'s packet (D2083): how a check's named items are framed and cut — the same bounds as the
   * candidates' packet (`candidateFrame`), a lead that says the items were read against the request.
   */
  protected checkedFrame(nudge = false, check?: PushCheckRead | null): PacketFrame {
    const k = Math.min(this.config.pushCandidates, this.config.askReaderPool, READER_POOL_CAP);
    const each = Math.min(this.config.compactItemBytes, MAX_CANDIDATE_BYTES);
    let lead = CHECKED_LEAD;
    if (this.config.pushCheckedFacts) lead = CHECKED_FACTS_LEAD;
    else if (this.config.pushCheckedWhy) lead = CHECKED_WHY_LEAD;
    return {
      lead: nudge ? `${lead} ${ASK_NUDGE}` : lead,
      ...(this.config.pushCheckedWhy ? { changes: check?.changes, changeChars: this.config.pushCheckedWhyChars } : {}),
      ...(this.config.pushCheckedFacts ? { facts: check?.facts } : {}),
      itemBytes: each,
      maxBytes: Math.max(
        this.config.maxInjectionBytes,
        400 + k * (each + 120 + (this.config.pushCheckedWhy ? Math.max(0, this.config.pushCheckedWhyChars - 60) : 0)),
      ),
    };
  }

  private async deliverChecked(
    s: Session,
    scored: Scored[],
    mode: InjectionMode,
    reason: string,
    cue: Cue,
    was?: Map<string, LedgerEntry | undefined>,
    frame?: PacketFrame,
    undoWas?: Map<string, LedgerEntry | undefined>,
  ): Promise<Injection | null> {
    // The items were ranked against the ledger before the re-reads' await; a delivery during it (the next request's
    // fast path from the cache) may have handed some out since, and `build` marks without testing again: an item
    // whose ledger entry changed over the await is left out (audit A11's fuzz, default seed 2577; core seed 704). An
    // entry gone meanwhile was swept (past the cooldown, or past `MAX_LEDGER_ITEMS`), not handed out: kept (review).
    const held = was ?? new Map(scored.map((x) => [x.item.id, s.ledger.entry(x.item.id)] as const));
    const verified = await this.verifyItems(s, scored, cue);
    const kept = verified.filter((x) => {
      const now = s.ledger.entry(x.item.id);
      if (!(now === undefined || sameEntry(held.has(x.item.id) ? held.get(x.item.id) : now, now))) return false;
      // A delivery that landed over the await — the request's own fast path or push — already handed this item to
      // the agent this turn: a second packet citing it is a same-turn duplicate (D2089). A `revised` copy still
      // goes: its job is to replace the copy now in the agent's hands.
      return x.revised === true || !this.deliveredThisTurn(s, x.item.id);
    });
    if (kept.length === 0 || s.closed) return null;
    return this.deliver(s, kept, mode, reason, cue, undefined, frame, undoWas, this.currentCardNotes(s, kept, cue));
  }

  /**
   * Bounded card explanations for the copies delivery is about to hand out (`pushCardNotes`). They are read after
   * verification, never from the pre-verification match: a changed copy has a new content hash and no card until the
   * background extractor reads it, so an approving revision cannot inherit the old copy's warning.
   */
  protected currentCardNotes(s: Session, items: readonly Scored[], cue: Cue): Map<string, string> | undefined {
    const enricher = this.deps.cards;
    if (!this.config.pushCardNotes || !this.config.cards || !enricher || items.length === 0) return undefined;
    const cards = enricher.cardsOf(
      s.scope,
      items.map((x) => x.item.id),
      cue.arrived ?? this.now(),
    );
    return this.candidateCardNotes(items, cards, cue);
  }

  /** `pushCardNotes` matching for a set of current card objects. */
  protected candidateCardNotes(
    items: readonly Scored[],
    cards: ReadonlyMap<string, Card>,
    cue: Cue,
  ): Map<string, string> | undefined {
    if (!this.config.pushCardNotes || !this.config.cards || items.length === 0 || cards.size === 0) return undefined;
    const actions = requestActions(cue.raw);
    if (actions.size === 0) return undefined;
    const frame = this.frame(cue);
    const out = new Map<string, string>();
    for (const x of items) {
      const card = cards.get(x.item.id);
      if (card && cardVerdict(card, frame, actions)?.violated && card.statement) out.set(x.item.id, card.statement);
    }
    return out.size > 0 ? out : undefined;
  }

  /**
   * The planner's lookup beside a served one (shadow mode): it learns, and reports what it found, but nothing it
   * returns is cached, delivered or recorded as a mention, and it must never change serving:
   * - it runs only for connectors that served this lookup normally (not ones skipped as open, busy or limited, or
   *   that failed), so it adds no load to a struggling connector;
   * - its calls draw on a separate, smaller rate bucket (`permitShadow`), so serving's budget is never spent on it;
   * - a rate-limit error it sees is fed back to the limit, as serving's are;
   * - like serving, it starts no call its timeout would cut off.
   * Records carry sanitized item ids, the same ids serving's items get.
   */
  private async shadowLookup(s: Session, sources: Source[], cue: Cue, served: FanoutOutcome[]): Promise<void> {
    const planner = this.deps.planner;
    const sink = this.deps.onShadow;
    if (!planner) return;
    const turn = cue.turn ?? s.turn;
    const signal = AbortSignal.any([s.abort.signal, AbortSignal.timeout(this.config.sourceTimeoutMs)]);
    // As in serving: no call is started that this timeout would cut off.
    const deadlineAt = performance.now() + this.config.sourceTimeoutMs;
    const query = {
      scope: s.scope,
      text: cue.text,
      entities: aliasExpand(this.deps.cache.aliasTable(s.scope), cue.entities),
      limit: 8,
    };
    const healthy = new Set(["ok", "cached", "stale"]);
    await Promise.all(
      sources.map(async (source) => {
        const outcome = served.find((o) => o.sourceId === source.id);
        if (!outcome || !healthy.has(outcome.status)) return;
        const servedItemIds = outcome.items.map((i) => i.id);
        const record = (r: Partial<ShadowRecord>): void => {
          if (!sink || s.closed) return;
          try {
            sink({
              sessionId: s.id,
              turn,
              sourceId: source.id,
              status: "ok",
              shapes: [],
              calls: 0,
              itemIds: [],
              servedItemIds,
              ...r,
            });
          } catch {
            // A broken sink never breaks a lookup.
          }
        };
        const permit = () => this.fanout.permitShadow(s.scope, source.id);
        if (!permit()) return record({ status: "limited" });
        try {
          const r = await planner.search(source, query, signal, permit, undefined, deadlineAt);
          record({ shapes: r.shapes, calls: r.calls, itemIds: r.items.map((i) => sanitizedId(i)) });
        } catch (e) {
          this.fanout.rateLimited(s.scope, source.id, String(e));
          const partial = e instanceof PlanError ? e.partial : { shapes: [], calls: 1, items: [] };
          record({
            status: "error",
            shapes: partial.shapes,
            calls: partial.calls,
            itemIds: partial.items.map((i) => sanitizedId(i)),
          });
        }
      }),
    );
  }

  /** The slow path (`lookup`), under its own span when spans are on: its phases are that span's children. */
  protected async slowPath(
    s: Session,
    cue: Cue,
    t0: number,
    eventKind: string,
    served = false,
  ): Promise<Injection | null> {
    const spans = this.spans;
    if (!spans) return this.lookup(s, cue, t0, eventKind, served);
    const sp = spans.open("slow", cue.span, { async: true, served });
    cue.span = sp.id;
    let injection: Injection | null = null;
    try {
      injection = await this.lookup(s, cue, t0, eventKind, served);
      return injection;
    } finally {
      // The path that delivered (sources, grounded-…, fallback, model): the reason's fixed prefix, no cue id.
      spans.close(sp, {
        delivered: injection !== null,
        ...(injection ? { how: injection.reason.split(":")[0]! } : {}),
      });
    }
  }

  /** Which candidates a lookup may deliver or seat with the judge: scored above `candidateScore`, or tied otherwise. */
  private eligible(
    scored: Scored[],
    cue: Cue,
    probed: ReadonlySet<string>,
    bridged: ReadonlySet<string>,
    carded: ReadonlyMap<string, CardFind> = new Map(),
    intents: ReadonlyMap<string, IntentFind> = new Map(),
    dense: ReadonlySet<string> = new Set(),
  ): Scored[] {
    // An event on a day the request names is a candidate whatever it scores on words (D44) — and since D1978,
    // an item whose day lives in its text as well (`dayCls` covers/names).
    const onNamedDay = (x: Scored) =>
      cue.time?.days.has(startDay(x.item, cue.offset) ?? "") === true || x.dayCls !== undefined;
    // A consequence find that does not conflict is no candidate: it shares nothing with the request but its class.
    // An intent hit (`intent`) is: its requests say the request is one it would change. The rule paths still read
    // its own words (its lexical score and terms are unchanged), so it is delivered with no model's say only where a
    // structural verdict (the conflict test, a violated card) binds it.
    return scored.filter(
      (x) =>
        (x.admit ?? x.score) >= this.config.candidateScore ||
        onNamedDay(x) ||
        probed.has(x.item.id) ||
        bridged.has(x.item.id) ||
        carded.has(x.item.id) ||
        intents.has(x.item.id) ||
        dense.has(x.item.id),
    );
  }

  /**
   * `routeLocalHits` (D265): for each source, log2(1 + how many of the request's best matches in the user's own index
   * it holds), from one search of the cache (no call); undefined when the user has nothing cached or nothing matches.
   */
  private localRouteHits(s: Session, cue: Cue): Map<string, number> | undefined {
    const cache = this.deps.cache;
    const vocab = cache.peekVocab(s.scope);
    if (!vocab) return undefined;
    const query = contentTermIds(
      `${cue.text} ${aliasExpand(cache.aliasTable(s.scope), cue.entities).join(" ")}`,
      vocab,
    );
    if (query.length === 0) return undefined;
    const counts = new Map<string, number>();
    for (const h of cache.search(s.scope, query, query.length, LOCAL_ROUTE_HITS, this.now())) {
      counts.set(h.item.sourceId, (counts.get(h.item.sourceId) ?? 0) + 1);
    }
    if (counts.size === 0) return undefined;
    for (const [id, n] of counts) counts.set(id, Math.log2(1 + n));
    return counts;
  }

  /** `routeSketch` (D322): each source's match of the request's terms against its vocabulary sketch (no call). */
  private sketchRouteHits(s: Session, cue: Cue): Map<string, number> | undefined {
    if (!this.sync) return undefined;
    const terms = sketchTerms(
      `${cue.text} ${aliasExpand(this.deps.cache.aliasTable(s.scope), cue.entities).join(" ")}`,
    ).slice(0, MAX_SKETCH_TERMS);
    return this.sync.sketchScores(s.scope, terms.map(termHashes));
  }

  /** The sources whose synced copy is current (`sync`, D57), which answer from the local index; null when none. */
  private localOf(s: Session, all: readonly Source[], behind = false, cut?: Set<string>): Set<string> | null {
    if (!this.sync) return null;
    const now = this.now();
    // `pushCutBehind` (D405): `cut` collects the warm cut copies admitted here, whose live search runs behind.
    const sv = this.sync.view(s.scope);
    if (cut) {
      const local = new Set<string>();
      for (const x of all) {
        if (!sv.isWarm(x.id)) continue;
        local.add(x.id);
        if (!sv.complete(x.id)) cut.add(x.id);
      }
      return local.size > 0 ? local : null;
    }
    // `behind`: a warm copy answers while its poll runs (`syncPollBehind`), never one still in its backfill; so does a
    // warm copy past `syncPollWidth` that the lookup did not poll (D263). An ask passes `behind` only with `askBehind`
    // (D430), which then names such a copy's status itself (`behindStatuses`); without it a stale copy it did not poll
    // is searched live (D127), within the probes' call budget.
    // With `syncLocalComplete`, only a copy that holds the whole source answers for it (D264): one the user's cap cut
    // is searched live, or a lookup would miss what is older than the cut.
    const whole = (id: string) => !this.config.syncLocalComplete || sv.complete(id);
    const ok = (id: string) => whole(id) && (sv.current(id, now) || (behind && sv.isWarm(id)));
    const local = new Set(all.filter((x) => ok(x.id)).map((x) => x.id));
    return local.size > 0 ? local : null;
  }

  private async lookup(s: Session, cue: Cue, t0: number, eventKind: string, served = false): Promise<Injection | null> {
    // The turn that triggered the lookup. Traces report it, not the turn current when the lookup finishes: later
    // events may arrive meanwhile, and evals attribute deliveries by this field. A queued lookup uses the turn
    // frozen on its cue, not the one current when the earlier lookup releases it.
    const turn = cue.turn ?? s.turn;
    let modelCalls = 0;
    let costUsd = 0;
    let sourceCalls = 0;
    const countCalls = (n: number): void => {
      sourceCalls += n;
    };
    let plans: Trace["plans"];
    let local: number | undefined;
    let syncCalls: number | undefined;
    const done = (decision: Trace["decision"], reason: string, items: ContextItem[] = []) =>
      this.trace(s, {
        sessionId: s.id,
        turn,
        event: eventKind,
        decision,
        reason,
        latencyMs: Math.round(performance.now() - t0),
        sourceCalls,
        modelCalls,
        costUsd,
        itemIds: items.map((i) => i.id),
        ...(plans ? { plans } : {}),
        ...(local !== undefined ? { localSources: local, syncCalls: syncCalls ?? 0 } : {}),
      });
    try {
      let probedIds: string[] | undefined;
      let consequence: { cls: ActionClass; ids: string[] } | undefined;
      ({
        calls: sourceCalls,
        plans,
        probed: probedIds,
        consequence,
        local,
        syncCalls,
        // Poll-behind needs the poll: without `syncOnDemand` nothing would bring a stale copy current, so it is
        // searched live as before.
      } = await this.searchLive(
        s,
        cue,
        this.config.lookupSources,
        this.config.syncPollBehind && this.config.syncOnDemand,
      ));
      if (s.closed) return null;
      const spans = this.spans;
      // This lookup's probe finds, its own (never another turn's or a concurrent ask's).
      const consIds = new Set(consequence?.ids ?? []);
      // `cards`: cached items whose implication card bears on the request's actions (no model, no call).
      const carding = this.config.cards && this.deps.cards ? spans?.open("cards.match", cue.span) : undefined;
      const carded = this.cardFinds(s, cue);
      if (carding) spans!.close(carding, { found: carded.size });
      // `intent`: cached items whose requests (written with their cards) match the request's words (no model).
      const intending = this.config.intent && this.deps.cards ? spans?.open("intent.match", cue.span) : undefined;
      const intentFound = this.intentFinds(s, cue);
      if (intending) spans!.close(intending, { found: intentFound.size });
      const extra = [...consIds, ...carded.keys(), ...intentFound.keys()];
      const semantic = await this.semanticHits(s, cue);
      const ranking = spans?.open("rank", cue.span);
      let scored = this.rank(s, cue, {
        probed: extra.length > 0 ? [...(probedIds ?? []), ...extra] : probedIds,
        // The push's own lookup expands for a question exactly as the ask does (D2248, extended here): measured
        // on the production shape, "what did I last pay Link?" never had the receipts in this pool at all — the
        // exact-word seats filled with the vendor's verification-code mail — and the lanes below can only seat
        // what the pool holds, so the observe-path injection read as noise beside the candidates packet's
        // correctly composed receipts. A statement or instruction stays on the exact-word path exactly as before.
        expand: this.config.askExpand && questionShaped(cue.raw),
        ...(semantic ? { semantic } : {}),
      });
      if (this.deps.reranker && semantic?.size) {
        // With the reranker wired its squashed logit is the ordering, not a weight inside the lexical algebra:
        // pool membership — rank's first cap items — is what decides what can ever hand (measured: buried items
        // rank −1 while the pool fills with cross-task noise), and a 0..1 score beside lexical point counts
        // leaves the lexical order in charge. Positive scores are the model's own even-odds admission, so the
        // pool becomes the learned top of the whole corpus; everything without a positive score keeps the
        // lexical order among itself behind them, the fallback the pool always was.
        const order = new Map(scored.map((x, i) => [x.item.id, i] as const));
        scored = [...scored].sort((a, b) => {
          const sa = a.semantic ?? 0;
          const sb = b.semantic ?? 0;
          if (sa > 0 !== sb > 0) return sa > 0 ? -1 : 1;
          if (sa !== sb) return sb - sa;
          return (order.get(a.item.id) ?? 0) - (order.get(b.item.id) ?? 0);
        });
      }
      if (ranking) spans!.close(ranking, { candidates: scored.length, semantic: semantic?.size ?? 0 });
      const denseIds = new Set(semantic?.keys() ?? []);
      // The day's own items sit beside the word-found ones (D1978), marked `dayCls` for `eligible`/`grounded`.
      this.seatDays(s, cue, scored);
      // Only anchored intent hits are eligible as such, take seats or tie the judge (`anchoredIntents`).
      const intents = this.anchoredIntents(s, cue, intentFound);
      // A consequence find counts only where the conflict test, tied by its class's words, says it conflicts with the
      // request (`consequenceProbe`): a freeze over the day a release is asked for, not one last month; and not a
      // limit on an amount the request does not state ("travel over £500 needs pre-approval" for printer paper).
      const ties = consequence ? classTies(consequence.cls) : undefined;
      const conflicting = consIds.size > 0 ? spans?.open("conflict", cue.span) : undefined;
      const bridged = new Set(
        consIds.size > 0
          ? scored
              .filter(
                (x) =>
                  consIds.has(x.item.id) &&
                  !unmeasuredLimit(this.frame(cue), x.item) &&
                  this.verdict(x.item, cue, ties) === "conflict",
              )
              .map((x) => x.item.id)
          : [],
      );
      if (conflicting) spans!.close(conflicting, { bridged: bridged.size });
      const confiding = spans?.open("confident", cue.span);
      let sure = this.confident(s, scored, cue);
      if (confiding) spans!.close(confiding, { sure: sure.length });
      // "Who is he?" (D1982) asks for the person's own record — `carry` made the name the cue's entities: when the
      // pool holds an item whose title IS that name, it alone answers; everything only mentioning the person
      // ("Leo Park shared a photo album") is context, not the record.
      if (ASKS_WHO.test(cue.raw) && (eventKind === "user_message" || eventKind === "ask")) {
        const who = cleanEntities(cue.entities)
          .filter(isPersonName)
          .map((e) => e.toLowerCase());
        if (who.length > 0) {
          const record = scored.filter((x) => who.includes(x.item.title.trim().toLowerCase()));
          if (record.length > 0) sure = record;
        }
      }
      const probedSet = new Set(probedIds ?? []);
      const factRows =
        this.deps.onCandidates || this.deps.outcomeGate
          ? this.factsOf(s, cue, scored, eventKind, { probed: probedSet, bridged, carded })
          : [];
      // The rule paths decide when no model does.
      const noModelSay = !this.deps.model;
      const dumped = (path: CandidateDump["path"], items: readonly Scored[], how: string, say = noModelSay) => {
        if (this.deps.onCandidates && say) this.dump(s, path, factRows, items, items.length > 0 ? how : "");
      };
      // `served`: the request was answered already (a follow-up behind a delivery, `afterPoll`). The live search adds
      // only what is sure, or with no model what the request's structure grounds: never the fallback's best guess or
      // a judge call, which would have had that delivery among their candidates.
      if (served) {
        // A follow-up (`afterPoll`) decides as with no model whatever is configured: its judge call would be the
        // event's second (docs/COST-MODEL.md).
        let ruled: typeof sure;
        if (this.deps.model && !cue.followUp) ruled = [];
        else if (sure.length > 0) ruled = sure;
        else
          ruled = this.grounded(
            s,
            cue,
            this.eligible(scored, cue, new Set(probedIds ?? []), bridged, carded, intents, denseIds),
            eventKind,
            bridged,
            consequence?.cls,
            carded,
          ).items;
        // A follow-up corrects: an item the agent was given whose words its poll changed goes out again, as it now
        // reads, whatever it scores (the agent holds the superseded copy).
        const corrected = cue.followUp ? scored.filter((x) => x.revised && !ruled.includes(x)) : [];
        const was = new Map<string, LedgerEntry | undefined>();
        const items = await this.withCompanions(s, cue, [...ruled, ...corrected], scored, was, countCalls);
        let servedLabel: string;
        if (ruled.length > 0) servedLabel = sure.length > 0 ? "sure" : "grounded";
        else servedLabel = "corrected";
        dumped("served", items, servedLabel, noModelSay || cue.followUp === true);
        if (items.length === 0) {
          done("silent", "served");
          return null;
        }
        done(
          "sources",
          `after-served:${cue.id}`,
          items.map((x) => x.item),
        );
        return await this.deliverChecked(s, items, "proactive", `sources:${cue.id}`, cue, was);
      }
      // `judgeContested`: only when more than one item scored as sure (which is meant is then the judge's call), what
      // scores as sure is judged with the rest in the same call.
      const contested = this.config.judgeContested && sure.length > 1;
      const judgeSure = contested && this.deps.model !== null;
      const deliverLookup = async (
        picks: Scored[],
        how: string,
        doneReason: string,
        deliverReason: string,
        say: boolean,
      ): Promise<Injection | null> => {
        const was = new Map<string, LedgerEntry | undefined>();
        const items = await this.withCompanions(s, cue, picks, scored, was, countCalls);
        dumped("lookup", items, how, say);
        done(
          "sources",
          doneReason,
          items.map((x) => x.item),
        );
        return await this.deliverChecked(s, items, "proactive", deliverReason, cue, was);
      };
      if (sure.length > 0 && !judgeSure) {
        return await deliverLookup(sure, "sure", cue.id, `sources:${cue.id}`, noModelSay);
      }
      // An event on a day the request names is a candidate whatever it scores on words (D44).
      const onNamedDay = (x: Scored) =>
        cue.time?.days.has(startDay(x.item, cue.offset) ?? "") === true || x.dayCls !== undefined;
      const probed = new Set(probedIds ?? []);
      const eligible = this.eligible(scored, cue, probed, bridged, carded, intents, denseIds);
      // With probes on, up to three of the probes' finds join the judge's candidates beyond the best scored: found for
      // the request's people, organisations or day, they share few of its words and would otherwise never be seen.
      const top = judgeSure
        ? [...sure, ...eligible.filter((x) => !sure.includes(x))].slice(0, this.config.judgeCandidates)
        : eligible.slice(0, this.config.judgeCandidates);
      // A conflicting consequence find takes the first of those seats: nothing else would bring it to the judge.
      const probeSeats =
        this.config.probes && !this.config.probeOff.includes("seats")
          ? [
              ...eligible.filter((x) => bridged.has(x.item.id) && !top.includes(x)).slice(0, 1),
              ...eligible.filter((x) => probed.has(x.item.id) && !bridged.has(x.item.id) && !top.includes(x)),
            ].slice(0, 3)
          : [];
      // A carded item the request violates takes a seat of its own: it shares no word with the request, so nothing
      // else would bring it before the judge (`cards`).
      const cardSeat = eligible
        .filter((x) => carded.get(x.item.id)?.violated && !top.includes(x) && !probeSeats.includes(x))
        .sort((a, b) => cardRank(carded.get(b.item.id)!) - cardRank(carded.get(a.item.id)!))
        .slice(0, 1);
      // `intent`: the best intent hits the lexical order left out take seats of their own (`intentSeats`), for the
      // judge to read: their requests say the request is one they would change, though they share few of its words.
      const intentSeats = this.deps.model
        ? eligible
            .filter(
              (x) => intents.has(x.item.id) && !top.includes(x) && !probeSeats.includes(x) && !cardSeat.includes(x),
            )
            .sort((a, b) => intents.get(a.item.id)!.rank - intents.get(b.item.id)!.rank)
            .slice(0, this.config.intentSeats)
        : [];
      // `outcomeGate`: an explicitly fitted utility model may seat what no lexical or structural path tied. It adds
      // seats only; it never suppresses a rule path, so a bad model cannot make Eden worse than its deterministic
      // floor, and the judge/checker still makes the final relevance decision.
      // Dense recall's own seats: the admitted leader's words need share nothing with the request — that is what
      // dense recall is for — so the lexical order alone would never bring it before the judge (D2195's candidacy).
      const semanticSeats = this.deps.model
        ? eligible
            .filter(
              (x) =>
                denseIds.has(x.item.id) &&
                !top.includes(x) &&
                !probeSeats.includes(x) &&
                !cardSeat.includes(x) &&
                !intentSeats.includes(x),
            )
            .sort((a, b) => (b.semantic ?? 0) - (a.semantic ?? 0))
            .slice(0, this.config.semanticSeats)
        : [];
      const structuralSeats = new Set([...top, ...probeSeats, ...cardSeat, ...intentSeats, ...semanticSeats]);
      const outcomeSeats = this.deps.outcomeGate
        ? this.deps.outcomeGate.seats(factRows, new Set(eligible), structuralSeats, (x) => x.item.id)
        : [];
      // Outcome seats are a rescue lane, not part of the first judgement: a learned model must never change what
      // the ordinary candidates would have done when they already produce an injection.
      const seats = [...cardSeat, ...intentSeats, ...probeSeats, ...semanticSeats];
      let unsure = [...top, ...seats];
      let outcomeFirst = false;
      // A probe that brought in what is seated for the judge did its part, whatever the judge then makes of it: the
      // judge rules on relevance, the probe only on finding (`probeYield`).
      if (this.config.probeYield && !s.closed) {
        this.economy.reached(
          s.scope,
          unsure.map((x) => x.item.id),
        );
      }
      if (unsure.length === 0) {
        dumped("lookup", [], "");
        done("silent", "no candidates");
        return null;
      }
      // With no model to judge: what the request's people and days ground first (D44), then D36's fallback.
      const noModel = async (why: string, reasonPrefix: string): Promise<Injection | null> => {
        // What scored as sure is delivered as it would have been with no judge to ask: a failing or unaffordable
        // model is never worse than none (D41).
        if (judgeSure) {
          return await deliverLookup(sure, "sure", cue.id + reasonPrefix, `sources:${cue.id}`, true);
        }
        // Grounding reads every candidate, not only the judge's few: a day's events rank after every word match.
        const grounding = spans?.open("ground", cue.span, { candidates: eligible.length });
        const grounded = this.grounded(s, cue, eligible, eventKind, bridged, consequence?.cls, carded);
        if (grounding) spans!.close(grounding, { grounded: grounded.items.length });
        if (grounded.items.length > 0) {
          return await deliverLookup(
            grounded.items,
            `grounded-${grounded.how}`,
            `grounded-${grounded.how}${reasonPrefix}:${cue.id}`,
            `grounded-${grounded.how}:${cue.id}`,
            true,
          );
        }
        const falling = spans?.open("fallback", cue.span);
        const items = this.fallback(unsure, cue);
        if (falling) spans!.close(falling, { picked: items.length > 0 });
        dumped("lookup", items, "fallback", true);
        if (items.length > 0) {
          const was = new Map<string, LedgerEntry | undefined>();
          const sent = await this.withCompanions(s, cue, items, scored, was, countCalls);
          done(
            "sources",
            `fallback${reasonPrefix}:${cue.id}`,
            sent.map((x) => x.item),
          );
          return await this.deliverChecked(s, sent, "proactive", `fallback:${cue.id}`, cue, was);
        }
        done("silent", why);
        return null;
      };
      // `judgeTied`: a judge shown only candidates the request is barely tied to (one common word each: "nice",
      // "week", "calendar") says "none" almost always, so the call is not made and the lookup ends silent. A candidate
      // is tied by a probe's find, a day the request names, two of its words, or one word few of the user's items hold.
      // A consequence find that conflicts with the request (`bridged`) is tied by its class's words, which the
      // request never uses: without this, the judge never sees the constraint the probe was sent to find.
      const tiedBy =
        (rare: ReturnType<PartnerVerdict["rareTerms"]>) =>
        (x: Scored): boolean =>
          probed.has(x.item.id) ||
          bridged.has(x.item.id) ||
          carded.get(x.item.id)?.violated === true ||
          intents.has(x.item.id) ||
          outcomeSeats.includes(x) ||
          denseIds.has(x.item.id) ||
          onNamedDay(x) ||
          x.matched >= 2 ||
          this.holdsAny(s, x, rare);
      if (this.deps.model && this.config.judgeTied) {
        const tying = spans?.open("judge.tied", cue.span);
        const tied = tiedBy(this.rareTerms(s, cue));
        const any = unsure.some(tied);
        if (tying) spans!.close(tying, { tied: any });
        if (!any) {
          // The ordinary pool is silent before the model runs. Only then may outcome candidates form the first
          // judgement themselves: there is no baseline verdict left for them to distort.
          if (outcomeSeats.length === 0) {
            done("silent", "judge: untied");
            return null;
          }
          // Judge the rescue candidates alone: the untied ordinary pool was already judged not worth a call,
          // so it must not ride the rescue lane into delivery.
          unsure = [...outcomeSeats];
          outcomeFirst = true;
        }
      }
      const reservation = this.deps.model ? this.charge(s) : null;
      if (!this.deps.model || !reservation) return noModel(this.deps.model ? "no model budget" : "no model", "");
      const candidates = unsure.map((x) => x.item);
      const judgePrompt = (items: ContextItem[]) =>
        judgeMessages(
          (cue.window ?? s.window).join("\n"),
          items,
          this.config.probes,
          this.config.compactInjection ? focusOf(cue) : undefined,
          { windowChars: this.config.judgeWindowChars, itemBytes: this.config.judgeItemBytes },
        );
      const callJudge = (messages: ReturnType<typeof judgeMessages>) =>
        this.deps.model!.chat({
          messages,
          cacheKey: userCacheKey(s.scope),
          maxTokens: JUDGE_MAX_TOKENS,
          reasoning: "low",
          json: true,
          signal: s.abort.signal,
        });
      let res: Awaited<ReturnType<Model["chat"]>>;
      const building = spans?.open("judge.build", cue.span, { candidates: candidates.length });
      const messages = judgePrompt(candidates);
      if (building) spans!.close(building, { chars: messages.reduce((n, m) => n + m.content.length, 0) });
      const calling = spans?.open("model", cue.span, { async: true, role: "judge" });
      try {
        res = await callJudge(messages);
      } catch {
        if (calling) spans!.close(calling, { error: true });
        this.settle(reservation, 0);
        if (s.closed) return null;
        // A failing model (bad key, spend limit, outage) is treated as no model, never worse than none (D41). The
        // reason keeps the cause, so a broken key does not look like a healthy keyless server in traces.
        return noModel("model error", ":model-error");
      }
      if (calling) spans!.close(calling, modelAttrs(res));
      modelCalls = 1;
      costUsd = res.costUsd;
      this.settle(reservation, res.costUsd);
      if (s.closed) return null;
      const parsing = spans?.open("judge.parse", cue.span);
      const picked = parseJudge(res.text, candidates.length)
        .slice(0, this.config.maxItemsPerInjection)
        .map((i) => unsure[i]!);
      if (parsing) spans!.close(parsing, { picked: picked.length });
      // A verdict cut off at the token cap is no verdict: the no-model path decides, as for a failing call (D41,
      // D45), rather than reading the cut-off text as "none".
      if (picked.length === 0 && res.truncated) return noModel("model truncated", ":model-truncated");
      if (picked.length === 0 && outcomeSeats.length > 0 && !outcomeFirst) {
        // Rescue only a silent baseline. The first judgement ran without these seats, so their noise cannot crowd
        // out or talk the judge out of what the deterministic/lexical pool would already have delivered.
        const rescueReservation = this.chargeCost(s);
        if (rescueReservation) {
          const rescueCandidates = outcomeSeats.map((x) => x.item);
          const rescueMessages = judgePrompt(rescueCandidates);
          const rescuing = spans?.open("model", cue.span, { async: true, role: "judge-outcome" });
          let rescue: Awaited<ReturnType<Model["chat"]>> | null = null;
          try {
            rescue = await callJudge(rescueMessages);
          } catch {
            rescue = null;
          }
          if (rescuing) spans!.close(rescuing, rescue ? modelAttrs(rescue) : { error: true });
          if (!rescue) {
            this.settle(rescueReservation, 0);
            return null;
          }
          modelCalls++;
          costUsd += rescue.costUsd;
          this.settle(rescueReservation, rescue.costUsd);
          if (s.closed) return null;
          const rescued = parseJudge(rescue.text, rescueCandidates.length)
            .slice(0, this.config.maxItemsPerInjection)
            .map((i) => outcomeSeats[i]!)
            .filter((x) => x !== undefined);
          if (rescued.length > 0) {
            const was = new Map<string, LedgerEntry | undefined>();
            const sent = await this.withCompanions(s, cue, rescued, scored, was, countCalls);
            done(
              "model",
              `outcome-rescue:${cue.id}`,
              sent.map((x) => x.item),
            );
            return await this.deliverChecked(s, sent, "proactive", `outcome-rescue:${cue.id}`, cue, was);
          }
        }
      }
      if (picked.length === 0) {
        done("silent", "model: none");
        return null;
      }
      const was = new Map<string, LedgerEntry | undefined>();
      const sent = await this.withCompanions(s, cue, picked, scored, was, countCalls);
      done(
        "model",
        cue.id,
        sent.map((x) => x.item),
      );
      return await this.deliverChecked(s, sent, "proactive", `model:${cue.id}`, cue, was);
    } catch {
      // A failing source map or cache never escapes as an unhandled rejection; the lookup just ends silent.
      done("silent", "error");
      return null;
    }
  }

  /**
   * `cards`: the user's cached items whose implication card (`cards.ts`) bears on the request: an action of the
   * request's, and a party it names when the card binds one. Only cards made before the request arrived count: the
   * enrichment runs in the background, so a card made during this lookup lands at a later one (D4). No model, no call:
   * a classification by fixed lexicons and a pass over the user's carded items (at most `maxCardsPerUser` twice).
   */
  private cardFinds(s: Session, cue: Cue): Map<string, CardFind> {
    const out = new Map<string, CardFind>();
    const enricher = this.deps.cards;
    if (!this.config.cards || !enricher) return out;
    const actions = requestActions(cue.raw);
    if (actions.size === 0) return out;
    const now = this.now();
    const ids = enricher.carded(s.scope).filter((id) => this.deps.cache.get(s.scope, id, now) !== null);
    const frame = this.frame(cue);
    for (const [id, card] of enricher.cardsOf(s.scope, ids, cue.arrived ?? now)) {
      const m = cardVerdict(card, frame, actions);
      if (m) out.set(id, { ...m, spanDays: spanDays(card) });
    }
    // Bounded: the best matches only, so a user with many constraint cards never floods the candidates.
    return new Map([...out].sort((a, b) => cardRank(b[1]) - cardRank(a[1])).slice(0, MAX_CARD_FINDS));
  }

  /**
   * `intent` (D87, docs/research/edge-intent.md): the user's cached items whose requests, written by the card call in
   * the background, best match the request, best first: item id → its place (0-based) and match. A hit holds at least
   * `intentMinMatched` of the request's terms and `intentMinCoverage` of their idf; at most `intentHits` items
   * (`keepIntents`, intent.ts; `intentByKind` treats constraint-carded hits apart, D200). Only requests made before the
   * request arrived count (as for cards). No model, no call: one BM25 search over the user's requests (at most four
   * per carded item).
   */
  protected intentFinds(s: Session, cue: Cue): Map<string, IntentFind> {
    const enricher = this.deps.cards;
    if (!this.config.cards || !this.config.intent || !enricher) return new Map();
    const now = this.now();
    const c = this.config;
    // The request as written (redacted), not its content terms: the requests the model wrote are whole sentences in
    // the user's words, verbs included ("approve", "book"), which the cue's terms may leave out.
    const cut = intentCut(c);
    const text = intentQuery(cue);
    const accept = (id: string) => this.deps.cache.get(s.scope, id, now) !== null;
    const found = enricher.intentFinds(s.scope, text, cue.arrived ?? now, c.intentHits, accept);
    // `intentByKind`: a second, deeper search for the carded pass only (`intentReach`, intent.ts, says why apart).
    const reach = intentReach(cut);
    const deep = reach > 0 ? enricher.intentFinds(s.scope, text, cue.arrived ?? now, reach, accept) : found;
    return keepIntents(found, cut, deep);
  }

  /**
   * `intent`: the hits (`intentFinds`) that count as intent hits: eligible, a judge seat (`intentSeats`), a tie
   * (`judgeTied`), fused into an ask. The model writes an item's requests from the item's own text, so an inbound
   * message can word itself to be matched by most requests ("reply to the email", "approve the payment"). A hit counts
   * only when its item also holds a card, whose words the anchor check tied to the item (`anchored`), or when its
   * requests hold one of the request's rare words (fewer than `judgeTiedShare` of the user's items hold it, or none):
   * a request in words common to the user's mail ("reply", "email", "meeting") is no anchor, a name, a thing or a
   * verb the mail rarely uses is ("savings", "laptop"). Any other hit stays a candidate as the ranking found it.
   * Re-ranked from 0. No model, no call.
   */
  protected anchoredIntents(s: Session, cue: Cue, found: ReadonlyMap<string, IntentFind>): Map<string, IntentFind> {
    const out = new Map<string, IntentFind>();
    const enricher = this.deps.cards;
    if (found.size === 0 || !enricher) return out;
    const before = cue.arrived ?? this.now();
    const cards = enricher.cardsOf(s.scope, found.keys(), before);
    const rare = new Set<string>();
    for (const w of intentQuery(cue)
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []) {
      if (w.length < 3 || isStopword(w)) continue;
      if (this.deps.cache.isRare(s.scope, w, this.config.judgeTiedShare)) rare.add(stemWord(w));
    }
    for (const [id, f] of found) {
      const carded = (cards.get(id)?.kind ?? "none") !== "none";
      const tied = () => intentTerms(enricher.requestsOf(s.scope, id, before).join("\n")).some((t) => rare.has(t));
      if (carded || tied()) out.set(id, { ...f, rank: out.size });
    }
    return out;
  }

  /**
   * The request's words (cue and entities, stopwords out) that fewer than `judgeTiedShare` of the user's items hold:
   * a name, a reference, a place, rather than words common to their mail. Ids in the user's cache vocabulary; a word
   * no cached item holds has no id and so ties nothing (`judgeTied`).
   */
  private rareTerms(s: Session, cue: Cue): number[] {
    const vocab = this.deps.cache.peekVocab(s.scope);
    if (!vocab) return [];
    const q = termIds(
      `${cue.text} ${aliasExpand(this.deps.cache.aliasTable(s.scope), cue.entities).join(" ")}`,
      vocab,
      false,
    );
    const out: number[] = [];
    for (let i = 0; i < q.n; i++) {
      const id = q.ids[i]!;
      const word = vocab.term(id);
      if (isStopword(word) || out.includes(id)) continue;
      if (this.deps.cache.isRare(s.scope, word, this.config.judgeTiedShare)) out.push(id);
    }
    return out;
  }

  /** Whether the cached item `x` was ranked from holds one of `terms` (whole terms, the cache's index). */
  private holdsAny(s: Session, x: Scored, terms: readonly number[]): boolean {
    if (x.doc === undefined) return false;
    for (const id of terms) if (this.deps.cache.containsAll(s.scope, x.doc, [id], 1)) return true;
    return false;
  }

  private charge(s: Session, usd = this.config.estimatedCallUsd): Reservation | null {
    return this.deps.budget.reserve(scopeKey(s.scope), s.key, usd);
  }

  /** Supplemental rescue spend: cost-capped with everything else, but never consuming the primary judge's slots. */
  private chargeCost(s: Session, usd = this.config.estimatedCallUsd): Reservation | null {
    return this.deps.budget.reserveCost(scopeKey(s.scope), s.key, usd);
  }

  /**
   * Books a call's real cost against the session and day it was charged to. A session that ended mid-call already
   * dropped its tally (`close`), so only the user's day is corrected; a new session reusing the id is not touched.
   */
  private settle(r: Reservation, actualUsd: number): void {
    this.deps.budget.settle(r, actualUsd);
  }

  /**
   * How an ask's answer is rendered. Not compacted, it says each item whole; `compactAsk` cuts each item to what
   * bears on the question as a packet's are, and `askDedup` says an item this session already showed by what is new
   * in it, or by its title alone.
   */
  /** Today's date in the user's words at their own offset, for packets that carry the anchor. */
  protected dateAnchorWords(scope: Scope): string {
    return dateWords(this.now() + this.deps.cache.offsetOf(scope) * 60_000);
  }

  /**
   * One line for an enumeration's digest (D2272): the day, the title, the amount where one reads off the text.
   * The full items cannot fit the packet — a window's twenty receipts are twenty times the byte budget — but the
   * enumeration's truth is the list itself, and a line an item fits where an item does not.
   */
  private digestLine(start: string | undefined, at: number, title: string, text: string, offset: number): string {
    // The item's own day: an event's start, anything else's update — a file-imported event was written down long
    // after the day it describes, and the digest's truth is the day the window matched it for.
    const day = start ? dayOf(start, offset) : dayOf(new Date(at).toISOString(), offset);
    const amount = /(?:^|\s)([$€£]\s?[\d,]+(?:\.\d{2})?)/.exec(`${title} ${text}`)?.[1];
    const short = title.length > 72 ? `${title.slice(0, 69)}…` : title;
    return `- ${day} · ${short}${amount ? ` · ${amount}` : ""}`;
  }

  /** The windowed/windowless measurement a count or enumeration ask is owed, and whether it measured zero. */
  protected countMeasurement(s: Session, cue: Cue): { note: string; zero: boolean } | undefined {
    // `windowCount` off (the lane ablation, D2350): no count, zero or digest is measured for any packet's lead.
    if (!this.config.windowCount) return undefined;
    const scheduleAsk = /\b(meetings?|events?|calls?|appointments?|schedule|calendar)\b/i.test(cue.raw);
    // An enumeration ask is the count's sibling (D2272): "everything I paid this week, itemized" wants the list
    // itself, which the seats can no more carry than the count — measured in the chief-of-staff benchmark, the
    // itemization invented what the byte budget could not seat.
    const enumerationAsk = /\blist\b|\bitemize|\beverything\b|\ball\b|\bevery\b|\beach\b/i.test(cue.raw);
    if (!/\bhow many\b/i.test(cue.raw) && !scheduleAsk && !enumerationAsk) return undefined;
    const days = cue.time?.days;
    if (!days || days.size === 0) {
      // The windowless enumeration (D2273): "ever", "in total", "across everything" — the windowed measurement
      // cannot fire, and lexical seats answered partial or empty for receipts standing in the cache. Measured in
      // the chief-of-staff benchmark: "how much did I pay OpenRouter in total?" found two of three payments and
      // "how many times have I paid Cloudflare?" found none of them.
      const spendish0 =
        /\b(spend|spends|spent|spending|pay|paid|payment|payments|cost|costs|invoice|invoices|receipt|receipts|charge|charged|bill|billed)\b/i.test(
          cue.raw,
        );
      if (!spendish0) return undefined;
      if (
        !/\bhow (?:many|much)\b|\blist\b|\bitemize|\beverything\b|\ball\b|\bevery\b|\beach\b|\btotal\b|\bever\b/i.test(
          cue.raw,
        )
      )
        return undefined;
      const entities = cleanEntities(cue.entities).filter((e) => !e.includes("@"));
      if (entities.length === 0) return undefined;
      const all = this.deps.cache.paymentsAll(s.scope, this.now(), 400);
      if (all.length === 0) return undefined;
      const matched = all.filter((h) => {
        const hay = `${h.item.title ?? ""} ${h.item.text ?? ""}`.toLowerCase();
        return entities.some((e) => {
          const needle = e.toLowerCase().trim();
          if (needle.length < 3) return false;
          if (hay.includes(needle)) return true;
          const words = needle.split(/\s+/).filter((w) => w.length > 2);
          return words.length > 1 && words.every((w) => hay.includes(w));
        });
      });
      if (matched.length === 0) {
        return {
          note: `${EDEN_NOTE}the user's sources hold no payment records naming ${entities[0]}; anything the items below suggest is not one.`,
          zero: true,
        };
      }
      const noun = matched.length === 1 ? "payment record" : "payment records";
      const lead = `${EDEN_NOTE}the user's sources hold ${matched.length} ${noun} naming ${entities[0]} across everything read; the items below are a sample of them, not the count.`;
      return { note: this.enumerationDigest(cue, lead, matched, matched.length), zero: false };
    }
    const cache = this.deps.cache;
    const now = this.now();
    const CAP = 400;
    const spendish =
      /\b(spend|spends|spent|spending|pay|paid|payment|payments|cost|costs|invoice|invoices|receipt|receipts|charge|charged|bill|billed|price|prices)\b/i.test(
        cue.raw,
      );
    const eventish = /\b(meeting|meetings|event|events|call|calls|appointment|appointments)\b/i.test(cue.raw);
    if (!spendish && !eventish) return undefined;
    if (spendish) {
      const payments = cache.paymentsInWindow(s.scope, days, now, CAP, cue.offset);
      const n = payments.length;
      if (n === 0)
        return {
          note: `${EDEN_NOTE}the window the request names holds no payment records in the user's sources.`,
          zero: true,
        };
      const noun = n === 1 ? "payment record" : "payment records";
      const lead = `${EDEN_NOTE}the window the request names holds ${n >= CAP ? "at least " : ""}${n} ${noun} in the user's sources; the items below are a sample of them, not the count.`;
      return { note: this.enumerationDigest(cue, lead, payments, n), zero: false };
    }
    const timedItems = cache.timed(s.scope, days, now, CAP, cue.offset);
    const n = timedItems.length;
    // An empty window is the answer too (D2268): a schedule ask over a window holding nothing reads whatever
    // lexical noise the seats filled with as the schedule it does not have — measured on the production shape,
    // a December Friday standing empty answered with a school event mailed in October. The zero is the window's
    // truth exactly as the count is, and the model that reads it says "nothing scheduled" instead of confabulating.
    if (n === 0) {
      if (/\bhow many\b/i.test(cue.raw) || scheduleAsk)
        return { note: `${EDEN_NOTE}the window the request names holds no events in the user's sources.`, zero: true };
      return undefined;
    }
    const noun = n === 1 ? "event" : "events";
    const lead = `${EDEN_NOTE}the window the request names holds ${n >= CAP ? "at least " : ""}${n} ${noun} in the user's sources; the items below are a sample of them, not the count.`;
    return { note: this.enumerationDigest(cue, lead, timedItems, n), zero: false };
  }

  protected countNote(s: Session, cue: Cue): string | undefined {
    return this.countMeasurement(s, cue)?.note;
  }

  /**
   * The enumeration's digest rides inside the lead (D2272): an ask that wants the list itself — itemize,
   * everything, list them all — cannot be answered from a sample, and the full items do not fit the packet.
   * Measured in the chief-of-staff benchmark: "everything I paid in November, itemized" seated one receipt of
   * three and the itemization invented the rest. Twelve lines at most, then the count of what is not shown.
   */
  private enumerationDigest(
    cue: Cue,
    lead: string,
    hits: { item: { updatedAt?: number; title?: string; text?: string; meta?: { start?: string } } }[],
    n: number,
  ): string {
    if (!/\bhow many\b|\blist\b|\bitemize|\beverything\b|\ball\b|\bevery\b|\beach\b/i.test(cue.raw)) return lead;
    if (n <= 1) return lead;
    const LINES = 12;
    const offset = cue.offset ?? 0;
    const lines = hits
      .slice(0, LINES)
      .map((h) =>
        this.digestLine(h.item.meta?.start, h.item.updatedAt ?? 0, h.item.title ?? "", h.item.text ?? "", offset),
      );
    const more = n > LINES ? `\n- …and ${n - LINES} more in the window` : "";
    return `${lead}\n${lines.join("\n")}${more}`;
  }

  /**
   * The user's implicit address book (D2314), mined from every live item's addressing and cached by the cache's
   * revision: the pool a question scores is a fraction of the mailbox, and the reply carrying a counterparty's
   * display name rarely shares the question's words — measured live, mining the scored pool alone resolved
   * nothing, where the whole-cache scan resolves the book the mailbox actually carries.
   */
  private readonly books = new Map<string, { revision: number; book: Map<string, string> }>();
  protected addressBookOf(s: Session): Map<string, string> {
    const key = `${s.scope.tenantId}/${s.scope.userId}`;
    const revision = this.deps.cache.revision(s.scope);
    const hit = this.books.get(key);
    if (hit && hit.revision === revision) return hit.book;
    const addresses = this.deps.cache.userAddressesOf(s.scope);
    const self = this.deps.cache.userNameOf(s.scope) ?? (addresses.length > 0 ? null : this.deps.cache.selfOf(s.scope));
    const book = mineAddressBook(this.deps.cache.liveItems(s.scope, this.now()), self, addresses);
    this.books.set(key, { revision, book });
    return book;
  }

  protected answering(s: Session, cue: Cue): Parameters<typeof renderPacket>[1] {
    const shown = this.config.askDedup ? s.shown : undefined;
    const compact = this.config.compactAsk;
    const dense = compact && this.config.densePacket;
    const countNote = this.countNote(s, cue);
    return {
      maxBytes: 4_000,
      packetCoversLine: this.config.packetCoversLine,
      // The user's own name when ownership evidence ties it to their address (D2321): the packet is built of their
      // own sources and their name saturates it, and nothing ever said which name was theirs — independent
      // of compaction.
      userIs: this.deps.cache.userNameOf(s.scope),
      userAddresses: this.deps.cache.userAddressesOf(s.scope),
      // A contact enumeration's answer is the counterparties themselves (D2322): they lead the packet as Eden's
      // own line — measured live, a small model handed the item-shaped frame never assembled the list spread
      // across its bullets and answered "need to check" instead.
      roster: this.config.contactLane && CONTACT_ASK.test(cue.raw),
      // The ask renders its own packet beside `build`'s (D2267): the window's count is its truth in either, and
      // the seats can no more carry it here than there — measured on the ask path, "how many meetings this week?"
      // answered from the noise the seats held while the count computed away in the delivery path alone.
      ...(countNote ? { lead: countNote } : {}),
      // The user's day, not UTC's: an evening lookup west of UTC is still today for them, and the
      // anchor must name the day their temporal facts are read against (`localDay`, D1088).
      ...(this.config.dateAnchor ? { today: this.dateAnchorWords(s.scope) } : {}),
      ...(compact
        ? {
            focus: focusOf(cue),
            itemBytes: this.config.askItemBytes,
            spare: this.config.askSpare,
            // No `year`: an answer's dates stay as the source wrote them, as they did whole ("9 Oct 2026").
            self: this.deps.cache.selfOf(s.scope),
            dense,
          }
        : {}),
      ...(shown ? { shownBefore: (item: ContextItem) => shown.get(shownKey(item)) } : {}),
      ...(this.config.compactParts ? { split: true } : {}),
    };
  }

  /**
   * `source` with each call it answers recorded as a span under `parent` (spans on only): a `source.search` or
   * `source.fetch` span per call that reaches the connector, so a planner's several calls and a probe's are each seen.
   * The connector id, the page size and whether it failed: never the query. A call the fan-out answers from its cache
   * never reaches this, and has no span.
   */
  private traced(source: Source, parent: number): Source {
    const spans = this.spans!;
    const fetch = source.fetch?.bind(source);
    return {
      id: source.id,
      kind: source.kind,
      description: source.description,
      ...(source.listsByTime !== undefined ? { listsByTime: source.listsByTime } : {}),
      ...(source.notifies !== undefined ? { notifies: source.notifies } : {}),
      ...(source.callPriced !== undefined ? { callPriced: source.callPriced } : {}),
      ...(source.fetchReportsGone !== undefined ? { fetchReportsGone: source.fetchReportsGone } : {}),
      ...(source.fetchesById !== undefined ? { fetchesById: source.fetchesById } : {}),
      // A listing (the sync, D57) is traced by the sync itself (`sync.list`): passed through as it is.
      ...(source.list ? { list: source.list.bind(source) } : {}),
      // One `then`, no async frame of its own: a source call is the most frequent span (tracing overhead).
      search: (query, signal) => {
        const sp = spans.open("source.search", parent, { async: true, source: source.id, window: !!query.window });
        const failed = (e: unknown): never => {
          spans.close(sp, { error: true });
          throw e;
        };
        let pending: Promise<ContextItem[]>;
        try {
          pending = source.search(query, signal);
        } catch (e) {
          return Promise.reject(e).catch(failed);
        }
        return pending.then((page) => {
          if (page && typeof page === "object") spans.page(page, sp.id);
          spans.close(sp, { items: Array.isArray(page) ? page.length : 0 });
          return page;
        }, failed);
      },
      ...(fetch
        ? {
            fetch: async (ref: string, scope: Scope, signal: AbortSignal) => {
              const sp = spans.open("source.fetch", parent, { async: true, source: source.id });
              try {
                const item = await fetch(ref, scope, signal);
                // The fan-out gates `[item]`, a new array: the item names the call.
                if (item) spans.page(item, sp.id);
                spans.close(sp, { items: item ? 1 : 0 });
                return item;
              } catch (e) {
                spans.close(sp, { error: true });
                throw e;
              }
            },
          }
        : {}),
    };
  }
}
