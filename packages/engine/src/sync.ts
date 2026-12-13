/**
 * Background connector sync, "Eden Atlas" (D57, behind `sync`, on in the default, D112): each active user's sources
 * are read through their read-only list tools (`Source.list`) into the user's own item cache, so a lookup can be
 * answered from the local index and request-time source calls drop.
 *
 * Per user and source:
 * - a backfill of the newest `syncMaxItems` items across the user's sources (pages merged by recency, so a busy
 *   mailbox does not crowd out a quiet calendar's newest), then
 * - incremental polls: the listing read newest first until a page holds an item already synced and unchanged, on
 *   demand when a lookup finds the source stale (timed polls were deleted, D121: 2.3x the calls, no fresher answers);
 * - a sweep every `syncSweepMs` (while active) that re-lists everything and drops what two sweeps in a row did not
 *   list (one can skip an item: an offset listing shifts under a delete between its pages);
 * - a per-(user, source) budget of `syncCallsPerMin`, on top of the fan-out's own guards (breaker, AIMD concurrency,
 *   the serving rate limit, which background calls leave headroom in).
 *
 * Whether a source's synced copy is current is a learned chance, not a fixed age: each source's rate of new or
 * changed items is a Gamma posterior (seeded by the recency of what the backfill read, updated by each poll), and the
 * copy is current while the chance that something changed since the last poll is below `syncStaleChance` (and the
 * poll is at most `syncMaxStaleMs` old). A busy mailbox goes stale in minutes, a CRM in hours.
 *
 * Everything here is keyed by tenant and user, bounded (users per tenant, items per user, ids per source), runs off
 * the fast path (timers or a lookup's slow path), and stores only what the fan-out has already redacted. Users idle
 * longer than `syncDropMs` are no longer synced and their synced items are dropped (retention, D57).
 */
import { capOldest, Gcra, IdSet, reinsert } from "@eden/primitives";
import { scopeKey, type ContextItem, type Scope } from "@eden/protocol";
import { sanitizeForStore } from "@eden/redact";
import type { Source, SourceFanout, SourceResolver } from "@eden/sources";
import type { ItemCache } from "./cache";
import { gateOf } from "./conflict";
import { RareTerms } from "./rare-terms";
import { nextEpoch, secondHash, sketchTerms, termHash, TermSketch } from "./sketch";
import type { Tracer } from "./spans";

export interface SyncOptions {
  /** Items synced per user at most, across sources: the newest. */
  maxItems: number;
  /** Reserve at most a quarter of the cap for items with reader-gate constraint wording. */
  keepRules?: boolean;
  /** Items asked per listing page. */
  pageSize: number;
  /**
   * `syncBackfillLanes` (D262, 8 in the default): the backfill reads this many sources' next pages at once (the
   * newest unread first, as one lane does), so a user's cold start is not one listing call after another. 1 or unset:
   * one at a time.
   */
  backfillLanes?: number;
  /** `syncKickLanes` (D751, with `syncKick`): a kicked user's backfill reads this many at once (`backfillPool`). */
  kickLanes?: number;
  /**
   * `syncBackfillHorizonMs` (D2303): the initial backfill of a source warms once its read reaches this far back,
   * the copy cut, so a fresh user's first-run value lands in minutes instead of the deep walk's hours; depth then
   * grows lazily (`rest`). 0 or absent: the backfill walks to the cap or the listing's end, as before.
   */
  backfillHorizonMs?: number;
  /**
   * `syncRestMs` (D2303, with `backfillHorizonMs`): the lazy depth continuation's slowest pace — one page per
   * source per interval while extraction is backed up or cannot hold the page, a tenth of it while the queue is
   * clear with the page's room (D2332, D2333) — resuming where the backfill stopped, so the deepening drip never floods
   * the source's quota or the extraction queue the way the initial full-rate walk did.
   */
  restMs?: number;
  /**
   * With `syncKick` (D753): a backfill page that fails for the first time is tried again after this long (ms), not
   * after the 30 s every other failure starts at; a second failure in a row waits the 30 s, and it doubles from
   * there as before. 0 or absent: 30 s from the first.
   */
  kickRetryMs?: number;
  /**
   * An incremental poll's first page, at least (`syncPollPageSize`; 0 or absent: every page is `pageSize`). Set, a
   * poll's first page is sized to the changes the source's learned rate expects since its last poll (twice that, at
   * least this, at most `pageSize`). A page after it that is needed tops the items asked up to the next multiple of
   * `pageSize`, so a poll lists at most what `maxPages` full pages would, in at most `maxPages + 1` calls. Backfill
   * and sweeps always read `pageSize`.
   */
  pollPageSize?: number;
  /** A source's synced copy is stale once the chance that it changed since the last poll reaches this. */
  staleChance: number;
  /** ... or once its last poll is this old (ms), whatever the chance. */
  maxStaleMs: number;
  /** A user with an event this recently (ms) is active: sweeps run only for active users. */
  activeMs: number;
  /**
   * `syncActivePollMs` (D1131; 0 or absent: off): while the user is active, a tick runs a complete background poll of
   * every warm source (not notifying, not billed per call unless `activePollPriced`) whose last complete poll is older
   * than this, whatever its learned rate says. A quiet source is otherwise trusted for up to `maxStaleMs` (6 h), and an
   * edit made at it silently (no notice) went out as the pre-edit copy (D1126). The request waits for none of it.
   */
  activePollMs?: number;
  /**
   * `syncActivePollBackoff` (D1131): a floor poll that stores nothing doubles that source's interval, up to
   * `FLOOR_BACKOFF_LEVELS` doublings; anything new stored from the source (any poll, a notice's items) resets it.
   */
  activePollBackoff?: boolean;
  /**
   * `syncActivePollPriced` (D1132, D1133): the floor also polls sources not marked first-party or flat-rate
   * (`Source.callPriced` true or absent).
   */
  activePollPriced?: boolean;
  /**
   * `syncActivePollCap` (D1747; 0 or absent: no cap): the most floor polls a user's unused sources (not `engaged`) get
   * per `activePollMs`, a refilling allowance; past it the due ones likeliest to have changed (`changeChance`) go
   * first and the rest wait for a later tick. Used sources keep the floor. A user with a few connectors never reaches
   * it; one with a thousand first-party ones was floor-polled about a thousand times an active day (D1746).
   */
  activePollCap?: number;
  /** A full re-listing, for deletes, this often per source (ms) while the user is active. */
  sweepMs: number;
  /** A user idle this long (ms) is no longer synced; their synced items are dropped. */
  dropMs: number;
  /** Sync calls per (user, source) per minute (the sync's own budget). */
  callsPerMin: number;
  /** Pages a lookup's on-demand poll reads before it answers (the rest is read in the background). */
  catchupPages: number;
  /** Users synced per tenant; past it, the tenant's least recently active user stops being synced. */
  maxUsersPerTenant: number;
  /** A sync call's deadline (ms). */
  timeoutMs: number;
  /**
   * A backfill page read's deadline (ms); defaults to `timeoutMs` where absent. A connector whose page cost is
   * rate-limit-shaped rather than latency-shaped — Gmail's hundred-message page is minutes of quota-paced hydration,
   * not seconds of waiting (D2271) — can never finish inside the serving deadline: every read died at five seconds,
   * the cursor never advanced, and each retry re-billed the same units. The serving deadline's protection is the
   * fan-out's concurrency guards, not the clock; the backfill clock only bounds a genuinely hung read.
   */
  backfillTimeoutMs?: number;
  /**
   * A lookup's deadline (ms, `sourceTimeoutMs`): for this long after a lookup's on-demand poll of a source ran out of
   * time, `freshen` does not poll that source again (D140). A listing that just hung would most likely take the next
   * lookup's whole deadline too; the source is searched live instead. 0 or absent: every lookup polls.
   */
  demandTimeoutMs?: number;
  /**
   * `syncKeepCut` (D321, a trial): the user's sync keeps to its `maxItems` after the backfill too. A backfill page,
   * a poll or a sweep stores no dated item older than the user's cut (the oldest item kept when the user is at the
   * cap; the source's copy is then cut, D264), the user's synced items are trimmed back to the cap once they pass
   * it by a page, and a sweep stops once it has listed every id it holds for the source.
   */
  keepCut?: boolean;
  /**
   * `syncEngagedDeep` (D323, a trial): a source a lookup of the user's searched (`engage`) whose copy the cap cut is
   * read again from the top, a page or two a tick, up to half the user's `maxItems`; the user's trim keeps the items
   * of such sources before any other's, so the copy of a source the user uses is whole and answers from the index.
   */
  engagedDeep?: boolean;
  /**
   * `routeSketch` (D322, a trial): each source keeps a vocabulary sketch of what the sync listed from it (`sketch.ts`),
   * which `sketchScores` reads for routing.
   */
  sketch?: boolean;
  /** `sourceYieldEarn` (D600, D603): the user keeps a table of which few sources hold each word (`RareTerms`). */
  rareTerms?: boolean;
  /**
   * `syncUnusedSweepMs` (D356, on in the default at a week; 0 or absent: off): a source the user does not use
   * (`engage`) whose connector can fetch by ref is swept this often (ms) instead of every `sweepMs`. The engine
   * re-reads its copies a skipped sweep left unvouched for (`sweepLapsed`) or the last sweep missed (`sweepMissed`)
   * before delivering them, since a deletion may be behind them.
   */
  unusedSweepMs?: number;
  /**
   * `syncPush`: a source that says it `notifies` is current until told it changed (`Sync.changed`) or its last poll
   * is `maxStaleMs` old, instead of by its learned change rate.
   */
  push?: boolean;
  /**
   * With `push`: a notifying source's copy stands this long (ms) with no notification before it is polled anyway,
   * the bound on a lost notification (`syncPushMaxStaleMs`); 0 or absent: `maxStaleMs`.
   */
  pushMaxStaleMs?: number;
  /**
   * `syncIngestTurns` (D328, on in the default since D370): a background read's page (backfill, sweep, a poll's
   * background pages) waits its `turn` before it is redacted and stored.
   */
  ingestTurns?: boolean;
  /**
   * Tests only (D1927's differential test, `sketch-skip.test.ts`): every listed item's words are added again at
   * every store, as before D1927, and nothing is stamped. No config sets it (`PartnerDeps.syncResketchForTests`
   * passes it through); an option of one manager, not a static, so nothing leaks from one test into the next.
   */
  resketchForTests?: boolean;
  /**
   * Tests only: the CPU budget (ms) a store yields on (`STORE_SLICE_MS` in production). An option of one manager,
   * like `resketchForTests`, so nothing leaks from one test into the next.
   */
  storeSliceMsForTests?: number;
}

export interface SyncDeps {
  sources: SourceResolver;
  fanout: SourceFanout;
  cache: ItemCache;
  now: () => number;
  /** Items newly synced or changed (already redacted), for the source map's mentions. */
  onStored?: (scope: Scope, items: ContextItem[]) => void;
  /** Ids of every item a listing returned, changed or not (cards' time to live restarts for content still held). */
  onListed?: (scope: Scope, ids: string[]) => void;
  /** The user's extraction backlog in items, when cards run: the rest pace reads it (D2332). */
  extractionBacklog?: (scope: Scope) => number;
  /** Room in the user's extraction queue before its bound, when cards run: the rest pace reads it (D2333). */
  extractionRoom?: (scope: Scope) => number;
  /** Span tracing (`spans.ts`): each listing call is a `sync.list` span naming its phase; absent or null when off. */
  tracer?: Tracer | null;
  /**
   * A timer on `now`'s clock: calls `fn` once, `ms` of that clock from now, and returns its cancel. `kick`'s waits
   * (a budget's wait and a back-off's end are in `now`'s milliseconds) go through it and through nothing else.
   * Absent: `setTimeout`, which is right when `now` is the wall clock (the servers); a caller whose clock is not
   * the wall's passes its own.
   */
  after?: (ms: number, fn: () => void) => () => void;
}

const wallAfter = (ms: number, fn: () => void): (() => void) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

/**
 * `kick`: times a kicked backfill is resumed (a 3,000-item cap is 30 pages and a source's budget gives ten at once;
 * a user with 1,000 sources may be stopped by a guard many times), so a clock that does not move (a test's) or a
 * source that never answers cannot keep a timer alive for good: the ticks take over.
 */
const KICK_RESUMES = 128;
/** `kick`: how soon a backfill one of our own guards stopped (a busy source, a rate limit's reserve) is tried again. */
const KICK_RESUME_MS = 500;
/**
 * `kick`: kicked steps running at once, across users and tenants; a kick past it waits its turn, and tenants take
 * turns, so one tenant's storm cannot hold another's new user behind it. A tick works on `USERS_AT_ONCE`
 * (16) users in batches of `syncBackfillLanes` (8): 128 listings at once at most. Four kicked users of
 * `syncKickLanes` (32) are the same 128, and a tick does not step a user waiting for a kick turn, so the kicks of
 * users arriving together (a deploy, a morning) read no more at once than a tick already reads, beside the tick's
 * own batches (`sync-kick.test.ts`; `bench/storm.bench.ts`, D753).
 */
const KICKS_AT_ONCE = 4;

/** Hours of item history the backfill reads a source's change rate from. */
const PRIOR_HOURS = 7 * 24;
/** The change-rate posterior's memory (hours): older evidence is scaled down past this, so a source's pace can move. */
const RATE_MEMORY_HOURS = 14 * 24;
/** Pages a background catch-up reads at most in one go. */
const MAX_POLL_PAGES = 20;

/** Where a lookup's poll stopped at its page cap, for the background read that finishes it as one poll. */
interface PollResume {
  cursor: string | undefined;
  changed: number;
  started: number;
  notices: number;
  pushSeq: number;
}

/** Background sync calls leave this many of the serving rate limit's tokens for lookups. */
const SERVING_HEADROOM = 2;
/**
 * The background reads' tiers under the tenant's pace (S1-P1's value order): a source's first page, then polls of
 * sources already read, then deeper backfill pages, then sweeps. Each higher tier asks more of the tenant bucket
 * be free, so a tight pace is spent on the reads that matter first.
 */
const FIRST_PAGE_TIER = 0;
const POLL_TIER = 1;
const DEEPER_TIER = 2;
const SWEEP_TIER = 3;
const SYNC_TIERS = 4;
/**
 * Buckets (seconds) of the time-to-first-value histogram (S1-P2): a new user's first page should land in minutes —
 * the SLO reads p90 under five — while a backfill that could not start yet sits in the +Inf tail, not a bucket.
 */
export const FIRST_VALUE_LE = [15, 30, 60, 120, 300, 600, 900, 1800];
const HOUR = 3_600_000;
/** Pushed item ids held per source between polls (`SourceSync.pushed`); past it the oldest are let go. */
const MAX_PUSHED = 1_000;
/** Users a tick works on at once. */
const USERS_AT_ONCE = 16;
/** Names held per user for `cardsSourceAware` (`notePeople`). */
const MAX_PEOPLE = 256;
/** Sources a user's lookups use at once (`engage`): past it, the least recently used is no longer counted. */
const MAX_USED = 64;
/**
 * CPU ms one `store` may spend before yielding a loop turn between its sketch pass and `put` slices. A page is
 * ~100 items at well over 100 µs each; whole-page stores ran 10-15 ms contiguous, which a warm user's request met
 * as tail latency during a cold-start storm (storm.bench). ~4 ms bounds the contiguous stretch.
 */
const STORE_SLICE_MS = 4;
/** Items a store's first `put` slice holds; later slices adapt to the CPU budget (`store`, `STORE_SLICE_MS`). */
const STORE_SLICE_FIRST = 8;

/** Per-source status reads over one resolved `UserSync` (`SyncManager.view`): complete, current, isWarm. */
export interface SyncView {
  complete: (sourceId: string) => boolean;
  current: (sourceId: string, now: number) => boolean;
  isWarm: (sourceId: string) => boolean | undefined;
}

interface SourceSync {
  id: string;
  /**
   * Ids of the items synced from this source, oldest synced first (bounded: `trimIds`). An `IdSet` (D371): the ids'
   * characters in typed arrays, since a frozen user (D325) keeps them when nothing else of theirs is live.
   */
  ids: IdSet;
  phase: "backfill" | "warm";
  /** The backfill's next page, and whether the listing has no more. */
  cursor: string | undefined;
  exhausted: boolean;
  /**
   * Whether the user's copy of this source lacks items the source has (D264): its backfill stopped at the user's
   * `maxItems` cut before the listing ended, or a trim dropped some of its items. Such a copy holds only the source's
   * newest, so a lookup that answers the source from it can miss an older item the source would find.
   */
  cut: boolean;
  /**
   * The subset of `ids` the user's cache currently holds as synced entries (`complete`'s O(1) read of what a rescan
   * of `ids` answered). The cache reports every synced entry's birth and death (`onSyncedHeld`), so it is exact.
   */
  held: IdSet;
  /** The oldest `updatedAt` the backfill has read (+Infinity before its first page): the recency merge's key. */
  frontier: number;
  /** When the last complete poll (or the backfill) ended; -Infinity before. */
  polledAt: number;
  /** When this source's first page was stored; undefined while it has produced none
   * (S1-P2's first value is per source). */
  firstPageAt?: number;
  sweptAt: number;
  /**
   * The sweep under way, read across ticks: its next page and every id it (or any other read of the source since it
   * began: a poll, a lookup's on-demand poll) has seen listed.
   */
  sweep: { cursor: string | undefined; seen: Set<string> } | null;
  /**
   * Ids the last complete sweep did not list. An item is dropped only when two sweeps in a row miss it: an offset
   * listing shifts under a delete or an update between pages, so one sweep can skip an item the source still has.
   */
  missed: Set<string>;
  /** The change rate's Gamma posterior: new or changed items (alpha) over hours watched (beta). */
  alpha: number;
  beta: number;
  failures: number;
  retryAt: number;
  /** When a lookup's on-demand poll of this source last gave up before it answered (`demandTimeoutMs`). */
  demandGaveUpAt: number;
  /**
   * The poll, sweep or page read in flight, so two never overlap. It resolves to how many items that read stored new
   * or changed (`reading`), so a lookup that waited on it instead of polling knows whether the index moved.
   */
  busy: Promise<number> | null;
  /** The read `busy` holds: what it has stored so far (`store` adds to it). */
  reading: { stored: number } | null;
  /** `push`: the source notifies, so its copy is current until `notices` moves past what the last poll began with. */
  notifies: boolean;
  /** Change notifications received (`Sync.changed`). */
  notices: number;
  /**
   * The sync's read mark (`SyncManager.mark`) the latest notification set (0 before any). A signal does not say which
   * item changed, and the poll it causes reads only the newest page: a copy whose read began before it is in doubt
   * until read again (`signalledSince`).
   */
  noticedMark: number;
  /** `notices` when the last complete poll began: the copy is behind while they differ. */
  noticesPolled: number;
  /** `activePollBackoff`: the floor's doublings for this source (0: the floor itself), reset by anything stored. */
  floorLevel: number;
  /** Items stored new or changed from this source, ever (in memory): whether a floor poll found anything. */
  storedCount: number;
  /** `notices` when the backfill's latest page began: what the backfill has read when it ends (`warmUp`). */
  noticesBackfill: number;
  /**
   * Items stored from notifications (`ingest`) since the last complete poll, with the order they came in. They are the
   * newest the source has but were never listed, so a poll must not take one of them for the point where its listing
   * reaches what was synced before (`boundary`): items between them and that point would be skipped.
   */
  pushed: Map<string, number>;
  pushSeq: number;
  /** `cardsSourceAware`: a lookup of the user's has searched this source (`engage`). */
  engaged: boolean;
  /**
   * `engagedDeep`: the read from the top of an engaged source's listing under way (its next page), or null. `undefined`
   * cursor with `deep` set: the first page.
   */
  deep: { cursor: string | undefined; lost: boolean } | null;
  /** `backfillHorizonMs`: when the lazy depth continuation last read a page of this source (0: never). */
  restAt: number;
  /**
   * `backfillHorizonMs`: whether a trim dropped any of this source's items since the horizon cut it — the copy is
   * whole when the continuation reaches the listing's end only if nothing was meanwhile lost.
   */
  restLost: boolean;
  /** `routeSketch`: the terms of what the sync listed from the source (made at its first store). */
  sketch: TermSketch | null;
  /**
   * D1927 (`stampOf`): the stamp the store gives the entries whose words it added to this source's sketch and the
   * user's rare-word table, and the two epochs it stands for. A new stamp whenever either epoch moves.
   */
  stamp: number;
  stampSketch: number;
  stampRare: number;
  /** The source's connector can fetch an item by ref (`unusedSweepMs`: only such a source may be swept less often). */
  fetches: boolean;
  /**
   * `unusedSweepMs`: a sweep the daily rule (`sweepMs`) would have run for an active user was not run since the last
   * complete sweep, because the source was on the longer one. Its copies older than `sweepMs` are then in doubt.
   */
  skipped: boolean;
}

interface UserSync {
  key: string;
  scope: Scope;
  sources: Map<string, SourceSync>;
  activeAt: number;
  /** Set when the user is dropped or forgotten: work still in flight for them stores nothing. */
  gone: boolean;
  /**
   * The oldest `updatedAt` the user's synced items keep once they reached `maxItems` (`trim`); -Infinity while under
   * it. With `keepCut`, backfill pages, polls and sweeps store nothing dated before it.
   */
  cutAt: number;
  /**
   * `cardsSourceAware`: names the user's own requests named (folded), most recently named last, at most `MAX_PEOPLE`.
   * Kept here because they live and go with the user's sync (eviction, `forget`).
   */
  people: Set<string>;
  /** Sources marked used (`engage`), least recently used first, at most `MAX_USED`. */
  used: Set<string>;
  /** `rareTerms` (D600): which few of the user's sources hold each word their listings had; null until one is. */
  rare: RareTerms | null;
  /**
   * Store calls for this user (`store`): a whole store was atomic before slicing, so a store begun while one is
   * still under way waits for it and stores after it, in call order — never interleaved between its slices. The
   * queue is the user's, not a source's: two sources' stores share `rare`, whose numbering depends on add order.
   */
  storeTail: Promise<void>;
  /** `kick`: the user's kicked step while one runs; a tick waits for it and does not start another. */
  kicked?: Promise<void> | null;
  /** `kick`: how long the backfill's last pass must wait for its own call budget (0: it did not stop for it). */
  budgetWaitMs?: number;
  /** `kick`: the cancel of the timer that resumes the user's backfill, and how many times one was set. */
  resume?: (() => void) | null;
  resumes?: number;
  /** `kick`: the user's step waits its turn (`KICKS_AT_ONCE`). */
  queued?: boolean;
  /** A tick's step is running for the user (`kick` waits for it). */
  ticking?: boolean;
  /** When this process first tracked the user (S1-P2's time to first value starts at their first event). */
  trackedAt: number;
  /** The source resolver has answered for this user at least once: until then their copy is empty
   * regardless of what the sources list, so the user reads as still ingesting. */
  resolvedOnce: boolean;
  /** `activePollCap` (D1747): floor polls the user may still make, and when that allowance was last refilled. */
  floorAllowance?: number;
  floorRefilledAt?: number;
}

export interface SyncStats {
  /** Listing calls made in the background (backfill, sweeps, catch-ups). */
  backgroundCalls: number;
  /** Listing calls made inside lookups (on-demand polls). */
  demandCalls: number;
  /** Items the background calls and the on-demand polls' calls listed (what came back, changed or not). */
  backgroundItems: number;
  demandItems: number;
  /** Items dropped because their source no longer lists them. */
  deleted: number;
  /** D1927: listed items whose words the store did not add again (held unchanged, added under the current stamp). */
  sketchSkipped: number;
  /** S1-P2: background listing calls that reached the connector, by tier (0 first page … 3 sweep). */
  callsByTier: number[];
  /** S1-P2: background calls the pace refused outright ("limited"), by tier: it holding background reads back. */
  heldByTier: number[];
  /** S1-P2: background calls the connector itself rate-limited ("throttled"), by tier. */
  throttledByTier: number[];
  /** S1-P2: demand (a lookup's own) listing calls the connector rate-limited. */
  demandThrottled: number;
  /** S1-P2: first-event → first stored page seconds, cumulative over `FIRST_VALUE_LE` (count and sum beside). */
  firstPageSeconds: number[];
  firstPageCount: number;
  firstPageSumSeconds: number;
}

/** `activePollBackoff`: a quiet source's floor interval doubles at most this often (a 2 h floor waits up to 8 h). */
const FLOOR_BACKOFF_LEVELS = 2;

/**
 * `activePollCap` (D1747): an unused source with no complete poll for this many floor intervals (24 h at the 2 h floor)
 * goes ahead of the change-rate order, so busy sources cannot keep a dormant one from its floor poll for ever.
 */
const OVERDUE_FLOORS = 12;

/** The chance, by the source's learned change rate, that something changed since its last complete poll. */
function changeChance(s: SourceSync, now: number): number {
  const rate = s.alpha / s.beta; // items per hour
  return 1 - Math.exp((-rate * Math.max(0, now - s.polledAt)) / HOUR);
}

/**
 * The depth one page establishes (D2339): the source's own coverage report where it carries one — a phased walk's
 * honest number, since its deepest item is a stray — and the page's deepest timestamp where it does not, right
 * for any walk contiguous in time. Undefined where the page establishes nothing: empty, or nothing in it dated.
 */
function pageDepth(page: { items: ContextItem[]; coveredTo?: number }): number | undefined {
  if (page.coveredTo !== undefined) return page.coveredTo;
  let depth = Infinity;
  for (const it of page.items) if (it.updatedAt !== undefined) depth = Math.min(depth, it.updatedAt);
  return Number.isFinite(depth) ? depth : undefined;
}

/** Removes the sync states no listed source still names, oldest input order kept; the removed states are returned. */
function dropUnlisted(u: UserSync, listed: ReadonlySet<string>): SourceSync[] {
  const out: SourceSync[] = [];
  for (const [id, s] of [...u.sources]) {
    if (listed.has(id)) continue;
    u.sources.delete(id);
    u.rare?.forgetSource(id);
    out.push(s);
  }
  return out;
}

/**
 * A source's honest coverage start: the later of how far its read has walked and how far retention has kept.
 * Undefined when nothing bounds it — an exhausted source in an untrimmed copy reaches the source's own start.
 */
function sourceDepth(src: SourceSync, cutAt: number): number | undefined {
  if (src.phase !== "warm") return undefined;
  if (src.exhausted) return cutAt > -Infinity ? cutAt : undefined;
  if (!Number.isFinite(src.frontier) || src.frontier < 0) return cutAt > -Infinity ? cutAt : undefined;
  return Math.max(src.frontier, cutAt);
}

/** One source's depth frontier as the sync stats line reports it (D2338). */
export interface SyncSourceProgress {
  items: number;
  exhausted?: boolean;
  frontier?: number;
}

/** One user's copy depth as the sync stats line reports it (D2338). */
export interface SyncProgress {
  /** The in-memory scope key. The server pseudonymizes it before the line leaves the process. */
  key: string;
  items: number;
  cap: number;
  /** The trim boundary while it binds the copy; absent when room makes it stale (D2316). */
  cutAt?: number;
  sources: Record<string, SyncSourceProgress>;
}

export class SyncManager {
  private readonly users = new Map<string, UserSync>();
  private readonly budget: Gcra<string>;
  private ticking = false;
  /**
   * Change notifications taken, across every user and source (`mark`): it orders reads against signals. Global, so a
   * user's state dropped and made again (eviction, `untrack`) starts past every mark a stored copy holds.
   */
  private marks = 0;
  /** `kick`: kicked steps running, the users waiting for a turn, and whether kicks are stopped (`stopKicks`). */
  private kicking = 0;
  /** Users waiting for a kick turn, one list a tenant, tenants served in turn (B2: a surge holds only its own). */
  private kickQueue = new Map<string, UserSync[]>();
  private kicksStopped = false;
  private readonly after: (ms: number, fn: () => void) => () => void;
  readonly stats: SyncStats = {
    backgroundCalls: 0,
    demandCalls: 0,
    backgroundItems: 0,
    demandItems: 0,
    deleted: 0,
    sketchSkipped: 0,
    callsByTier: new Array<number>(SYNC_TIERS).fill(0),
    heldByTier: new Array<number>(SYNC_TIERS).fill(0),
    throttledByTier: new Array<number>(SYNC_TIERS).fill(0),
    demandThrottled: 0,
    firstPageSeconds: new Array<number>(FIRST_VALUE_LE.length).fill(0),
    firstPageCount: 0,
    firstPageSumSeconds: 0,
  };

  constructor(
    private readonly deps: SyncDeps,
    private readonly o: SyncOptions,
  ) {
    this.budget = new Gcra({
      ratePerSec: Math.max(1e-3, o.callsPerMin / 60),
      burst: Math.max(1, Math.ceil(o.callsPerMin / 3)),
      now: deps.now,
    });
    this.after = deps.after ?? wallAfter;
    // The cache reports each synced entry's birth and death, keeping every source's `held` count exact (`complete`).
    deps.cache.onSyncedHeld((scope, sourceId, id, held) => this.heldChanged(scope, sourceId, id, held));
  }

  /** A synced cache entry came or went (`ItemCache.onSyncedHeld`): keep the owning source's `held` subset of `ids`. */
  private heldChanged(scope: Scope, sourceId: string | null, id: string | null, held: boolean): void {
    const u = this.users.get(scopeKey(scope));
    if (!u) return;
    if (sourceId === null) {
      for (const s of u.sources.values()) s.held.clear();
      return;
    }
    const s = u.sources.get(sourceId);
    if (!s) return;
    if (id === null) {
      s.held.clear();
      return;
    }
    // An entry can stay synced after its id left `ids` (a trim drops the id, not the cache item), so an add only
    // counts when the id is still synced from the source: `held` stays a subset of `ids`.
    if (held) {
      if (s.ids.has(id)) s.held.add(id);
    } else {
      s.held.delete(id);
    }
  }

  /**
   * Notes that the user is active (an event arrived), and starts syncing them if they were not. O(1) and no I/O, so
   * safe on the fast path: the backfill itself runs at the next `tick` (or at once, `kick`). Returns whether the user
   * is new to the sync.
   */
  track(scope: Scope, now = this.deps.now()): boolean {
    const key = scopeKey(scope);
    const u = this.users.get(key);
    if (u) {
      u.activeAt = now;
      return false;
    }
    this.users.set(key, {
      key,
      scope: { tenantId: scope.tenantId, userId: scope.userId },
      sources: new Map(),
      activeAt: now,
      gone: false,
      cutAt: -Infinity,
      people: new Set(),
      used: new Set(),
      rare: null,
      storeTail: Promise.resolve(),
      resolvedOnce: false,
      trackedAt: now,
    });
    return true;
  }

  /**
   * `syncKick` (D751, D753, in the default since D755): starts a user's step now instead of at the next `tick`,
   * for a user `track` just added: a new user's backfill otherwise waits for the timer (60 s on the servers, 30 s
   * on average), and their first requests run on live searches alone meanwhile. Not awaited by the caller; never
   * throws; nothing of the step runs
   * inside the call (the step starts in a microtask, so the caller's event is not held by the tenant's resolver).
   * A tick that comes while it runs waits for it. Nothing happens for a user the sync does not hold, one whose kick
   * is running, waiting or timed, or after `stopKicks`. At most `KICKS_AT_ONCE` kicked steps run at once, across
   * users; the rest wait their turn. A tick leaves a user alone while their kick waits for a turn (the review:
   * stepped by a tick as well, a storm's users read past the bound), and only a kicked step reads as a pool: a
   * tick's step for the same user reads batches.
   *
   * Each resume is a whole step, so the tenant's source resolver is asked again each time (a few times in a new
   * user's first seconds, `KICK_RESUMES` at most, where a tick asks once a minute).
   *
   * A backfill that stops before its end is taken up again here, at most `KICK_RESUMES` times, instead of at the
   * next tick: when its own call budget allows (`syncCallsPerMin`: ten pages of a source at once, then one every two
   * seconds), `KICK_RESUME_MS` after one of our own guards refused a page (the source was busy with the user's
   * first request, or its rate limit kept its tokens for serving), and when a failed source's back-off ends. The
   * calls are the ones the ticks would have made, at the same budget, without the timer's wait between them. Every
   * wait is on `now`'s clock (`SyncDeps.after`).
   */
  kick(scope: Scope): void {
    const u = this.users.get(scopeKey(scope));
    if (!u || u.gone || this.kicksStopped || u.kicked || u.resume || u.queued) return;
    this.kickDue(u);
  }

  /** The user's kicked step is due: started, queued behind `KICKS_AT_ONCE`, or put off while a tick's step runs. */
  private kickDue(u: UserSync): void {
    if (u.gone || this.kicksStopped || u.kicked) return;
    // Nothing left to resume: a tick finished the backfill meanwhile.
    if (u.sources.size > 0 && ![...u.sources.values()].some((x) => x.phase === "backfill")) return;
    if (u.ticking) {
      // A tick's step is running for this user: it is their step. Look again shortly, within the same cap.
      this.kickLater(u, KICK_RESUME_MS);
      return;
    }
    if (this.kicking >= KICKS_AT_ONCE) {
      u.queued = true;
      let q = this.kickQueue.get(u.scope.tenantId);
      if (!q) this.kickQueue.set(u.scope.tenantId, (q = []));
      q.push(u);
      return;
    }
    this.kicking++;
    u.budgetWaitMs = 0;
    u.kicked = Promise.resolve()
      .then(() => this.step(u, true))
      .catch(() => {})
      .finally(() => {
        u.kicked = null;
        this.kicking--;
        // An embedder's clock or timer that throws must not keep the turn from the users waiting below (a tick
        // skips them), nor reach a tick that waits on this step: the user is then left to the ticks.
        try {
          const filling = [...u.sources.values()].filter((x) => x.phase === "backfill");
          if (!u.gone && filling.length > 0) {
            const now = this.deps.now();
            // The soonest any source left can be read: its back-off's end, the budget's wait, never at once.
            const retryIn = Math.min(...filling.map((x) => Math.max(0, x.retryAt - now)));
            this.kickLater(u, Math.max(KICK_RESUME_MS, u.budgetWaitMs ?? 0, retryIn));
          }
        } catch {
          u.resume = null;
        }
        // The turn this step held goes to the users waiting, tenants in turn: each dequeue moves the served
        // tenant's list to the back, so the first turn of a waiting tenant comes before a served tenant's second.
        while (this.kicking < KICKS_AT_ONCE && this.kickQueue.size > 0) {
          const [tenant, q] = this.kickQueue.entries().next().value!;
          this.kickQueue.delete(tenant);
          const next = q.shift()!;
          if (q.length > 0) this.kickQueue.set(tenant, q);
          next.queued = false;
          this.kickDue(next);
        }
      });
  }

  /** Sets the user's resume timer, on `now`'s clock, unless one is set or the cap on resumes is reached. */
  private kickLater(u: UserSync, wait: number): void {
    if (u.resume || this.kicksStopped || (u.resumes ?? 0) >= KICK_RESUMES || !Number.isFinite(wait)) return;
    u.resumes = (u.resumes ?? 0) + 1;
    u.resume = this.after(wait, () => {
      u.resume = null;
      this.kickDue(u);
    });
  }

  /**
   * Stops every kick (`stopSync`): resume timers are cancelled, users waiting for a turn are let go and `kick` does
   * nothing until `startKicks`. A kicked step already running ends on its own, and sets no timer unless kicks were
   * started again before it ended. The users stay synced: a `tick` goes on with their backfill.
   */
  stopKicks(): void {
    this.kicksStopped = true;
    for (const q of this.kickQueue.values()) for (const u of q) u.queued = false;
    this.kickQueue.clear();
    for (const u of this.users.values()) this.unkick(u);
  }

  /** `startSync`: kicks run again. A user whose kick was stopped is not kicked again; the ticks have them. */
  startKicks(): void {
    this.kicksStopped = false;
  }

  /** The user's kicked step while one runs (a caller that must wait for it; the lab and the tests), else null. */
  kicked(scope: Scope): Promise<void> | null {
    return this.users.get(scopeKey(scope))?.kicked ?? null;
  }

  /**
   * How far back the user's copy honestly reaches (D2328): the shallowest depth frontier across their sources —
   * the most recent timestamp before which a source's read has not yet walked. Undefined when nothing bounds the
   * copy (every source exhausted or still in its first pass, which `backfillIncomplete` already says). An answer
   * reaching before this is missing what the copy never read, and saying nothing reads as the whole truth.
   */
  depthOf(scope: Scope, listableIds?: readonly string[]): number | undefined {
    const u = this.users.get(scopeKey(scope));
    if (!u) return undefined;
    let shallowest: number | undefined;
    for (const src of u.sources.values()) {
      if (listableIds && !listableIds.includes(src.id)) continue;
      const depth = sourceDepth(src, u.cutAt);
      if (depth !== undefined && (shallowest === undefined || depth > shallowest)) shallowest = depth;
    }
    return shallowest;
  }

  /**
   * The copy's depth as it stands, per user and source (D2338): how many items each source holds, where its walk's
   * frontier sits, whether it is read whole, and the cap's trim boundary once it binds. Depth was invisible before —
   * the drip read pages for days while the frontier never moved, and no counter could say whether the walk was
   * stalled, suppressed at the cap, or simply slow. The stats line carries it once a minute; a frozen frontier is
   * now a measurement, not a mystery.
   */
  progress(): SyncProgress[] {
    const out: SyncProgress[] = [];
    for (const u of this.users.values()) {
      const sources: Record<string, SyncSourceProgress> = {};
      for (const s of u.sources.values()) {
        sources[s.id] = {
          items: s.ids.size,
          ...(s.exhausted ? { exhausted: true } : {}),
          ...(Number.isFinite(s.frontier) ? { frontier: s.frontier } : {}),
        };
      }
      out.push({
        key: u.key,
        items: this.total(u),
        cap: this.o.maxItems,
        ...(u.cutAt > -Infinity && this.cutBinds(u) ? { cutAt: u.cutAt } : {}),
        sources,
      });
    }
    return out;
  }

  /** Whether any of the user's sources is still in its first pass: the copy of their world is incomplete. */
  backfillIncomplete(scope: Scope, listableIds?: readonly string[]): boolean {
    const u = this.users.get(scopeKey(scope));
    if (!u) return (listableIds?.length ?? 0) > 0;
    // A user the resolver has never answered for holds an empty copy no matter what their sources
    // list — the first pass has not begun, let alone ended (review on #795).
    if (!u.resolvedOnce) return true;
    // The lookup's own resolution is newer than the sync's map: a source just added to the user's
    // configuration has no entry until the next step, and that missing entry is an empty copy.
    if (listableIds) return listableIds.some((id) => u.sources.get(id)?.phase !== "warm");
    return [...u.sources.values()].some((x) => x.phase === "backfill");
  }

  /** Cancels the user's resume timer. */
  private unkick(u: UserSync): void {
    u.resume?.();
    u.resume = null;
  }

  /**
   * The user's sync state as it outlives a process (D425, opt-in): positions, change rates and the ids synced, saved
   * encrypted beside the user's frozen blob. Undefined when the user is not synced. A read in flight is not saved
   * (its source's cursor is where it began).
   */
  snapshot(scope: Scope): SyncSnapshot | undefined {
    const u = this.users.get(scopeKey(scope));
    if (!u) return undefined;
    const fin = (x: number) => (Number.isFinite(x) ? x : null);
    return {
      activeAt: u.activeAt,
      cutAt: fin(u.cutAt),
      people: [...u.people],
      used: [...u.used],
      // Only with the earn rule's rare words on (`rareTerms`); a snapshot without the table restores as before.
      ...(u.rare ? { rare: u.rare.dump() } : {}),
      sources: [...u.sources.values()].map((s) => ({
        id: s.id,
        ids: [...s.ids],
        phase: s.phase,
        // A connector's page token can carry query text or an account id: stored only if the gate leaves it as it is
        // (D10); otherwise the source's next page is read from the head again.
        cursor: s.cursor !== undefined && sanitizeForStore(s.cursor) === s.cursor ? s.cursor : null,
        notifies: s.notifies,
        fetches: s.fetches,
        exhausted: s.exhausted,
        cut: s.cut,
        frontier: fin(s.frontier),
        polledAt: fin(s.polledAt),
        sweptAt: fin(s.sweptAt),
        missed: [...s.missed],
        alpha: s.alpha,
        beta: s.beta,
        engaged: s.engaged,
        skipped: s.skipped,
        sketch: s.sketch?.dump() ?? null,
      })),
    };
  }

  /**
   * Takes back a user's sync state an earlier process saved (D425; `snapshot`), when this process does not sync the
   * user yet. Their sources are warm again, so the next lookup polls each one incrementally (newest first, until an
   * item already synced) instead of a backfill. What happened while no process ran is not known: a notifying source
   * is behind until polled, and every copy of it read before (the cache thaws them under read mark 0) is in doubt as
   * after a signal, re-read before delivery (D126). The state's own fields are checked; anything else starts over.
   */
  restore(scope: Scope, snap: unknown): boolean {
    const key = scopeKey(scope);
    const signal = ++this.marks;
    const existing = this.users.get(key);
    if (existing) {
      // Synced here already (tracked before the user was read back): its state stands, but the copies read back
      // (read mark 0) are as unknown as the snapshot's, so its notifying sources count as signalled and behind. The
      // read-back copies arrive held synced, so each source's `held` is counted again against the cache.
      const rd = this.deps.cache.syncedReader(scope, this.deps.now());
      for (const s of existing.sources.values()) {
        s.notices++;
        s.noticedMark = signal;
        s.held.clear();
        for (const id of s.ids) if (rd(id)) s.held.add(id);
      }
      return false;
    }
    if (!isSnapshot(snap)) return false;
    const num = (x: number | null, otherwise: number) => (typeof x === "number" && Number.isFinite(x) ? x : otherwise);
    const u: UserSync = {
      key,
      scope: { tenantId: scope.tenantId, userId: scope.userId },
      sources: new Map(),
      activeAt: num(snap.activeAt, this.deps.now()),
      gone: false,
      cutAt: num(snap.cutAt, -Infinity),
      // A restored user resolved their sources before the snapshot: the first pass already began.
      resolvedOnce: true,
      people: new Set(snap.people.slice(-MAX_PEOPLE)),
      used: new Set(snap.used.slice(-MAX_USED)),
      // Saved only by a process with the earn rule's rare words on; absent or unreadable, the table fills again
      // as sources are listed.
      rare: this.o.rareTerms && snap.rare !== undefined ? RareTerms.load(snap.rare) : null,
      storeTail: Promise.resolve(),
      trackedAt: this.deps.now(),
    };
    for (const x of snap.sources) {
      const s = newSourceSync(x.id);
      for (const id of x.ids) s.ids.add(id);
      trimIds(s.ids, this.o.maxItems);
      s.phase = x.phase;
      s.cursor = x.cursor ?? undefined;
      s.exhausted = x.exhausted;
      s.cut = x.cut;
      s.frontier = num(x.frontier, Infinity);
      s.polledAt = num(x.polledAt, -Infinity);
      // A source whose snapshot shows a finished first pass (`polledAt`) or the ids a stored page left behind has
      // delivered first value already: not measured again, and it does not hold the user in the backlog gauge.
      if (s.polledAt > -Infinity || x.ids.length > 0) s.firstPageAt = this.deps.now();
      s.sweptAt = num(x.sweptAt, -Infinity);
      s.missed = new Set(x.missed);
      if (x.alpha > 0 && x.beta > 0) {
        s.alpha = x.alpha;
        s.beta = x.beta;
      }
      s.engaged = x.engaged;
      s.skipped = x.skipped;
      // As last seen, so a copy is doubted (`signalledSince`) and swept as before from the first event on; the next
      // `notes` (a lookup or a tick) sets both again from the source.
      s.notifies = x.notifies === true;
      s.fetches = x.fetches === true;
      s.sketch = x.sketch === null ? null : TermSketch.load(x.sketch);
      // Behind until a poll that begins after now (a notifying source), and its earlier copies in doubt.
      s.notices = 1;
      s.noticesPolled = 0;
      s.noticedMark = signal;
      u.sources.set(s.id, s);
    }
    // The read-back copies arrived held synced before this state was restored: count `held` against the cache.
    const rd = this.deps.cache.syncedReader(u.scope, this.deps.now());
    for (const s of u.sources.values()) {
      for (const id of s.ids) if (rd(id)) s.held.add(id);
    }
    this.users.set(key, u);
    return true;
  }

  /**
   * After a restore (D425): the sources the user no longer has (a connector removed or revoked while they were on
   * disk, where no tick saw it) lose their sync state and synced items now, before anything is served from them, as
   * `step` would drop them. Waits for the resolver at most `timeoutMs`; a resolver that fails or is late changes
   * nothing (the next tick does it). Returns how many sources were dropped.
   */
  async reconcile(scope: Scope, timeoutMs: number): Promise<number> {
    const u = this.users.get(scopeKey(scope));
    if (!u || u.sources.size === 0) return 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    const all = await Promise.race([this.deps.sources(u.scope).catch((): null => null), late]);
    clearTimeout(timer);
    if (all === null || u.gone || this.users.get(u.key) !== u) return 0;
    const listed = new Set(all.filter((x) => typeof x.list === "function").map((x) => x.id));
    let n = 0;
    for (const s of dropUnlisted(u, listed)) {
      this.stats.deleted += this.deps.cache.dropSynced(u.scope, s.ids);
      n++;
    }
    return n;
  }

  /** Stops syncing a user (or one of their sources) and drops the sync's state; the cache is the caller's to forget. */
  forget(scope: Scope, sourceId?: string): void {
    const key = scopeKey(scope);
    const u = this.users.get(key);
    if (!u) return;
    if (sourceId === undefined) {
      u.gone = true;
      this.unkick(u);
      this.users.delete(key);
      return;
    }
    u.sources.delete(sourceId);
    u.rare?.forgetSource(sourceId);
  }

  /** Whether the user's synced copy of a source can answer a lookup now: warm, and probably unchanged since polled. */
  current(scope: Scope, sourceId: string, now = this.deps.now()): boolean {
    const s = this.users.get(scopeKey(scope))?.sources.get(sourceId);
    return s !== undefined && this.isCurrent(s, now);
  }

  /** Marks one synced source behind by a change notice, arming its reconciliation sweep when asked. */
  private noteChanged(s: SourceSync, reconcile: boolean): void {
    if (reconcile) s.sweep ??= { cursor: undefined, seen: new Set() };
    s.notices++;
    s.noticedMark = ++this.marks;
  }

  /**
   * A change notification for a user's source (`syncPush`): its synced copy is behind until a poll that begins after
   * now completes, which the next lookup that reads it makes (behind it with `syncPollBehind`). A burst of
   * notifications before that poll costs one poll. Returns whether the notification acts: the source is synced for the
   * user and says it notifies (with `push`); for any other source it is ignored and false, so an integrator that
   * forgot to declare `notifies` is told so. O(1), no I/O.
   */
  changed(scope: Scope, sourceId: string, reconcile = false): boolean {
    const s = this.users.get(scopeKey(scope))?.sources.get(sourceId);
    if (!s || !s.notifies) return false;
    // `reconcile`: a notice that names no items cannot carry what is gone, and the poll it starts stops at the
    // unchanged boundary long before a move that kept its date — so the reconciliation sweep is armed with it
    // (D2187's review). The sweep's first page is also the poll the notice asks for, and its walk of the whole
    // listing is what a moved or deleted item is found by. Only a source whose listing is free takes this option
    // (a watched filesystem's is memory): a priced connector's bare signal keeps its bare reading — doubted
    // copies, re-read on demand — because the walk is exactly what its notices exist to avoid paying for.
    this.noteChanged(s, reconcile);
    return true;
  }

  /**
   * `changed` for a shared source, whose notice names no user (D2187): every user it is synced for is told, and
   * their scopes come back for the caller's own per-user cleanup. A shared file source's filesystem watch is the
   * one place a notice arrives without a scope — an integrator's webhook always knows its user. O(users), no I/O.
   */
  changedAll(sourceId: string, reconcile = false): Scope[] {
    const told: Scope[] = [];
    for (const u of this.users.values()) {
      const s = u.sources.get(sourceId);
      if (!s || !s.notifies) continue;
      // As in `changed`: the bare notice's sweep is the reconciliation, not an extra cost beside it.
      this.noteChanged(s, reconcile);
      told.push(u.scope);
    }
    return told;
  }

  /**
   * Whether a notification for this source acts (`changed` would take it) and items it names can be stored as synced
   * (`ingest`): synced for the user, warm, and notifying. O(1), no I/O.
   */
  notifying(scope: Scope, sourceId: string): boolean {
    const s = this.users.get(scopeKey(scope))?.sources.get(sourceId);
    return s !== undefined && s.notifies && s.phase === "warm";
  }

  /**
   * Why `changed` ignored a notification for this source: no sync state for it (an unknown user or source, a typo'd
   * id, a search-only source, or one no lookup has synced yet; telling these apart would need the user's sources,
   * which is I/O), or synced but not declared `notifies`. O(1), no I/O.
   */
  ignoredBecause(scope: Scope, sourceId: string): "not-synced" | "not-notifying" {
    const s = this.users.get(scopeKey(scope))?.sources.get(sourceId);
    return s ? "not-notifying" : "not-synced";
  }

  /**
   * Whether the source can re-read one item by its ref (`Source.fetchesById`, or a `fetch` that reports gone): the
   * `refs` notice then re-reads just the named ones, where a bare signal doubts every held copy (D2008). O(1).
   */
  fetchesById(scope: Scope, sourceId: string): boolean {
    return this.users.get(scopeKey(scope))?.sources.get(sourceId)?.fetches === true;
  }

  /**
   * Items a notification carried (`syncPush`, `ContextPartner.sourceItems`), already redacted: stored as synced, as a
   * poll would, with no call. The source's copy is not marked current by them (other changes may have come
   * unannounced): only a poll does that. Returns how many were new or changed; 0 for a source not synced yet.
   */
  async ingest(scope: Scope, sourceId: string, items: ContextItem[], readMark?: number): Promise<number> {
    const u = this.users.get(scopeKey(scope));
    const s = u?.sources.get(sourceId);
    if (!u || !s || s.phase !== "warm") return 0;
    // Only what the push changed is marked: a replayed, unchanged item was synced before and is a true boundary.
    const changed = new Set<string>();
    // Read under the mark its signal set (`sourceChanged` comes first): no doubt of what it brought. Items a ref notice
    // fetched (`sourceRefs`, D347) are read under the mark their call began with (D133).
    // A pushed or ref-fetched copy is authoritative, not a search/listing snippet: it must be able to shorten a
    // record even when the shorter text ends in an ellipsis.
    const n = await this.store(u, s, items, readMark ?? this.marks, changed, false, false);
    for (const id of changed) {
      reinsert(s.pushed, id, ++s.pushSeq); // Re-insert: the map stays in arrival order.
    }
    capOldest(s.pushed, MAX_PUSHED);
    return n;
  }

  /**
   * Items the source deleted (a deletion notification, or a fetch that found them gone): no longer counted as synced
   * from it, nor as pushed. The caller drops them from the cache. O(ids).
   */
  removed(scope: Scope, sourceId: string, ids: Iterable<string>): void {
    const s = this.users.get(scopeKey(scope))?.sources.get(sourceId);
    if (!s) return;
    for (const id of ids) {
      s.ids.delete(id);
      s.held.delete(id);
      s.pushed.delete(id);
      s.missed.delete(id);
    }
  }

  /**
   * The read mark now: taken when a read of a source begins and stored with the copies it brings (`ItemCache.put`'s
   * `readMark`), so `signalledSince` can tell a signal that came after the read began from one before it. A read's
   * end, or its copy's store time, cannot: a signal that lands while the call is on the wire (or in the same
   * millisecond) comes before the store yet may follow what the source answered (D133, amends D126). O(1).
   */
  mark(): number {
    return this.marks;
  }

  /**
   * Whether a notifying source has signalled a change since `readMark` (`mark` when the copy's read began): a signal
   * does not say which item changed, and the poll it causes reads only the newest page, so a copy read before it (or
   * one the source has since deleted) is in doubt until it is read again (`verifyDelivery`). Items a notification
   * carried (`ingest`) are read under the mark its signal set; the sync's polls under the mark when each page's call
   * began, so a poll a signal starts does not doubt what it brings.
   */
  signalledSince(scope: Scope, sourceId: string, readMark: number): boolean {
    const s = this.users.get(scopeKey(scope))?.sources.get(sourceId);
    return s !== undefined && s.notifies && s.noticedMark > readMark;
  }

  /**
   * Whether the user's copy of a source holds everything the source listed (D264): warm, and neither its backfill
   * nor a trim cut it at the user's `maxItems`. False for an unknown source.
   */
  complete(scope: Scope, sourceId: string): boolean {
    const u = this.users.get(scopeKey(scope));
    return u !== undefined && this.completeOf(u, sourceId);
  }

  private completeOf(u: UserSync, sourceId: string, now = this.deps.now()): boolean {
    const s = u.sources.get(sourceId);
    if (s === undefined || s.phase !== "warm" || s.cut) return false;
    // The cache can let synced items go on its own (its `maxSyncedPerUser` cap, `syncTtlMs`): a copy is whole only
    // while it still holds every item synced from the source. `s.held` tracks the held subset exactly (the cache's
    // `onSyncedHeld` reports each synced entry's birth and death), so this reads it instead of rescanning `s.ids`.
    if (s.held.size !== s.ids.size) {
      s.cut = true;
      return false;
    }
    // An expired synced entry stays counted in `held` until the sweep drops it, while reads already skip it: while
    // any synced entry is stale, fall back to the per-id fresh check so `complete` answers what reads see.
    if (this.deps.cache.syncedExpired(u.scope, now)) {
      const fresh = this.deps.cache.syncedReader(u.scope, now);
      for (const id of s.ids) {
        if (fresh(id)) continue;
        s.cut = true;
        return false;
      }
    }
    return true;
  }

  /**
   * The user's `UserSync` resolved once for a span of per-source reads (`complete`, `current`, `isWarm` over many
   * sources): each call then does one map lookup instead of rebuilding the scope key and two map hops. Take a fresh
   * view across an `await` (a user forgotten meanwhile reads as the state the object still holds).
   */
  view(scope: Scope): SyncView {
    const u = this.users.get(scopeKey(scope));
    return {
      complete: (id) => u !== undefined && this.completeOf(u, id),
      current: (id, now) => {
        const s = u?.sources.get(id);
        return s !== undefined && this.isCurrent(s, now);
      },
      isWarm: (id) => u?.sources.get(id)?.phase === "warm",
    };
  }

  /** Whether the user's copy of a source has finished its backfill, current or not (`syncPollBehind`). */
  isWarm(scope: Scope, sourceId: string): boolean {
    return this.users.get(scopeKey(scope))?.sources.get(sourceId)?.phase === "warm";
  }

  /** How many sources the user's sync holds (listable sources the resolver gave at the last tick). */
  sourceCount(scope: Scope): number {
    return this.users.get(scopeKey(scope))?.sources.size ?? 0;
  }

  /**
   * `cardsSourceAware`: marks sources a lookup of the user's searched (or answered from the index). Returns those
   * marked for the first time, whose held items the caller may now read. O(ids), no I/O.
   */
  engage(scope: Scope, sourceIds: Iterable<string>): string[] {
    const u = this.users.get(scopeKey(scope));
    if (!u) return [];
    const fresh: string[] = [];
    for (const id of sourceIds) {
      const s = u.sources.get(id);
      if (!s) continue;
      // Most recently used last: past `MAX_USED`, the least recently used is used no longer (the review: a set that
      // only grew gave back the card savings over weeks).
      u.used.delete(id);
      u.used.add(id);
      if (s.engaged) continue;
      s.engaged = true;
      fresh.push(id);
      // `engagedDeep`: a cut copy of a source the user uses is read again, whole, from the top (`deepen`).
      if (this.o.engagedDeep && s.phase === "warm" && s.cut) s.deep = { cursor: undefined, lost: false };
    }
    while (u.used.size > MAX_USED) {
      const old = u.used.values().next().value as string;
      u.used.delete(old);
      const s = u.sources.get(old);
      if (s) {
        s.engaged = false;
        s.deep = null;
      }
    }
    return fresh;
  }

  /**
   * `unusedSweepMs` (D356): whether the source skipped a daily sweep for the longer one since its last complete sweep,
   * which is older than `sweepMs`, so a copy of its items older than that may hide a deletion the daily sweep would
   * have seen.
   * False for a source the sync does not hold or with the trial off. O(1), no I/O.
   */
  sweepLapsed(scope: Scope, sourceId: string, now = this.deps.now()): boolean {
    if (!((this.o.unusedSweepMs ?? 0) > 0)) return false;
    const s = this.users.get(scopeKey(scope))?.sources.get(sourceId);
    // Whether it is used now or not: a lookup that cites an item engages its source first, and the sweep that makes
    // due runs at a tick, after the delivery. Only a sweep the trial skipped counts: an idle user's daily sweep waits
    // for them as before (the 5-source days: counting those re-read 27 copies for nothing).
    return s !== undefined && s.phase === "warm" && s.skipped && now - s.sweptAt > this.o.sweepMs;
  }

  /**
   * `unusedSweepMs` (D356): whether the source's last complete sweep did not list this item (one miss; two drop it).
   * On the daily sweep the second miss comes a day later; on the longer one a week, so until a re-read or a listing
   * vouches for it the copy is in doubt. False with the trial off. O(1), no I/O.
   */
  sweepMissed(scope: Scope, sourceId: string, itemId: string): boolean {
    if (!((this.o.unusedSweepMs ?? 0) > 0)) return false;
    // Only a source whose re-read can confirm the item: for another, it would only be withheld (the review, D356).
    const s = this.users.get(scopeKey(scope))?.sources.get(sourceId);
    return s !== undefined && s.fetches && s.missed.has(itemId);
  }

  /** A re-read found the item at its source (`verifyDelivery`): no longer counted as missed by a sweep. O(1). */
  vouched(scope: Scope, sourceId: string, itemId: string): void {
    this.users.get(scopeKey(scope))?.sources.get(sourceId)?.missed.delete(itemId);
  }

  /**
   * `unusedSweepMs` (D356): a re-read of one of the source's unswept copies could not confirm it, so its sweep is due
   * at the next tick of an active user, whatever its interval. O(1), no I/O.
   */
  sweepSoon(scope: Scope, sourceId: string): void {
    const s = this.users.get(scopeKey(scope))?.sources.get(sourceId);
    if (s && s.phase === "warm") s.sweptAt = -Infinity;
  }

  /** Whether a lookup of the user's has searched the source (`engage`). False for one the sync does not hold. */
  engaged(scope: Scope, sourceId: string): boolean {
    return this.users.get(scopeKey(scope))?.sources.get(sourceId)?.engaged === true;
  }

  /** Whether the source is one the sync holds for the user (`u.sources`): cheap and current with `seen`. */
  has(scope: Scope, sourceId: string): boolean {
    return this.users.get(scopeKey(scope))?.sources.has(sourceId) ?? false;
  }

  /** Ids of the items synced from a source for the user, oldest synced first (a copy). */
  syncedIds(scope: Scope, sourceId: string): string[] {
    const s = this.users.get(scopeKey(scope))?.sources.get(sourceId);
    return s ? [...s.ids] : [];
  }

  /** `cardsSourceAware`: names the user's own requests named (folded by the caller). Bounded: the oldest named go. */
  notePeople(scope: Scope, names: Iterable<string>): void {
    const u = this.users.get(scopeKey(scope));
    if (!u) return;
    for (const n of names) {
      u.people.delete(n);
      u.people.add(n);
    }
    capOldest(u.people, MAX_PEOPLE);
  }

  /** The names `notePeople` holds for the user (live: read, do not keep). */
  peopleOf(scope: Scope): ReadonlySet<string> {
    return this.users.get(scopeKey(scope))?.people ?? EMPTY;
  }

  /**
   * `routeSketch` (D322): per source, log2(1 + the request's terms its sketch holds, each weighted by how few of the
   * user's sketched sources hold it: log(N / df) / log(N), so a term every source has counts nothing). Sources
   * matching no term are absent; undefined when fewer than two sources are sketched. No I/O; O(sources × terms).
   */
  sketchScores(scope: Scope, terms: readonly (readonly [number, number])[]): Map<string, number> | undefined {
    const u = this.users.get(scopeKey(scope));
    if (!u || terms.length === 0) return undefined;
    const sketched: SourceSync[] = [];
    for (const s of u.sources.values()) if (s.sketch) sketched.push(s);
    if (sketched.length < 2) return undefined;
    const hits = terms.map((t) => sketched.filter((s) => s.sketch!.has(t[0], t[1])));
    const logN = Math.log(sketched.length);
    const score = new Map<string, number>();
    for (const holders of hits) {
      if (holders.length === 0) continue;
      const w = Math.log(sketched.length / holders.length) / logN;
      if (w <= 0) continue;
      for (const s of holders) score.set(s.id, (score.get(s.id) ?? 0) + w);
    }
    if (score.size === 0) return undefined;
    for (const [id, x] of score) score.set(id, Math.log2(1 + x));
    return score;
  }

  /**
   * `sourceYieldEarn` (D600): the user's sources that hold one of `terms` which at most `maxHolders` (1 or 2) of
   * them hold: a word that rare says where to look, as a name does. Read from the user's `RareTerms`; no call. A
   * source the user no longer has is not named.
   */
  rareHolders(scope: Scope, terms: readonly (readonly [number, number])[], maxHolders: number): Set<string> {
    const out = new Set<string>();
    const u = this.users.get(scopeKey(scope));
    if (!u?.rare || maxHolders <= 0) return out;
    for (const t of terms) {
      for (const id of u.rare.holders(t[0], t[1], Math.min(maxHolders, 2))) if (u.sources.has(id)) out.add(id);
    }
    return out;
  }

  /** Users synced now. */
  get userCount(): number {
    return this.users.size;
  }

  /** Whether every source of the user has finished its backfill (the harness waits on it). */
  warm(scope: Scope): boolean {
    const u = this.users.get(scopeKey(scope));
    return !!u && u.sources.size > 0 && [...u.sources.values()].every((s) => s.phase === "warm");
  }

  /** Users of the tenant this sync keeps current (D326). */
  tenantUsers(tenantId: string): number {
    let n = 0;
    for (const u of this.users.values()) if (u.scope.tenantId === tenantId) n++;
    return n;
  }

  /**
   * One round of background work, for every synced user: drop the idle and those past the tenant's cap, then per
   * user backfill and sweeps, as each source's budget allows. Never runs twice at once, never throws.
   * Returns the listing calls it made.
   */
  async tick(): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    const before = this.stats.backgroundCalls;
    try {
      const now = this.deps.now();
      this.evict(now);
      // Users in parallel, `USERS_AT_ONCE` at a time: one user's slow connector must not hold up the rest.
      const queue = [...this.users.values()];
      const lane = async () => {
        for (let u = queue.shift(); u; u = queue.shift()) {
          if (u.gone) continue;
          // A user waiting for a kick turn is the kicks' to read: stepped here as well, users arriving together
          // would read past `KICKS_AT_ONCE` (a stopped kick waits for none, so the ticks have its user). A user
          // whose kick waits for its resume timer is stepped: the wait may be a failed source's long back-off,
          // and their other sources' work is the tick's.
          if (u.queued) continue;
          // A kicked step still running is this user's step: one more would read the same pages again.
          if (u.kicked) await u.kicked;
          else {
            // Noted for `kick`: a resume timer that fires meanwhile must not start a second step beside this one
            // (the review: the same page was listed twice). No await is added on this path.
            u.ticking = true;
            try {
              await this.step(u).catch(() => {});
            } finally {
              u.ticking = false;
            }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(USERS_AT_ONCE, queue.length) }, lane));
    } finally {
      this.ticking = false;
    }
    return this.stats.backgroundCalls - before;
  }

  /**
   * A lookup's on-demand poll (`syncOnDemand`): every warm source of the user that is not current is polled now,
   * at most `catchupPages` pages each before the lookup goes on (the rest is read in the background), within the
   * lookup's deadline (`signal`: the poll itself goes on past it, unless `stop` aborts). Returns the listing calls
   * this freshen made (not another lookup's, made meanwhile); the sources it brought current answer the lookup
   * locally. `tally.fresh` counts the items stored new or changed by its polls, and by any read it waited on
   * instead (a sweep, a catch-up, another lookup's poll: `SourceSync.busy` resolves to what that read stored), or
   * none for one it stopped waiting on (`signal`).
   */
  async freshen(
    scope: Scope,
    sources: Source[],
    signal: AbortSignal,
    tally?: { fresh: number },
    stop?: AbortSignal,
  ): Promise<number> {
    const u = this.users.get(scopeKey(scope));
    if (!u) return 0;
    const now = this.deps.now();
    const own = { fresh: 0, calls: 0 };
    await Promise.all(
      sources.map(async (source) => {
        const s = u.sources.get(source.id);
        if (s) this.notes(s, source);
        if (!s || s.phase !== "warm" || this.isCurrent(s, now) || !source.list) return;
        // Its last on-demand poll just ran out of time (D140): not current, so the lookup searches it live.
        if (now - s.demandGaveUpAt < (this.o.demandTimeoutMs ?? 0)) return;
        // Its listing failed twice running and is backing off (`failed`): every lookup listed it again regardless, a
        // billed call on top of the live search it makes anyway (audit A5). Not current, so searched live, as D127 has
        // it. After one failure it is polled as before: a listing that failed once is usually back, and one listing
        // costs less than the live search and probes it replaces (the funnel: 2.69 request calls a task either way,
        // 2.83 when one failure was enough to skip).
        if (s.failures >= 2 && now < s.retryAt) return;
        if (s.busy) {
          // A read already running (a sweep, a catch-up, or another lookup's poll): its answer, not a second call.
          own.fresh += await Promise.race([s.busy, aborted(signal).then(() => 0)]);
          return;
        }
        // The lookup stops waiting at its deadline; the listing does not stop with it (audit A5). Cut at the lookup's
        // deadline, a listing slower than it was billed by every lookup and never stored anything, so the source never
        // became current; it now finishes under the sync's own timeout, and the next lookup finds it current.
        // `stop` (the session ending) still cuts it: then nothing waits for it, and its calls are traced as made.
        const polling = this.run(s, () => this.poll(u, s, source, this.o.catchupPages, true, stop, own));
        const done = await Promise.race([polling.then(() => true), aborted(signal).then(() => false)]);
        // Ended with its session: the cut listing settles at once (as before), and its call is counted as made.
        if (!done && stop?.aborted) await polling;
        else if (!done) s.demandGaveUpAt = this.deps.now();
      }),
    );
    if (tally) tally.fresh += own.fresh;
    return own.calls;
  }

  // ── internals ──

  /**
   * `unusedSweepMs` (D356): a source the user does not use whose connector can fetch by ref is swept that often. One
   * without a fetch keeps the daily sweep: its copies could not be re-read before delivery.
   */
  private onLongSweep(s: SourceSync): boolean {
    return (this.o.unusedSweepMs ?? 0) > 0 && !s.engaged && s.fetches;
  }

  private isCurrent(s: SourceSync, now: number): boolean {
    if (s.phase !== "warm") return false;
    const age = now - s.polledAt;
    // A source that notifies changed only when it said so, or (a lost notification) after `pushMaxStaleMs`.
    if (s.notifies) return age <= (this.o.pushMaxStaleMs || this.o.maxStaleMs) && s.notices === s.noticesPolled;
    if (!(age <= this.o.maxStaleMs)) return false;
    const rate = s.alpha / s.beta; // items per hour
    return 1 - Math.exp((-rate * Math.max(0, age)) / HOUR) < this.o.staleChance;
  }

  /** Users idle past `dropMs`, and each tenant's least recently active past its cap, stop being synced. */
  private evict(now: number): void {
    const perTenant = new Map<string, UserSync[]>();
    for (const u of this.users.values()) {
      if (now - u.activeAt > this.o.dropMs) {
        this.drop(u);
        continue;
      }
      const list = perTenant.get(u.scope.tenantId) ?? [];
      list.push(u);
      perTenant.set(u.scope.tenantId, list);
    }
    for (const list of perTenant.values()) {
      if (list.length <= this.o.maxUsersPerTenant) continue;
      list.sort((a, b) => a.activeAt - b.activeAt);
      for (const u of list.slice(0, list.length - this.o.maxUsersPerTenant)) this.drop(u);
    }
  }

  /** Stops syncing a user and drops their synced items from the cache (retention, D57). */
  private drop(u: UserSync): void {
    u.gone = true;
    this.unkick(u);
    this.users.delete(u.key);
    for (const s of u.sources.values()) this.stats.deleted += this.deps.cache.dropSynced(u.scope, s.ids);
  }

  private async step(u: UserSync, kicked = false): Promise<void> {
    // A resolver that fails says nothing about which sources the user has: nothing is changed until it answers.
    const all = await this.deps.sources(u.scope).catch((): null => null);
    if (u.gone || all === null) return;
    u.resolvedOnce = true;
    const listable = all.filter((x) => typeof x.list === "function");
    for (const x of listable) {
      if (!u.sources.has(x.id)) u.sources.set(x.id, newSourceSync(x.id));
      this.notes(u.sources.get(x.id)!, x);
    }
    // A source the user no longer has (or that no longer lists) is not synced: its state and synced items go.
    const listed = new Set(listable.map((x) => x.id));
    const unlisted = dropUnlisted(u, listed);
    const byId = new Map(listable.map((x) => [x.id, x]));
    // D325: a frozen user is thawed in slices before a read that touches their items (the unlisted sources' drop, the
    // backfill), not all at once inside it. Only when a thaw is pending: one more await on every step would move when
    // pages land (the funnel's cards).
    const reads = unlisted.some((s) => s.ids.size > 0) || [...u.sources.values()].some((s) => s.phase === "backfill");
    let thawing = reads ? this.deps.cache.ready(u.scope) : null;
    if (thawing) await thawing;
    // Dropped even when the user went meanwhile: their sources' drop (`drop`) no longer holds these.
    for (const s of unlisted) this.stats.deleted += this.deps.cache.dropSynced(u.scope, s.ids);
    if (u.gone) return;
    await this.backfill(u, byId, kicked);
    if (this.o.engagedDeep) {
      await Promise.all(
        [...u.sources.values()].map(async (s) => {
          const source = byId.get(s.id);
          if (!source || !s.deep || s.busy || this.deps.now() < s.retryAt) return;
          await this.run(s, () => this.deepen(u, s, source));
        }),
      );
      if (!u.gone && this.total(u) > this.o.maxItems + this.o.pageSize && (await this.thawed(u))) {
        this.trim(u, this.deps.now());
      }
    }
    if ((this.o.restMs ?? 0) > 0) await this.restStep(u, byId);
    // `keepCut`: polls and sweeps add the sources' new items; half the cap past it, the oldest go, back to the cap,
    // before the cache's own synced cap would evict by sync order instead. Not sooner: trimming the backfill's last
    // pages back to the cap took evidence routing reads (`routeLocalHits`) and lost 2 of 96 hidden facts at 1,000
    // sources (a13-scale.md).
    if (this.o.keepCut && !u.gone && this.total(u) > this.o.maxItems * 1.5 && (await this.thawed(u))) {
      this.trim(u, this.deps.now());
    }
    const now = this.deps.now();
    const active = now - u.activeAt <= this.o.activeMs;
    if (!active) return;
    // `activePollMs`: an active user's sources whose last complete poll is older than the floor are polled in the
    // background, as a complete poll (read to the boundary, the change rate taught): a one-page read left the items
    // it stored as a false boundary for the next poll, which then marked the source current short of what changed
    // (D1131's review). Busy, backing off or out of budget: the next tick looks again.
    const floor = this.o.activePollMs ?? 0;
    if (floor > 0) {
      // A source that notifies (`push`) is current until it says it changed: no floor poll. Nor for one not marked
      // first-party or flat-rate (`callPriced` false): unknown counts as billed per call (D1133, fail safe), unless the
      // deployment opted in.
      const floorDue = (s: SourceSync, source: Source | undefined, share: number): source is Source =>
        source !== undefined &&
        !s.notifies &&
        s.phase === "warm" &&
        !s.busy &&
        now >= s.retryAt &&
        (source.callPriced === false || this.o.activePollPriced === true) &&
        now - s.polledAt >= share * floor * 2 ** s.floorLevel;
      // A poll stores into the cache: a frozen user is thawed first (`ready`, D325), as for a sweep. Once one source
      // is due, those past half their interval go in the same thaw, so a user's sources do not each thaw them in turn
      // (the review: users freeze warm after 2 minutes idle, D862, well inside `activeMs`).
      // `activePollCap` (D1747): the user's used sources (`engage`) are polled as without it; the others share an
      // allowance of `cap` a floor interval, refilled continuously: overdue ones first (no complete poll for
      // `OVERDUE_FLOORS` floors, so none starves), then the likeliest to have changed by their learned rate. An unused
      // source opens the floor's block (and its thaw, D325) only once half the allowance has refilled: a batch a thaw,
      // not one poll every few minutes (the review: 1,401 thaws in 72 h against main's 36).
      const cap = this.o.activePollCap ?? 0;
      if (cap > 0) {
        const since = now - (u.floorRefilledAt ?? now);
        u.floorAllowance = Math.min(cap, (u.floorAllowance ?? cap) + (cap * since) / floor);
        u.floorRefilledAt = now;
      }
      const opens = (s: SourceSync) =>
        floorDue(s, byId.get(s.id), 1) && (cap === 0 || s.engaged || (u.floorAllowance ?? 0) >= Math.max(1, cap / 2));
      if ([...u.sources.values()].some(opens)) {
        await this.deps.cache.ready(u.scope);
        if (u.gone) return;
        let due = [...u.sources.values()].filter((s) => floorDue(s, byId.get(s.id), 0.5));
        if (cap > 0) {
          const allowance = Math.floor(u.floorAllowance ?? 0);
          const unused = due.filter((s) => !s.engaged);
          if (unused.length > allowance) {
            const overdue = (s: SourceSync) => (now - s.polledAt >= OVERDUE_FLOORS * floor ? 1 : 0);
            const chance = new Map(unused.map((s) => [s, changeChance(s, now) + overdue(s)] as const));
            const taken = new Set(unused.sort((a, b) => chance.get(b)! - chance.get(a)!).slice(0, allowance));
            due = due.filter((s) => s.engaged || taken.has(s));
          }
          u.floorAllowance = Math.max(0, (u.floorAllowance ?? 0) - due.filter((s) => !s.engaged).length);
        }
        await Promise.all(
          due.map(async (s) => {
            const source = byId.get(s.id)!;
            const [polledAt, stored] = [s.polledAt, s.storedCount];
            await this.run(s, () => this.poll(u, s, source, MAX_POLL_PAGES, false));
            // `activePollBackoff`: a complete floor poll that brought nothing new waits twice as long next time.
            if (this.o.activePollBackoff && s.polledAt > polledAt && s.storedCount === stored) {
              s.floorLevel = Math.min(s.floorLevel + 1, FLOOR_BACKOFF_LEVELS);
            }
          }),
        );
        if (u.gone) return;
      }
    }
    // A sweep reads the cache: a frozen user is thawed first (`ready`, D325).
    const long = (s: SourceSync) => (this.onLongSweep(s) ? Math.max(this.o.unusedSweepMs!, this.o.sweepMs) : 0);
    const longDue = (s: SourceSync) => now - s.sweptAt >= (long(s) || this.o.sweepMs);
    const due = (s: SourceSync) =>
      s.phase === "warm" && (s.sweep !== null || now - s.sweptAt >= this.o.sweepMs || longDue(s));
    thawing = [...u.sources.values()].some(due) ? this.deps.cache.ready(u.scope) : null;
    if (thawing) await thawing;
    if (u.gone) return;
    await Promise.all(
      [...u.sources.values()].map(async (s) => {
        const source = byId.get(s.id);
        // A notifying source is not swept on a schedule — its notices are its currency — but a sweep one of them
        // armed runs: the notice names no items, and only the walk reconciles a move or a deletion (D2187).
        // A notifying source is not swept on a schedule — its notices are its currency — but a sweep one of them
        // armed runs: the notice names no items, and only the walk reconciles a move or a deletion (D2187).
        if (!source || (s.notifies && s.sweep === null) || s.phase !== "warm" || s.busy || now < s.retryAt) return;
        if (s.sweep !== null || longDue(s)) await this.run(s, () => this.sweep(u, s, source));
        else if (now - s.sweptAt >= this.o.sweepMs) s.skipped = true;
      }),
    );
  }

  private async readBackfillPage(
    u: UserSync,
    next: SourceSync,
    source: Source,
  ): Promise<Awaited<ReturnType<SourceFanout["list"]>> | undefined> {
    let page: Awaited<ReturnType<SourceFanout["list"]>> | undefined;
    next.noticesBackfill = next.notices;
    await this.run(next, async () => {
      const readMark = this.marks;
      page = await this.list("backfill", source, u.scope, next.cursor, this.o.pageSize, {
        timeoutMs: this.o.backfillTimeoutMs ?? this.o.timeoutMs,
        reserve: SERVING_HEADROOM,
        tier: next.cursor === undefined ? FIRST_PAGE_TIER : DEEPER_TIER,
      });
      // Stored within the read, so what it stored is the read's (`SourceSync.reading`).
      if (typeof page !== "string" && !u.gone)
        await this.store(u, next, page.items, readMark, undefined, this.o.keepCut);
    });
    return page;
  }

  /**
   * D2303: whether the backfill's read has passed the recency horizon — the initial walk warms there, a fresh
   * user's copy of their recent mail whole in minutes and depth growing lazily behind (`rest`), instead of the deep
   * walk's hours of quota flood holding first value back. The cursor stays where the walk stopped; the copy is
   * honestly `cut` (warmUp).
   */
  private horizonCut(s: SourceSync): boolean {
    return (
      (this.o.backfillHorizonMs ?? 0) > 0 &&
      Number.isFinite(s.frontier) &&
      s.frontier < this.deps.now() - this.o.backfillHorizonMs!
    );
  }

  private recordBackfillPage(
    u: UserSync,
    next: SourceSync,
    page: Awaited<ReturnType<SourceFanout["list"]>> | undefined,
  ): "missing" | "failed" | "ok" {
    if (page === undefined) return "missing";
    if (typeof page === "string") {
      if (page !== "limited" && page !== "busy") this.stats.backgroundCalls++;
      this.failed(next, page);
      return "failed";
    }
    this.stats.backgroundCalls++;
    this.stats.backgroundItems += page.items.length;
    next.failures = 0;
    const depth = pageDepth(page);
    if (depth !== undefined) next.frontier = Math.min(next.frontier, depth);
    if (page.coveredTo === undefined && page.items.length > 0 && page.items.every((it) => it.updatedAt === undefined)) {
      next.frontier = -Infinity;
    }
    next.cursor = page.next ?? undefined;
    if (page.next === null || page.items.length === 0) {
      next.exhausted = true;
      this.warmUp(u, next, this.deps.now());
    } else if (this.horizonCut(next)) {
      // The lazy pace counts from the cut, or the continuation's first page would read in the same step as the
      // backfill's last — the flood the horizon exists to end, continued one tick later.
      next.restAt = this.deps.now();
      this.warmUp(u, next, this.deps.now());
    }
    return "ok";
  }

  /**
   * The backfill: pages read newest first, always from the source whose next page holds the newest items not yet
   * read (the smallest `frontier` gap), until the user's `maxItems` or every listing is read. A source whose budget
   * or guards say wait is left for the next tick, as is the rest once any call fails.
   */
  private async backfill(u: UserSync, byId: Map<string, Source>, kicked = false): Promise<void> {
    // `syncKick`: a kicked step's backfill reads as a pool (`backfillPool`); a tick's reads batches.
    if (kicked && (this.o.kickLanes ?? 0) > 0) return this.backfillPool(u, byId, this.o.kickLanes!);
    const lanes = Math.max(1, Math.floor(this.o.backfillLanes ?? 1));
    for (;;) {
      if (u.gone) return;
      const now = this.deps.now();
      const filling = [...u.sources.values()].filter((s) => s.phase === "backfill");
      if (filling.length === 0) return;
      // Over the cap by more than a page, the oldest synced go. Between trims, `cutAt` (the last trim's cut)
      // still ends a source whose unread items are all older than it: they are what the next trim drops.
      if (this.total(u) > this.o.maxItems + this.o.pageSize) this.trim(u, now);
      if (u.cutAt > -Infinity) {
        for (const s of filling) if (s.frontier <= u.cutAt) this.warmUp(u, s, now);
        if (filling.every((s) => s.phase === "warm")) return;
      }
      const ready = filling.filter((s) => s.phase === "backfill" && now >= s.retryAt && !s.busy);
      // The newest unread page first: the source whose read items reach least far back. With lanes, the next
      // `lanes` such sources at once; the first that has no source or must wait for its budget ends the batch, as it
      // ends the one-lane backfill.
      ready.sort((a, b) => b.frontier - a.frontier);
      const batch: { next: SourceSync; source: Source }[] = [];
      for (const next of ready) {
        if (batch.length >= lanes) break;
        const source = byId.get(next.id);
        if (!source) break;
        const wait = this.budget.take(budgetKey(u, next));
        if (wait > 0) {
          u.budgetWaitMs = wait; // `kick` resumes the backfill then.
          break;
        }
        batch.push({ next, source });
      }
      if (batch.length === 0) return;
      const pages = await Promise.all(batch.map(async ({ next, source }) => this.readBackfillPage(u, next, source)));
      let stop = false;
      for (let k = 0; k < batch.length; k++) {
        const next = batch[k]!.next;
        const page = pages[k];
        if (u.gone) return;
        // The lane's read did not run or threw: nothing to record; the others' pages were stored and are recorded.
        if (this.recordBackfillPage(u, next, page) !== "ok") stop = true;
      }
      if (stop) return;
    }
  }

  /**
   * `syncKick` (D751): a kicked user's backfill as a pool of `lanes` reads. `backfill` reads a batch of sources and
   * waits for the slowest of them before the next (a batch of 8 at market latency takes about 0.9 s: 9 pages a
   * second, two minutes for a user with 1,000 sources); here a lane takes the next source as soon as it is free.
   * Still newest unread page first, the same pages, the same budget and guards. What differs: a source that must
   * wait for its budget, or whose page failed or was refused, is left for the resume (`kick`) and the others go on,
   * where `backfill` ends its pass; the trim runs once per page landed.
   */
  private async backfillPool(u: UserSync, byId: Map<string, Source>, lanes: number): Promise<void> {
    const flying = new Map<SourceSync, Promise<void>>();
    // Sources not to read again in this pass: a failed page, or one a guard refused (it has no back-off to wait for).
    const left = new Set<SourceSync>();
    const read = async (next: SourceSync, source: Source): Promise<void> => {
      const page = await this.readBackfillPage(u, next, source);
      flying.delete(next);
      if (u.gone) return;
      if (this.recordBackfillPage(u, next, page) !== "ok") left.add(next);
    };
    for (;;) {
      if (u.gone) break;
      const now = this.deps.now();
      const filling = [...u.sources.values()].filter((s) => s.phase === "backfill");
      if (filling.length === 0) break;
      if (this.total(u) > this.o.maxItems + this.o.pageSize) this.trim(u, now);
      // Between trims, `cutAt` still ends a source whose unread items are all older than the last cut. A source
      // whose page is on the wire is warmed, or not, when it lands.
      if (u.cutAt > -Infinity)
        for (const s of filling) if (s.frontier <= u.cutAt && !flying.has(s)) this.warmUp(u, s, now);
      const ready = filling.filter(
        (s) => s.phase === "backfill" && now >= s.retryAt && !s.busy && !flying.has(s) && !left.has(s),
      );
      ready.sort((a, b) => b.frontier - a.frontier);
      for (const next of ready) {
        if (flying.size >= lanes) break;
        const source = byId.get(next.id);
        if (!source) continue;
        const wait = this.budget.take(budgetKey(u, next));
        if (wait > 0) {
          // `kick` resumes then. Not put in `left`: a refused `take` spends nothing, and asking again as a later
          // page lands only reads the wait anew.
          u.budgetWaitMs = u.budgetWaitMs ? Math.min(u.budgetWaitMs, wait) : wait;
          continue;
        }
        flying.set(
          next,
          read(next, source).catch(() => {
            flying.delete(next);
            left.add(next);
          }),
        );
      }
      if (flying.size === 0) break;
      await Promise.race(flying.values());
    }
    await Promise.all(flying.values());
  }

  /**
   * The oldest `updatedAt` among the items synced from `s`; -Infinity (read as before, to the user's cap) when one has
   * none (it cannot be placed in the listing) or when none is synced: an empty or trimmed source's new items reach
   * the background only through this sweep (the review: Infinity there stored nothing and marked the source current).
   */
  private oldestSynced(u: UserSync, s: SourceSync): number {
    if (s.ids.size === 0) return -Infinity;
    const now = this.deps.now();
    let oldest = Infinity;
    for (const id of s.ids) {
      const at = this.deps.cache.get(u.scope, id, now)?.updatedAt;
      if (at === undefined) return -Infinity;
      if (at < oldest) oldest = at;
    }
    return oldest;
  }

  /**
   * D325: before a trim reads a user's items, a frozen user is thawed in slices (`ItemCache.ready`), not at once inside
   * the read. No await when nothing is frozen or queued. False when the user stopped being synced meanwhile.
   */
  private async thawed(u: UserSync): Promise<boolean> {
    const thawing = this.deps.cache.ready(u.scope);
    if (thawing) await thawing;
    return !u.gone;
  }

  private total(u: UserSync): number {
    let n = 0;
    for (const s of u.sources.values()) n += s.ids.size;
    return n;
  }

  /**
   * Keeps `maxItems` synced items across sources, newest first within each reserve. `keepRules` reserves at most
   * a quarter for reader-gate constraints; `engagedDeep` reserves at most half for used sources. Returns the oldest
   * item kept by recency: the backfill's cut. Pages are read whole, so the merge is exact only after this trim.
   */
  /**
   * Whether the trim's boundary binds what the sync keeps now (D2316): the cut is the cap's artifact — it records
   * that depth past it was dropped for want of room — so it governs only while the copy is at the cap. Once the
   * copy has room again — the cap raised, the source shrunk — the walk's depth is kept, not dropped, and both the
   * lazy continuation and the store gate read the room, not the stale boundary.
   */
  private cutBinds(u: UserSync): boolean {
    return this.total(u) >= this.o.maxItems;
  }

  private trim(u: UserSync, now: number): number {
    const all: { id: string; at: number; s: SourceSync }[] = [];
    const at = this.deps.cache.updatedAtReader(u.scope, now);
    for (const s of u.sources.values()) {
      for (const id of s.ids) all.push({ id, at: at(id) ?? -Infinity, s });
    }
    all.sort((a, b) => b.at - a.at);
    // `engagedDeep`: the newest items of sources the user's lookups use, up to half the cap in all, are kept before any
    // other's; the rest compete by recency. A bound, or two large used mailboxes filled the whole cap and no other
    // source's new item could be stored again (the review: `cutAt` went to Infinity).
    const kept: typeof all = [];
    const rules = this.o.keepRules ? Math.floor(this.o.maxItems / 4) : 0;
    const ordinary: typeof all = rules > 0 ? [] : all;
    if (rules > 0) {
      for (const x of all) {
        const item = kept.length < rules ? this.deps.cache.get(u.scope, x.id, now) : undefined;
        if (item && gateOf(item, false)) kept.push(x);
        else ordinary.push(x);
      }
    }
    const rest: typeof all = [];
    if (this.o.engagedDeep) {
      let used = 0;
      const share = Math.floor(this.o.maxItems / 2);
      for (const x of ordinary) {
        if (x.s.engaged && used < share) {
          kept.push(x);
          used++;
        } else rest.push(x);
      }
    } else rest.push(...ordinary);
    const room = Math.max(0, this.o.maxItems - kept.length);
    const gone = rest.slice(room);
    for (const g of gone) {
      g.s.ids.delete(g.id);
      g.s.held.delete(g.id);
      g.s.cut = true;
      if (g.s.deep) g.s.deep.lost = true;
    }
    this.deps.cache.dropSynced(
      u.scope,
      gone.map((g) => g.id),
    );
    // At least a quarter of the cap competes by recency, even with both reserves full.
    const oldest = room > 0 ? (rest[Math.min(rest.length, room) - 1]?.at ?? -Infinity) : -Infinity;
    u.cutAt = all.length >= this.o.maxItems ? oldest : -Infinity;
    return oldest;
  }

  /**
   * A source's backfill is done: it is warm, polled as of now, and its change rate's prior is how many of what it
   * listed changed in the last week (per hour), or one an hour when its items carry no time.
   */
  private warmUp(u: UserSync, s: SourceSync, now: number): void {
    if (s.phase === "warm") return;
    s.phase = "warm";
    // The backfill's pages are in: a quiet source's sketch shrinks to what its terms need.
    s.sketch?.fold();
    // Done before its listing ended: the rest was older than the user's cut, and is not held.
    if (!s.exhausted) s.cut = true;
    // `engagedDeep`: a source a lookup used while its backfill ran is read whole now (`engage` saw it cold).
    if (this.o.engagedDeep && s.engaged && s.cut && !s.deep) s.deep = { cursor: undefined, lost: false };
    s.polledAt = now;
    // Notifications that came before the backfill's last page began are read by it; later ones are not.
    s.noticesPolled = s.noticesBackfill;
    s.sweptAt = now;
    let recent = 0;
    let timed = 0;
    const updatedAt = this.deps.cache.updatedAtReader(u.scope, now);
    for (const id of s.ids) {
      const at = updatedAt(id);
      if (at === undefined) continue;
      timed++;
      if (at <= now && at > now - PRIOR_HOURS * HOUR) recent++;
    }
    // What the backfill read reaches back to `frontier`: a source cut off by the cap was read over less than a week.
    const span = Math.min(PRIOR_HOURS, Math.max(1, (now - s.frontier) / HOUR));
    if (timed > 0) {
      s.alpha = 1 + recent;
      s.beta = 1 + (s.exhausted ? PRIOR_HOURS : span);
    }
  }

  /**
   * An incremental poll: the listing read newest first until a page holds an item already synced and unchanged (what
   * follows is older, and was read before), the listing ends, or `maxPages`. A complete poll marks the source polled
   * and teaches its change rate. Pages past `maxPages` (a long catch-up) are read in the background, and the source
   * stays stale until they are.
   */
  private async poll(
    u: UserSync,
    s: SourceSync,
    source: Source,
    maxPages: number,
    demand: boolean,
    signal?: AbortSignal,
    tally?: { fresh: number; calls: number },
    resume?: PollResume,
  ): Promise<void> {
    // A background continuation of a lookup's poll goes on from where that poll stopped, as one poll: from the top,
    // its first page held what the lookup had just stored, read as the boundary, and the source was marked current
    // with the pages past the cap never read (audit A5).
    const started = resume?.started ?? this.deps.now();
    const notices = resume?.notices ?? s.notices;
    const pushSeq = resume?.pushSeq ?? s.pushSeq;
    let cursor: string | undefined = resume?.cursor;
    let changed = resume?.changed ?? 0;
    // `pollPageSize`: the first page is sized to what changed, not to the backfill's page; each page after it tops the
    // items asked up to the next multiple of `pageSize` (5, then 95, then 100). So a poll lists no more items than
    // `maxPages` full pages would, catches up as far before the lookup goes on, and makes at most one more call.
    const adaptive = (this.o.pollPageSize ?? 0) > 0;
    const itemCap = maxPages * this.o.pageSize;
    const first = adaptive && !resume ? Math.min(this.firstPage(s, started), itemCap) : this.o.pageSize;
    let asked = 0;
    // A lookup's poll that stops because the lookup ran out of time (or ended): no evidence against the source, but
    // the next lookup within `demandTimeoutMs` searches it live rather than wait on its listing again (D140).
    const gaveUp = () => {
      if (demand) s.demandGaveUpAt = this.deps.now();
    };
    // What this poll stored new or changed: if it stops before it completes (the call budget, a failed page, the
    // lookup giving up), those items are not a boundary for the next poll, which would otherwise stop at them and mark
    // the source current with the pages past them never read (D1131's second review). Pushed marks do that, and the
    // next complete poll clears them (`polled`).
    const storedHere = new Set<string>();
    let complete = false;
    try {
      for (let p = 0; adaptive ? asked < itemCap && p <= maxPages : p < maxPages; p++) {
        if (u.gone) return;
        if (signal?.aborted) return gaveUp();
        if (this.budget.take(budgetKey(u, s)) > 0) return;
        const topUp = this.o.pageSize - (asked % this.o.pageSize);
        let limit: number;
        if (!adaptive) limit = this.o.pageSize;
        else if (p === 0) limit = first;
        else limit = Math.min(topUp, itemCap - asked);
        asked += limit;
        const readMark = this.marks;
        // A lookup's tally counts the call when it is sent: the lookup may stop waiting before it answers (D283), and
        // its trace must still hold the call the connector received (the review). A guard's skip, no call, is taken
        // back.
        if (tally) tally.calls++;
        const page = await this.list(demand ? "demand" : "poll", source, u.scope, cursor, limit, {
          timeoutMs: this.o.timeoutMs,
          signal,
          reserve: demand ? 0 : SERVING_HEADROOM,
          tier: POLL_TIER,
        });
        if (u.gone) return;
        if (typeof page === "string") {
          if (page !== "limited" && page !== "busy") this.count(demand);
          else if (tally) tally.calls--;
          // The lookup gave up (its deadline, the session ending): no evidence against the source, no back-off.
          if (signal?.aborted) return gaveUp();
          this.failed(s, page);
          return;
        }
        this.count(demand);
        if (demand) this.stats.demandItems += page.items.length;
        else this.stats.backgroundItems += page.items.length;
        s.failures = 0;
        const stored = new Set<string>();
        const fresh = await this.store(u, s, page.items, readMark, stored, this.o.keepCut && !demand);
        for (const id of stored) storedHere.add(id);
        changed += fresh;
        if (tally) tally.fresh += fresh;
        // The listing has reached what was synced before: an item held unchanged that a notification did not bring.
        // An item `keepCut` refused (older than the user's cut) counts too: listings run newest first, so what follows
        // is older still, and the poll is done.
        const boundary = page.items.some((it) => !stored.has(it.id) && !s.pushed.has(it.id));
        if (boundary || page.next === null || page.items.length === 0) {
          complete = true;
          this.polled(s, started, changed, notices, pushSeq);
          return;
        }
        cursor = page.next;
      }
      // Not caught up in `maxPages`: a lookup goes on with the source stale; the rest is read in the background.
      if (demand && !u.gone) {
        const from: PollResume = { cursor, changed, started, notices, pushSeq };
        void Promise.resolve().then(() =>
          this.run(s, () => this.poll(u, s, source, MAX_POLL_PAGES, false, undefined, undefined, from)),
        );
      }
    } finally {
      if (!complete && !u.gone && storedHere.size > 0) {
        for (const id of storedHere) {
          reinsert(s.pushed, id, ++s.pushSeq);
        }
        capOldest(s.pushed, MAX_PUSHED);
      }
    }
  }

  /**
   * A poll's first page under `pollPageSize`: twice the changes the source's rate posterior expects since its last
   * poll (room for a rate that has risen), at least `pollPageSize`, at most `pageSize`.
   */
  private firstPage(s: SourceSync, startedAt: number): number {
    const hours = Math.max(0, (startedAt - s.polledAt) / HOUR);
    const expected = Math.ceil((2 * s.alpha * hours) / s.beta);
    const floor = Math.min(this.o.pollPageSize ?? 0, this.o.pageSize);
    return Number.isFinite(expected) ? Math.min(this.o.pageSize, Math.max(floor, expected)) : this.o.pageSize;
  }

  /**
   * A complete poll: the change-rate posterior learns `changed` items over the hours since the last poll, and the
   * notifications received before it began (`notices`) are read.
   */
  private polled(s: SourceSync, startedAt: number, changed: number, notices: number, pushSeq: number): void {
    s.noticesPolled = notices;
    // Items pushed before the poll began are listed now, or lie past where it stopped: no longer a false boundary.
    for (const [id, seq] of s.pushed) if (seq <= pushSeq) s.pushed.delete(id);
    const hours = Math.max(0, (startedAt - s.polledAt) / HOUR);
    if (Number.isFinite(hours)) {
      s.alpha += changed;
      s.beta += hours;
      if (s.beta > RATE_MEMORY_HOURS) {
        const k = RATE_MEMORY_HOURS / s.beta;
        s.alpha = Math.max(0.5, s.alpha * k);
        s.beta = RATE_MEMORY_HOURS;
      }
    }
    s.polledAt = startedAt;
  }

  /**
   * `engagedDeep`: up to two pages of an engaged source's listing from the top, stored as the backfill stores (past
   * the user's cut: the trim then keeps them first). The listing read to its end with every item held makes the copy
   * whole again (D264); one past half the user's `maxItems` stops, and the copy stays cut (searched live, as before).
   */
  /**
   * The source's rest interval (D2332, room in D2333): the extraction queue's depth and room are the pace's
   * governor — the connector already paces its own quota inside the page, so a clear pipeline with room for the page
   * takes it after a tenth of the interval, and only a backed-up queue (two pages deep or more) or one the page
   * would overflow waits the whole of it. Measured on the real box: the fixed five-minute ceiling read six items a
   * minute where the source's own pacing sustained ninety-five, depth growth of days for no protecting reason; the
   * extraction flood the interval exists to prevent is the queue's length and bound, not the page's rate.
   */
  private restIntervalMs(u: UserSync): number {
    const backlog = this.deps.extractionBacklog?.(u.scope) ?? 0;
    // A page read faster than the queue can hold it drops the items' extractions, and a later listing never
    // requeues an unchanged item. With no extraction wired there is nothing to protect, so room is the page's.
    const room = this.deps.extractionRoom?.(u.scope) ?? this.o.pageSize;
    const full = this.o.restMs!;
    const fast = backlog < this.o.pageSize * 2 && room >= this.o.pageSize;
    return fast ? Math.max(1, Math.floor(full / 10)) : full;
  }

  /** The continuation's tick: every resting source due under the drip's pace reads one page, lanes abreast. */
  private async restStep(u: UserSync, byId: Map<string, Source>): Promise<void> {
    const now = this.deps.now();
    const interval = this.restIntervalMs(u);
    const due = [...u.sources.values()].filter(
      (s) =>
        s.phase === "warm" &&
        !s.exhausted &&
        !s.busy &&
        s.cursor !== undefined &&
        now - s.restAt >= interval &&
        now >= s.retryAt &&
        byId.has(s.id) &&
        // Depth the cap's trim would drop anyway is never walked: the continuation ends where the cut begins.
        !(u.cutAt > -Infinity && s.frontier <= u.cutAt && this.cutBinds(u)),
    );
    for (const s of due) s.restAt = now;
    await Promise.all(due.map((s) => this.run(s, () => this.rest(u, s, byId.get(s.id)!))));
  }

  /**
   * The lazy depth continuation (D2303): one page of a warm source the horizon's backfill cut, resuming where the
   * walk stopped — the drip that grows a fresh user's depth in idle time instead of the initial flood. The walk
   * ends at the listing's end (the copy whole if no trim meanwhile lost any of it), or unstarted where the pages
   * reach items the cap's trim would drop anyway.
   */
  private async rest(u: UserSync, s: SourceSync, source: Source): Promise<void> {
    if (this.budget.take(budgetKey(u, s)) > 0) return;
    const readMark = this.marks;
    const page = await this.list("backfill", source, u.scope, s.cursor, this.o.pageSize, {
      timeoutMs: this.o.backfillTimeoutMs ?? this.o.timeoutMs,
      reserve: SERVING_HEADROOM,
      tier: DEEPER_TIER,
    });
    if (u.gone) return;
    if (typeof page === "string") {
      this.restFailed(s, page);
      return;
    }
    this.stats.backgroundCalls++;
    this.stats.backgroundItems += page.items.length;
    s.failures = 0;
    await this.store(u, s, page.items, readMark, undefined, this.o.keepCut);
    const restDepth = pageDepth(page);
    if (restDepth !== undefined) s.frontier = Math.min(s.frontier, restDepth);
    s.cursor = page.next ?? undefined;
    if (page.next !== null && page.items.length > 0) return;
    s.exhausted = true;
    s.cut = s.restLost;
  }

  /** The continuation read's failure tail: the back-off every background read shares. */
  private restFailed(s: SourceSync, page: string): void {
    if (page !== "limited" && page !== "busy") this.stats.backgroundCalls++;
    this.failed(s, page);
  }

  private async deepen(u: UserSync, s: SourceSync, source: Source): Promise<void> {
    const deep = s.deep;
    if (!deep) return;
    for (let p = 0; p < 2; p++) {
      if (u.gone || s.deep !== deep) return;
      if (this.budget.take(budgetKey(u, s)) > 0) return;
      const readMark = this.marks;
      const page = await this.list("backfill", source, u.scope, deep.cursor, this.o.pageSize, {
        timeoutMs: this.o.timeoutMs,
        reserve: SERVING_HEADROOM,
        tier: deep.cursor === undefined ? FIRST_PAGE_TIER : DEEPER_TIER,
      });
      if (u.gone) return;
      if (typeof page === "string") {
        if (page !== "limited" && page !== "busy") this.stats.backgroundCalls++;
        this.failed(s, page);
        return;
      }
      this.stats.backgroundCalls++;
      this.stats.backgroundItems += page.items.length;
      s.failures = 0;
      await this.store(u, s, page.items, readMark, undefined, this.o.keepCut);
      if (page.next === null || page.items.length === 0) {
        s.deep = null;
        s.exhausted = true;
        // Whole if no trim let any of it go meanwhile; `complete` still checks every id is held in the cache.
        s.cut = deep.lost;
        return;
      }
      if (s.ids.size >= this.o.maxItems / 2) {
        s.deep = null;
        return;
      }
      deep.cursor = page.next;
    }
  }

  /**
   * A sweep: the whole listing re-read (up to `maxItems`), page by page across ticks as the budget allows; when it
   * ends, every item synced from the source that it did not list is dropped (delete propagation). A sweep that fails
   * is abandoned and nothing is dropped.
   */
  private async sweep(u: UserSync, s: SourceSync, source: Source): Promise<void> {
    const started = this.deps.now();
    const notices = s.notices;
    const pushSeq = s.pushSeq;
    s.sweep ??= { cursor: undefined, seen: new Set() };
    const sw = s.sweep;
    // How far back this source's synced items reach: the sweep reads that far, not the user's whole cap (`maxItems`
    // is across sources; a quiet source was paged to 3,000 items a day and its synced set grew past the backfill's
    // cut, audit A5). Listings run newest first; a source with an undated item is read as before.
    const cut = this.oldestSynced(u, s);
    for (let p = 0; p < MAX_POLL_PAGES; p++) {
      if (u.gone) return;
      if (this.budget.take(budgetKey(u, s)) > 0) return;
      const readMark = this.marks;
      const page = await this.list("sweep", source, u.scope, sw.cursor, this.o.pageSize, {
        timeoutMs: this.o.timeoutMs,
        reserve: SERVING_HEADROOM,
        tier: SWEEP_TIER,
      });
      if (u.gone) return;
      if (typeof page === "string") {
        if (page !== "limited" && page !== "busy") this.stats.backgroundCalls++;
        this.failed(s, page);
        if (page !== "limited" && page !== "busy") s.sweep = null;
        return;
      }
      this.stats.backgroundCalls++;
      this.stats.backgroundItems += page.items.length;
      const first = sw.seen.size === 0;
      const older = (it: ContextItem) => it.updatedAt !== undefined && it.updatedAt < cut;
      const fresh = await this.store(
        u,
        s,
        page.items.filter((it) => !older(it)),
        readMark,
        undefined,
        this.o.keepCut,
      );
      for (const it of page.items) sw.seen.add(it.id);
      // The sweep's first page is the newest: it is also a poll.
      if (first) this.polled(s, started, fresh, notices, pushSeq);
      // `keepCut`: every id held for the source is listed: what follows is older than all of it, and not held.
      const all = this.o.keepCut === true && seenAll(s.ids, sw.seen);
      const full = sw.seen.size >= this.o.maxItems || page.items.some(older) || all;
      if (page.next === null || page.items.length === 0 || full) {
        // Missed by this sweep and the one before: gone. Missed by this one only: perhaps skipped (an offset listing
        // shifted, a short page ended the listing early), so kept and checked again by the next sweep.
        const missed = [...s.ids].filter((id) => !sw.seen.has(id));
        const gone = missed.filter((id) => s.missed.has(id));
        s.missed = new Set(missed.filter((id) => !s.missed.has(id)));
        for (const id of gone) {
          s.ids.delete(id);
          s.held.delete(id);
        }
        this.stats.deleted += this.deps.cache.dropSynced(u.scope, gone);
        // A notice that arrived while this sweep walked is not served by its result: a same-date rename past the
        // walk's position leaves the old path in `seen` (no miss, no second pass) and the new one never listed
        // (the review). The sweep is armed again — the notice's own reconciliation, a walk behind it.
        const renewed = s.notices !== notices;
        // Gone is a two-pass verdict against a listing shifting under the walk — but a notifying source is never
        // swept on a schedule, so the confirming pass would never come (a deletion would reconcile only when some
        // later change happened to notice). One fresh pass is armed with it; it converges, because the pass either
        // sees the item again or drops it, and an item genuinely present never misses twice in a row.
        s.sweep = s.notifies && (s.missed.size > 0 || renewed) ? { cursor: undefined, seen: new Set() } : null;
        s.sweptAt = this.deps.now();
        s.skipped = false;
        return;
      }
      sw.cursor = page.next;
    }
  }

  /**
   * Stores a page's (redacted) items as synced, read under `readMark` (`mark` when its call began); returns how many
   * were new or changed (their ids into `changedIds`). Runs in slices of at most ~`STORE_SLICE_MS` CPU
   * (`storeSliceMs`): the loop turn between slices lets a warm user's request in, where one page's sketch and `put`
   * ran 10-15 ms contiguous before. `changedIds`, `readMark`, the page's `stamp` and the per-item bookkeeping are
   * kept whole across slices.
   */
  private async store(
    u: UserSync,
    s: SourceSync,
    items: ContextItem[],
    readMark: number,
    changedIds?: Set<string>,
    keepCut = false,
    snippets = true,
  ): Promise<number> {
    // The same user object and source state: work for a user forgotten and back since must not land.
    const stale = () => u.gone || this.users.get(u.key) !== u || u.sources.get(s.id) !== s;
    if (stale() || items.length === 0) return 0;
    // A whole `store` was atomic before slicing: it never interleaved another store's items between its own. Keep
    // that by queueing stores of one source in call order: each waits for the one before it (which yields between
    // its slices), so an older page's words never land past a newer store's copy.
    const before = u.storeTail;
    let release!: () => void;
    u.storeTail = new Promise<void>((resolve) => (release = resolve));
    this.stores++;
    try {
      await before;
      if (stale()) return 0;
      // S1-P2: each source's first stored page is a first value — measured from the user's first event, so the
      // histogram sees a source that lands late (the §8 SLO reads "the first page of every source", not the first
      // of any one). `polledAt` cannot mark it: it moves only when a whole first pass ends (`warmUp`).
      if (s.firstPageAt === undefined) {
        s.firstPageAt = this.deps.now();
        const secs = Math.max(0, (s.firstPageAt - u.trackedAt) / 1_000);
        for (let i = 0; i < FIRST_VALUE_LE.length; i++) {
          if (secs <= FIRST_VALUE_LE[i]!) this.stats.firstPageSeconds[i]!++;
        }
        this.stats.firstPageCount++;
        this.stats.firstPageSumSeconds += secs;
      }
      return await this.storeHeld(u, s, items, readMark, changedIds, keepCut, snippets, stale);
    } finally {
      release();
      if (--this.stores === 0) this.wakeIdle();
    }
  }

  /** `store` after its turn came: the sketching, filtering and `put` pass, sliced on the CPU budget. */
  private async storeHeld(
    u: UserSync,
    s: SourceSync,
    items: ContextItem[],
    readMark: number,
    changedIds: Set<string> | undefined,
    keepCut: boolean,
    snippets: boolean,
    stale: () => boolean,
  ): Promise<number> {
    const sliceMs = this.o.storeSliceMsForTests ?? STORE_SLICE_MS;
    const since = () => performance.now();
    const now = this.deps.now();
    // `routeSketch`: every listed item's terms, kept or not (what the cap trims still says what the source holds).
    // `rareTerms` (D600): the same terms, in the user's one table of which few sources hold a word. Filled with or
    // without the sketch: with `routeSketch` off the earn rule would otherwise read on names alone (the review).
    let stamp = 0;
    if (this.o.sketch || this.o.rareTerms) {
      const sketch = this.o.sketch ? (s.sketch ??= new TermSketch()) : null;
      const rare = this.o.rareTerms ? (u.rare ??= new RareTerms()) : null;
      // D1927: the stamp for this page, taken before any word is added; a restart while it is added changes the
      // epochs, so the stamp the entries get is stale and never matches again.
      const stampBefore = this.o.resketchForTests === true ? 0 : this.stampOf(s, sketch, rare);
      let cpu = since();
      for (const it of items) {
        // Held items too: a sketch that restarted (saturated) is filled again by the next sweep's re-listing.
        if (it.sourceId !== s.id) continue;
        // D1927: the very copy the cache holds, whose words this store added under the stamp still current, is
        // skipped: each of its terms is in the sketch and the table, and adding it again would write nothing. Not
        // while the sketch is saturated (its next add restarts it, whatever the term). Anything else (new, changed,
        // a fresh copy, cut, a frozen user) is added as before.
        if (stampBefore !== 0 && !sketch?.saturated) {
          const current = this.stampOf(s, sketch, rare);
          if (current === stampBefore && this.deps.cache.stampOf(u.scope, it) === current) {
            this.stats.sketchSkipped++;
            continue;
          }
        }
        for (const t of sketchTerms(`${it.title} ${it.text}`)) {
          const h1 = termHash(t);
          const h2 = secondHash(h1);
          sketch?.add(h1, h2);
          rare?.add(s.id, h1, h2);
        }
        if (since() - cpu >= sliceMs) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          cpu = since();
          // Nothing stored yet: a stale call stops here, its added sketch terms harmless.
          if (stale()) return 0;
        }
      }
      stamp = stampBefore;
    }
    // `keepCut`: a poll's or a sweep's item dated before the user's cut would be the first a trim drops (the cache's
    // synced cap evicted such items oldest synced first, which could be the user's newest mail). Not stored, and the
    // source's copy is then not whole (D264). An item already held is stored as before (an update of what is kept).
    let kept = items;
    // A used source's items are kept before the cut's (`engagedDeep`): the cut is the other sources' only.
    if (keepCut && u.cutAt > -Infinity && this.cutBinds(u) && !(this.o.engagedDeep && s.engaged)) {
      const cut = u.cutAt;
      kept = items.filter((it) => it.updatedAt === undefined || it.updatedAt >= cut || s.ids.has(it.id));
      if (kept.length < items.length) s.cut = true;
      if (kept.length === 0) return 0;
    }
    // An item its source said is gone (`ItemCache.isHeldGone`) was listed before the deletion: neither stored nor
    // counted as synced, or the listing would undo `removed`.
    const own = kept.filter((it) => it.sourceId === s.id && !this.deps.cache.isHeldGone(u.scope, it.id, now));
    // `put` itself is one synchronous pass over its items; it is called a slice at a time, each slice sized toward
    // the CPU budget from the last one's cost, a loop turn between. Same `now`, `readMark` and `stamp` every slice.
    let changed: ContextItem[] = [];
    let take = STORE_SLICE_FIRST;
    for (let off = 0; off < own.length;) {
      const end = Math.min(own.length, off + take);
      const t0 = since();
      const part = this.deps.cache.put(u.scope, own.slice(off, end), now, true, true, readMark, stamp, snippets);
      const spent = since() - t0;
      changed.push(...part);
      off = end;
      take = Math.max(1, Math.round((take * sliceMs) / Math.max(spent, 0.25)));
      if (off < own.length) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        // A stale call stores no more of its page.
        if (stale()) break;
      }
    }
    // A user whose sync was forgotten by the time the puts returned (one can thaw the user, and the owner's hooks
    // run inside a thaw), or a call gone stale between slices: what was just stored belongs to no sync state, so it
    // goes rather than sit unswept.
    if (stale()) {
      this.deps.cache.dropSynced(
        u.scope,
        changed.map((it) => it.id),
      );
      return 0;
    }

    // An item a later slice's `put` evicted again is not stored: its drop hook ran, and `onStored` would remake a
    // card or mention for an item no longer cached (`put` filters only what its own call evicted, not a later slice's).
    changed = changed.filter((it) => this.deps.cache.isSynced(u.scope, it.id));
    if (changedIds) for (const it of changed) changedIds.add(it.id);
    if (s.reading) s.reading.stored += changed.length;
    for (const it of own) {
      // `own` was filtered before the put slices; a deletion notified between them (`removed`) holds the id gone in
      // the cache, so re-adding it here would split s.ids from s.held and latch s.cut. Any delete landed before
      // bookkeeping can never re-enter s.ids.
      if (this.deps.cache.isHeldGone(u.scope, it.id, now)) continue;
      // Listed: not missing, whatever an earlier sweep thought (an offset listing may have skipped it then).
      s.missed.delete(it.id);
      s.ids.delete(it.id); // Re-insert: the set stays oldest synced first.
      s.ids.add(it.id);
      // Whether the put left it held synced (`complete`'s count): an eviction inside it may have dropped it again.
      if (this.deps.cache.isSynced(u.scope, it.id)) s.held.add(it.id);
      else s.held.delete(it.id);
      // Listed while a sweep is under way (by the sweep, or by a poll between its pages): the source has it.
      s.sweep?.seen.add(it.id);
    }
    if (trimIds(s.ids, this.o.maxItems, (id) => s.held.delete(id))) {
      s.cut = true;
      if (s.deep) s.deep.lost = true;
      s.restLost = true;
    }
    this.deps.onListed?.(
      u.scope,
      own.map((it) => it.id),
    );
    if (changed.length > 0) {
      // Something new from the source, by any read: the freshness floor's interval is the floor again.
      s.storedCount += changed.length;
      s.floorLevel = 0;
      this.deps.onStored?.(u.scope, changed);
    }
    return changed.length;
  }

  /**
   * D1927: the source's store stamp for its sketch's and the user's table's current epochs, new (never handed out
   * before) when either moved since the last call. An entry stamped with it had its words added to both since then.
   */
  private stampOf(s: SourceSync, sketch: TermSketch | null, rare: RareTerms | null): number {
    const a = sketch?.epoch ?? 0;
    const b = rare?.epoch ?? 0;
    if (s.stamp === 0 || s.stampSketch !== a || s.stampRare !== b) {
      s.stamp = nextEpoch();
      s.stampSketch = a;
      s.stampRare = b;
    }
    return s.stamp;
  }

  /** Whether a source's copy goes by its notifications (`push` and the source `notifies`). */
  private notes(s: SourceSync, source: Source): void {
    s.notifies = this.o.push === true && source.notifies === true;
    // Not every `fetch` can find an item: an MCP source without a get tool answers null to all (the review, D356).
    s.fetches = typeof source.fetch === "function" && (source.fetchesById ?? source.fetchReportsGone === true);
  }

  private failed(s: SourceSync, why: string): void {
    // A source skipped as busy or limited is tried at the next tick; one that failed backs off, doubling to 30 min.
    if (why === "busy" || why === "limited") return;
    s.failures++;
    // `kickRetryMs` (D753): a source still in its first backfill whose page failed once is tried again soon. A new
    // user waits on it (a lookup cannot answer from a copy not yet read), and most listings that fail once answer
    // the next call; a second failure in a row waits the 30 s the first would have, and it doubles from there.
    const soon = s.phase === "backfill" ? (this.o.kickRetryMs ?? 0) : 0;
    const step = soon > 0 ? s.failures - 2 : s.failures - 1;
    s.retryAt = this.deps.now() + (step < 0 ? soon : Math.min(30 * 60_000, 30_000 * 2 ** step));
  }

  /** One listing call through the fan-out's guards, as a `sync.list` span when tracing (content-free: D19). */
  private async list(
    phase: "backfill" | "poll" | "demand" | "sweep",
    source: Source,
    scope: Scope,
    cursor: string | undefined,
    limit: number,
    given: { timeoutMs: number; signal?: AbortSignal; reserve?: number; tier?: number },
  ): ReturnType<SourceFanout["list"]> {
    // Items the cache holds unchanged are not redacted again (most of a poll or a sweep re-lists what is held).
    const options = {
      ...given,
      reuse: this.deps.cache.reuseFor(scope),
      // D328 (trial): background pages wait their turn; a lookup's own poll never waits behind them.
      ...(this.o.ingestTurns && phase !== "demand" ? { turn: this.turn } : {}),
    };
    const tracer = this.deps.tracer;
    if (!tracer) {
      const page = await this.deps.fanout.list(source, scope, cursor, limit, options);
      this.countListing(phase, given.tier, page);
      return page;
    }
    const sp = tracer.open("sync.list", 0, { async: true, phase, source: source.id });
    try {
      const page = await this.deps.fanout.list(source, scope, cursor, limit, options);
      this.countListing(phase, given.tier, page);
      tracer.close(sp, typeof page === "string" ? { status: page } : { status: "ok", items: page.items.length });
      return page;
    } catch (e) {
      tracer.close(sp, { error: true });
      throw e;
    }
  }

  /**
   * The listing-call counters by S1-P1 tier (S1-P2): the pace's holds, the calls that reached the connector, and
   * its own refusals, each where the sync saw them — the call's tier is only known here.
   */
  private countListing(phase: string, tier: number | undefined, page: unknown): void {
    if (phase === "demand") {
      if (page === "throttled") this.stats.demandThrottled++;
      return;
    }
    const t = Math.max(0, Math.min(tier ?? 0, SYNC_TIERS - 1));
    if (page === "limited") {
      this.stats.heldByTier[t]!++;
      return;
    }
    if (page === "busy") return;
    this.stats.callsByTier[t]!++;
    if (page === "throttled") this.stats.throttledByTier[t]!++;
  }

  /**
   * The backfill and fairness gauges `/metrics` exports (S1-P2, B4): users still in a first pass, users whose no
   * source has produced a page yet (the backfill backlog's measure), and the kick queue's depth — users waiting,
   * tenants waiting, kicked steps running. Computed on the scrape: O(users + sources), nothing kept between.
   */
  gauges(): {
    backfilling: number;
    waitingFirstPage: number;
    kickQueuedUsers: number;
    kickQueuedTenants: number;
    kickRunning: number;
  } {
    let backfilling = 0;
    let waitingFirstPage = 0;
    for (const u of this.users.values()) {
      if (u.gone) continue;
      let backfill = false;
      // A user still queued for a first step has no sources found yet (the step discovers them): `queued` is the
      // sign they are waiting, so a surge does not hide them from the backlog. A queued user WITH sources is a
      // resumed step waiting its turn — deeper pages of a source that already gave first value — and the sources
      // say what is owed. A backfilling source with no page stored yet is first value still owed (a warm source
      // that listed empty is not).
      let waiting = u.queued === true && u.sources.size === 0;
      for (const s of u.sources.values()) {
        if (s.phase === "backfill") {
          backfill = true;
          if (s.firstPageAt === undefined) waiting = true;
        }
      }
      if (backfill) backfilling++;
      if (waiting) waitingFirstPage++;
    }
    let kickQueuedUsers = 0;
    for (const q of this.kickQueue.values()) kickQueuedUsers += q.length;
    return {
      backfilling,
      waitingFirstPage,
      kickQueuedUsers,
      kickQueuedTenants: this.kickQueue.size,
      kickRunning: this.kicking,
    };
  }

  /** The last turn handed out (`turn`). */
  private turns: Promise<void> = Promise.resolve();

  /**
   * `syncIngestTurns` (D328): resolves one turn of the event loop after the turn before it resolved, so the pages
   * waiting on it are redacted and stored one per loop turn, in the order they arrived, with every request, timer
   * and I/O callback that came meanwhile run in between. A page is a few milliseconds to ~15 ms of work (100 items).
   */
  private readonly turn = (): Promise<void> => {
    this.waiting++;
    const t = this.turns.then(() => new Promise<void>((resolve) => setImmediate(resolve)));
    this.turns = t;
    void t.then(() => this.waiting--);
    return t;
  };

  /** Pages handed a turn that has not come yet (`turn`). */
  private waiting = 0;

  /** Stores in flight, including queued behind a source's `storeTail`; waiters for an idle moment (`pending`). */
  private stores = 0;
  /** Reads in flight (`run`), including queued behind a source's `busy`. */
  private reads = 0;
  private idleWaits: (() => void)[] = [];
  private wakeIdle(): void {
    if (this.stores > 0 || this.reads > 0 || this.idleWaits.length === 0) return;
    const woken = this.idleWaits;
    this.idleWaits = [];
    for (const wake of woken) wake();
  }

  /**
   * D370: while pages wait their turn, resolves one loop turn after the last of them was let through, and its
   * sliced store has finished by then unless redaction went to the worker pool; null when none waits. The card
   * drain waits on it so its batches hold what arrived together (`CardEnricher.gather`).
   */
  pending(): Promise<void> | null {
    if (this.waiting === 0 && this.stores === 0 && this.reads === 0) return null;
    const turns =
      this.waiting === 0
        ? Promise.resolve()
        : this.turns.then(() => new Promise<void>((resolve) => setImmediate(resolve)));
    return turns.then(() => this.drain());
  }

  /** Resolves once no read or store is running or queued (`pending`: async work no longer ends with its caller). */
  private drain(): Promise<void> {
    if (this.stores === 0 && this.reads === 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleWaits.push(resolve)).then(() => this.drain());
  }

  /** One listing call, a lookup's (`demand`, also counted in its freshen's `tally`) or the background's. */
  private count(demand: boolean): void {
    if (demand) this.stats.demandCalls++;
    else this.stats.backgroundCalls++;
  }

  /**
   * Runs one read for a source, so a poll, a sweep and a backfill page never overlap on it. Resolves to what the read
   * stored new or changed (`SourceSync.reading`), as its `busy` does for a lookup waiting on it.
   */
  private async run(s: SourceSync, work: () => Promise<void>): Promise<number> {
    this.reads++;
    try {
      while (s.busy) await s.busy;
      const reading = { stored: 0 };
      s.reading = reading;
      // What this read and its waiters see: it settles with the work, or when the watchdog below lets the source go.
      let free!: (stored: number) => void;
      const busy = new Promise<number>((r) => (free = r));
      void work()
        .catch(() => {})
        .then(() => free(reading.stored));
      s.busy = busy;
      // A listing that ignores its signal and never answers would hold the source busy for good (every later read
      // and lookup waits on it; the review). Past the longest a read that honours its timeouts can take, the source
      // is let go; the stuck read, if it ever settles, changes nothing it no longer owns. The read itself is
      // abandoned too: awaiting the work past the watchdog would keep `reads` and therefore `pending()` stuck.
      const release = () => {
        free(reading.stored);
        if (s.busy === busy) s.busy = null;
        if (s.reading === reading) s.reading = null;
      };
      const watchdog = setTimeout(release, (MAX_POLL_PAGES + 1) * this.o.timeoutMs);
      (watchdog as { unref?: () => void }).unref?.();
      try {
        return await busy;
      } finally {
        clearTimeout(watchdog);
        release();
      }
    } finally {
      if (--this.reads === 0) this.wakeIdle();
    }
  }
}

/** A user's sync state as JSON holds it (D425): infinities as null. */
export interface SyncSnapshot {
  activeAt: number;
  cutAt: number | null;
  people: string[];
  used: string[];
  /** `rareTerms` (D600, D603): `RareTerms.dump`; absent when the earn rule is off or nothing was listed yet. */
  rare?: unknown;
  sources: {
    id: string;
    ids: string[];
    phase: "backfill" | "warm";
    cursor: string | null;
    notifies?: boolean;
    fetches?: boolean;
    exhausted: boolean;
    cut: boolean;
    frontier: number | null;
    polledAt: number | null;
    sweptAt: number | null;
    missed: string[];
    alpha: number;
    beta: number;
    engaged: boolean;
    skipped: boolean;
    sketch: unknown;
  }[];
}

/** Whether `x` has a snapshot's shape (it was decrypted and authenticated, but may be another build's). */
function isSnapshot(x: unknown): x is SyncSnapshot {
  const s = x as SyncSnapshot | null;
  if (typeof s !== "object" || s === null || !Array.isArray(s.sources)) return false;
  if (!Array.isArray(s.people) || !Array.isArray(s.used)) return false;
  const str = (v: unknown) => typeof v === "string";
  const n = (v: unknown) => v === null || typeof v === "number";
  return s.sources.every(
    (x) =>
      typeof x === "object" &&
      x !== null &&
      str(x.id) &&
      Array.isArray(x.ids) &&
      x.ids.every(str) &&
      (x.phase === "backfill" || x.phase === "warm") &&
      (x.cursor === null || str(x.cursor)) &&
      typeof x.exhausted === "boolean" &&
      typeof x.cut === "boolean" &&
      n(x.frontier) &&
      n(x.polledAt) &&
      n(x.sweptAt) &&
      Array.isArray(x.missed) &&
      x.missed.every(str) &&
      typeof x.alpha === "number" &&
      typeof x.beta === "number" &&
      typeof x.engaged === "boolean" &&
      typeof x.skipped === "boolean",
  );
}

function newSourceSync(id: string): SourceSync {
  return {
    id,
    ids: new IdSet(),
    phase: "backfill",
    cursor: undefined,
    exhausted: false,
    cut: false,
    held: new IdSet(),
    frontier: Infinity,
    polledAt: -Infinity,
    sweptAt: -Infinity,
    sweep: null,
    missed: new Set(),
    // Before anything is known: one change an hour.
    alpha: 1,
    beta: 1,
    failures: 0,
    retryAt: 0,
    demandGaveUpAt: -Infinity,
    busy: null,
    reading: null,
    notifies: false,
    notices: 0,
    noticedMark: 0,
    noticesPolled: 0,
    floorLevel: 0,
    storedCount: 0,
    noticesBackfill: 0,
    pushed: new Map(),
    pushSeq: 0,
    engaged: false,
    deep: null,
    restAt: 0,
    restLost: false,
    sketch: null,
    stamp: 0,
    stampSketch: 0,
    stampRare: 0,
    fetches: false,
    skipped: false,
  };
}

const EMPTY: ReadonlySet<string> = new Set();

const budgetKey = (u: UserSync, s: SourceSync) => `${u.key}|${s.id}`;

/**
 * Keeps a source's id set at most `max * 1.5`, dropping the longest synced first (the cache bounds the items); returns
 * whether any went (the copy is then cut, D264).
 */
function trimIds(ids: IdSet, max: number, dropped?: (id: string) => void): boolean {
  const cap = Math.ceil(max * 1.5);
  if (ids.size <= cap) return false;
  for (const id of ids) {
    if (ids.size <= cap) break;
    ids.delete(id);
    dropped?.(id);
  }
  return true;
}

/** Whether every held id has been seen (an early exit, no copy of the set). */
function seenAll(ids: IdSet, seen: ReadonlySet<string>): boolean {
  for (const id of ids) if (!seen.has(id)) return false;
  return true;
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}
