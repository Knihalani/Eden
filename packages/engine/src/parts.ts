/**
 * The default's parts (D112). `DEFAULT_CONFIG` is one configuration, the best measured; each part names the settings
 * that take one piece of it out, so "default minus <part>" is the only ablation there is: the lab's presets are made
 * from these (packages/sim/src/lab/presets.ts), and `CORE_CONFIG`, the default with every part taken out, is the
 * no-feature core the parts build on. Unit tests that check one mechanism in isolation start from the core and turn
 * on what they test; the default as a whole is checked by `bun run eval`, the funnel and `default.test.ts`.
 *
 * A part whose settings are model roles (cards, intent, the reader) needs its partner dependency as well: without it
 * the part is inert and the no-model path answers, so the same default runs with or without a model (D112).
 */
import { DEFAULT_CONFIG, type EngineConfig } from "./config";

export const PARTS = {
  /** Probes: the people and topics a request names, searched beside it (D46–D48, D50, D54). */
  probes: {
    probes: false,
    probeTopicAlone: false,
    probeFresh: false,
    probeYield: false,
    probeRoles: false,
    probeShare: false,
    consequenceProbe: false,
  },
  /** The no-model grounds and quiet rules (D44, D48, D49, D52, D54, D75). */
  grounds: {
    groundAway: false,
    groundConflict: false,
    groundOccasion: false,
    groundSubject: false,
    quietSettled: false,
    quietClear: false,
    quietNameOnly: false,
    conflictVocab: false,
  },
  /** The no-model fallback for a request that asks or acts (D48). */
  fallback: { fallbackAsks: false },
  /** Compact packets and answers (D47, D52, D76–D78). */
  compaction: {
    compactInjection: false,
    densePacket: false,
    compactAsk: false,
    askDedup: false,
    compactParts: false,
  },
  /** Background sync (D57) and its request-path switches (D65, D101). */
  sync: {
    sync: false,
    syncPollBehind: false,
    syncPollPageSize: 0,
    readerPushBehind: false,
    syncPush: false,
    verifyDelivery: false,
    readerVerifyAfter: false,
    syncPollWidth: 0,
    syncBackfillLanes: 1,
    syncIngestTurns: false,
    syncKick: false,
    syncLocalComplete: false,
    pushCutBehind: false,
    askBehind: false,
    syncKeepCut: false,
    syncEngagedDeep: false,
    syncKeepRules: false,
    syncUnusedSweepMs: 0,
    syncActivePollMs: 0,
    syncActivePollBackoff: false,
    syncActivePollCap: 0,
    sourceYield: false,
    sourceYieldEarn: false,
    sourceYieldNames: 0,
    sourceYieldEngage: false,
    sourceKindPrior: 0,
  },
  /**
   * Routing by the user's own index: sources holding the request's best local matches first (D265), and by each
   * source's vocabulary sketch (D322).
   */
  routing: { routeLocalHits: false, routeSketch: false },
  /** Dense embedding recall beside lexical retrieval; needs the optional `semantic` dependency to act. */
  semantic: { semanticRecall: false },
  /**
   * A delivered item its source signalled a change to since it was read is read again first (D126); a handed item
   * changed at its source is sent again as an "updated:" packet (D205), naming the times it no longer has (D342).
   */
  freshness: { verifyDelivery: false, readerVerifyAfter: false, revisionNotice: false, revisionDiff: false },
  /** Implication cards (D59, D66), and with them the intent index, which their calls write. */
  cards: {
    cards: false,
    cardsEconomy: false,
    intent: false,
    cardsLean: false,
    intentByKind: false,
    cardsSourceAware: false,
    cardsOrder: false,
    cardsLanes: 1,
    cardsRequestsFix: false,
    cardsState: false,
    pushStateFilter: false,
    pushCardNotes: false,
  },
  /** The intent index (D87, D109), what it reads (`cardsLean`, D125) and its carded cut (`intentByKind`, D200). */
  intent: { intent: false, cardsLean: false, intentByKind: false, cardsRequestsFix: false },
  /** The ask-time reader and its push (D95, D96, D99). */
  reader: {
    askReader: false,
    askReaderDrop: false,
    readerPush: false,
    readerGate: false,
    readerGateVisits: false,
    readerPushBehind: false,
    readerVerifyAfter: false,
    readerReuse: false,
    readerStopEarly: false,
    askReaderPool: 30,
    askReaderItemChars: 400,
    pushCandidates: 0,
    askNudge: false,
    askNudgeDeep: false,
    pushCandidatesSettled: 0,
    pushCheck: false,
    packetHeedsCheck: false,
    pushIndirect: false,
    pushGate: false,
  },
  /**
   * The push's candidates for the agent to judge, in place of the reader's push and ask readings (D236, D237): out,
   * the reader reads both again.
   */
  candidates: {
    pushCandidates: 0,
    askNudge: false,
    askNudgeDeep: false,
    pushCandidatesSettled: 0,
    pushOpen: false,
    pushCheck: false,
    packetHeedsCheck: false,
    // The reader's own push then starts only where the old default's did: no paid read of indirect starts (D828), nor
    // of the turn gate's (D1014).
    pushIndirect: false,
    pushGate: false,
  },
  /**
   * An item stored after a request the push acted on, that would have been among its candidates, is sent at the next
   * take whatever the agent asks then (D301).
   */
  plans: { planConflict: false },
  /**
   * The candidates' nudge to ask when they do not settle the request's people, things and day, and the ask's look past
   * the handed items (D316, D317), narrowed to when the pool past them holds an anchored item (D460, D461).
   */
  nudge: { askNudge: false, askNudgeDeep: false },
  /**
   * A request the candidates settle (its people, things and day, `settle.ts`) gets the first two of them, through the
   * first that settles it, not five (D400, promoted by D404).
   */
  fewer: { pushCandidatesSettled: 0 },
  /**
   * The candidates' push also starts for a request whose verb is on no list but which opens like an instruction
   * (`isOpenRequest`; D702, promoted by D710).
   */
  open: { pushOpen: false },
  /**
   * One budgeted model call a push names the pool's items that change the action, compare-first, and a check that
   * names none sends no packet: silence on most requests with nothing to add (D500, D527, D823, promoted by D828).
   * Inert with no model key (no checker wired).
   */
  check: {
    pushCheck: false,
    pushCheckProviderSort: null,
    packetHeedsCheck: false,
    pushConstraintStemSeats: false,
    pushPartyOrgLink: false,
  },
  /**
   * A request phrased as a need, a plan, a wish or a question about acting starts the push as its imperative, and the
   * open shape refuses log lines and chatter (D820, promoted by D828).
   */
  indirect: { pushIndirect: false },
  /**
   * The turn gate (M13, D1010, D1014): a local model over hashed character n-grams decides whether a turn starts the
   * push, beside `pushStart` (a rule start stands unless the gate vetoes it), in any language. Out, `pushStart` alone.
   */
  gate: { pushGate: false },
  /**
   * `checkAction` holds a call adding a recipient, guest or payee account only Eden's packets showed, not the user's
   * request or correspondence (D375, D376).
   */
  parties: { partyCheck: false },
  /**
   * A request in another language also searches with the English its words mean (`glossOf`, a glossary read with no
   * model; F1, D1153). Out, a request is searched only as written.
   */
  gloss: { requestGloss: false },
  /**
   * The push check also reads the user's rule sheet, their active constraint cards as a cached block, and a pool item
   * on the sheet is sent as a pointer to its rule (F5, D1180). Out, the check reads the pool alone, as before.
   */
  sheet: { pushCheckSheet: 0, pushCheckSheetRefs: false },
  /**
   * A plan with a day is an action on that day (G1, D1402): the request's days read further (a bare day of the month,
   * a weekday in another language), a turn that names a coming day starts the push, and items on that day take seats
   * where the push check reads them. Out, days are read by `timeWindow` alone and no seat is given.
   */
  days: { pushDaySeats: 0 },
  /**
   * A turn that asks starts the push as its own lookup when nothing else started it: the questions the gate
   * stays silent on, where the benchmark read a fifth of the injected turns' accuracy (D1985).
   */
  ask: { pushAsk: false },
  /** A lookup does not wait for its probes past its own search (D47's grace, 100 ms, taken out). */
  probeGrace: { probeGraceMs: 100 },
} satisfies Record<string, Partial<EngineConfig>>;

export type Part = keyof typeof PARTS;

/** The default with the named parts taken out. */
export function withoutParts(...parts: Part[]): EngineConfig {
  return Object.assign({ ...DEFAULT_CONFIG }, ...parts.map((p) => PARTS[p])) as EngineConfig;
}

/** The default with every part taken out: the core each part builds on, for tests of one mechanism alone. */
export const CORE_CONFIG: EngineConfig = withoutParts(...(Object.keys(PARTS) as Part[]));
