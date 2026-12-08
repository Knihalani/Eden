/**
 * Local dense recall beside the cache's lexical index. Embeddings are quantized to int16 after L2
 * normalisation, so a user's index costs roughly two bytes per dimension per item and cosine search is
 * integer dot product. The index is derived memory only: it is rebuilt from sanitized cached items after
 * a restart, is never shipped to the hosted service as raw text, and forgets exactly with the cache.
 *
 * The embedder is deliberately an interface outside the engine's chat-model roles. A local endpoint can
 * serve a small embedding model continuously while the larger chat model is unloaded; a hosted deployment
 * can omit the dependency and the engine keeps its lexical/structural path unchanged.
 */
import { capLimit, reinsert } from "@eden/primitives";
import { createHash } from "node:crypto";
import { scopeKey, type ContextItem, type Scope } from "@eden/protocol";
import type { Embedder } from "@eden/llm";
import { contentDigest } from "./cards";

export interface SemanticHit {
  /** The unweighted cosine, when a noise weight reduced `score`: admission reads this for merely
   * suspected noise (weights the screen's prior can produce), so suspicion demotes in ordering but
   * never excludes below a floor the item genuinely passes. Verdict-confirmed noise — weights only
   * the reader can produce — reads the demoted score instead, and the floor can exclude it. */
  raw?: number;
  id: string;
  /** Cosine similarity in approximately [-1, 1] (int16 quantisation error included). */
  score: number;
}

export interface SemanticIndexOptions {
  /** Most embedded items retained per user; oldest embeddings are evicted past it. Default 2,000 — the
   * item cache's own `maxItemsPerUser`, so the dense window covers everything lexical retrieval can see. */
  maxItemsPerUser?: number;
  /** Memory-fact-bearing ids preferred for dense-window seats and evicted after unprotected entries
   * (a fact the user was told about must not lose its dense lane to noise at the cap). Rare beside eviction. */
  pinned?: (scope: Scope) => readonly string[];
  /** Most pinned ids protected in the dense window. Default half of `maxItemsPerUser`, clamped one
   * below the cap: pins are a rescue lane beside recency, never the whole window. */
  maxPinnedItemsPerUser?: number;
  /** Texts embedded per endpoint call. Default 16. */
  batchSize?: number;
  /** Backoff between failed backfill batches. Default 10_000; tests shrink it. */
  retryMs?: number;
  /** Most item characters embedded (title plus body). Default 1600. */
  itemChars?: number;
  /** Most users with live embedding state. Default 256. */
  maxUsers?: number;
  /** A learned low-rank geometry transform applied to every embedding before it is stored or searched.
   * Queries transform by `Uq`/`Vq`, items by `Ui`/`Vi`; both sides stay in the one adapted space. */
  adapter?: EmbeddingAdapter;
  /** A noise judgment per item, as a seating weight in (0, 1]: extraction screening reads factoid-shaped
   * noise as confidently impersonal, and cosine cannot tell it from the fact it imitates — similarity was
   * never the whole question. The weight loses near-ties decisively but never excludes: an item that is
   * genuinely the only match still surfaces. Missing judgments weigh 1. */
  noiseWeight?: (scope: Scope, hash: string) => number | undefined;
  /** A user's whole judgment state goes with the rest of their derived data on a full forget: the
   * fingerprints the judgments are keyed by are theirs, and account deletion means deletion. */
  onNoiseForget?: (scope: Scope) => void;
}

/** A tiny residual adapter over the embedding space: `x + x @ (U @ V)` with U dim×rank and V rank×dim. */
export interface EmbeddingAdapter {
  Uq: number[][];
  Vq: number[][];
  Ui: number[][];
  Vi: number[][];
}

/** `x + x @ (U @ V)` without materialising the square matrix: dim×rank + rank×dim multiply-adds. */
export function adaptVector(vector: readonly number[], U: number[][], V: number[][]): number[] {
  const rank = V.length;
  const dim = vector.length;
  const hidden = new Array<number>(rank).fill(0);
  for (let d = 0; d < dim; d++) {
    const x = vector[d]!;
    if (x === 0) continue;
    const row = U[d];
    if (!row) continue;
    for (let r = 0; r < rank; r++) hidden[r]! += x * row[r]!;
  }
  const out = new Array<number>(dim);
  for (let i = 0; i < dim; i++) {
    let delta = 0;
    for (let r = 0; r < rank; r++) delta += hidden[r]! * V[r]![i]!;
    out[i] = vector[i]! + delta;
  }
  return out;
}

interface Entry {
  hash: string;
  /** The pre-addressing content hash, for judgments written before addressing entered the digest. */
  legacyHash: string;
  vector: Int16Array;
  at: number;
}

interface UserSemantic {
  scope: Scope;
  entries: Map<string, Entry>;
  /** Every live item's content hash, keyed by the item object identity so a rebuild never re-hashes
   * unchanged content: the noise judgment must resolve for every item the cache holds, not only the
   * dense window's — the window is newest-first and verdicts know no such boundary. */
  hashes: Map<string, { item: ContextItem; hash: string; legacyHash: string }>;
  dim: number;
  working: Promise<void> | null;
  queued: Map<string, ContextItem>;
  dead: boolean;
  /** Adaptive backfill batch width: shrinks on failure toward 1, regrows on success toward `batchSize`. */
  batchNow: number;
  /** Earliest time the next backfill batch may leave: a down or slow endpoint is probed, never hot-looped. */
  retryAt: number;
  /** Bumped by every item-level forget: a batch in flight across one requeues nothing — erased text never re-sends. */
  forgets: number;
}

const clampInt16 = (x: number) => Math.max(-32767, Math.min(32767, Math.round(x)));

function quantize(vector: readonly number[]): Int16Array {
  let norm = 0;
  for (const x of vector) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  const out = new Int16Array(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = clampInt16((vector[i]! / norm) * 32767);
  return out;
}

function dot(a: Int16Array, b: Int16Array): number {
  const n = Math.min(a.length, b.length);
  let x = 0;
  for (let i = 0; i < n; i++) x += a[i]! * b[i]!;
  return x / (32767 * 32767);
}

function hashOf(item: ContextItem): string {
  // The dense side of the one content digest (`contentDigest` in cards.ts) at 24 hex against cards' 32.
  return contentDigest(item).slice(0, 24);
}

/** The content hash exactly as before addressing entered the digest: judgments persisted in existing
 * installs are keyed on it, and reader corrections especially must survive the upgrade. */
function legacyHashOf(item: ContextItem): string {
  return createHash("sha256").update(item.title).update("\n").update(item.text).digest("hex").slice(0, 24);
}

function textOf(item: ContextItem, chars: number): string {
  return `${item.title}\n${item.text}`.slice(0, chars);
}

/** Per-user quantized embedding memory, derived from the item cache and never persisted as content. */
export class SemanticIndex {
  private readonly users = new Map<string, UserSemantic>();
  private readonly maxItems: number;
  private readonly pinned?: (scope: Scope) => readonly string[];
  private readonly maxPinned: number;
  private readonly batchSize: number;
  private readonly retryMs: number;
  private readonly itemChars: number;
  private readonly maxUsers: number;
  readonly stats = { embedded: 0, searches: 0, failures: 0, evicted: 0 };
  private readonly coverage = new Map<string, number>();
  private noiseWeight?: (scope: Scope, hash: string) => number | undefined;
  private onNoiseForget?: (scope: Scope) => void;

  /** Fraction of the dense window carrying valid embeddings for this scope, 1 once warm —
   *  undefined before the first search. */
  coverageOf(scope: Scope): number | undefined {
    return this.coverage.get(scopeKey(scope));
  }

  /** True while this scope has items waiting for embeddings — a live signal, unlike coverageOf,
   *  which samples only when a search runs. Extraction pacing reads this so the dense backfill
   *  can finish instead of starving behind generation on a shared endpoint. */
  backfillPending(scope: Scope): boolean {
    const u = this.users.get(scopeKey(scope));
    // In flight counts too: the drain removes its batch from the queue before the vectors
    // arrive, so the final batch would otherwise read as finished while still on the wire.
    return u !== undefined && (u.queued.size > 0 || u.working !== null);
  }

  private adapter?: EmbeddingAdapter;

  constructor(
    readonly embedder: Embedder,
    options: SemanticIndexOptions = {},
  ) {
    this.maxItems = capLimit(options.maxItemsPerUser ?? 2_000);
    this.pinned = options.pinned;
    const requestedPins = options.maxPinnedItemsPerUser ?? Math.floor(this.maxItems / 2);
    this.maxPinned = Math.max(0, Math.min(Math.floor(requestedPins), Math.max(0, this.maxItems - 1)));
    this.batchSize = options.batchSize ?? 16;
    this.retryMs = options.retryMs ?? 10_000;
    this.itemChars = options.itemChars ?? 1600;
    this.maxUsers = capLimit(options.maxUsers ?? 256);
    this.adapter = options.adapter;
    this.noiseWeight = options.noiseWeight;
    this.onNoiseForget = options.onNoiseForget;
  }

  /** Swap the geometry transform after training. Stored vectors live in the old space and cannot be
   * un-adapted after quantisation, so every entry drops and coverage resets: the next `prepare` of the
   * same live items re-embeds them under the trained geometry, at one re-embedding pass of cost. */
  setAdapter(adapter: EmbeddingAdapter): void {
    this.adapter = adapter;
    for (const [key, u] of this.users) {
      u.entries.clear();
      u.dim = 0;
      this.coverage.delete(key);
    }
  }

  private itemVector(vector: readonly number[]): Int16Array {
    return quantize(this.adapter ? adaptVector(vector, this.adapter.Ui, this.adapter.Vi) : vector);
  }

  private queryVector(vector: readonly number[]): Int16Array {
    return quantize(this.adapter ? adaptVector(vector, this.adapter.Uq, this.adapter.Vq) : vector);
  }

  private user(scope: Scope): UserSemantic {
    const key = scopeKey(scope);
    let u = this.users.get(key);
    if (!u) {
      u = {
        scope,
        entries: new Map(),
        hashes: new Map(),
        dim: 0,
        working: null,
        queued: new Map(),
        dead: false,
        batchNow: this.batchSize,
        retryAt: 0,
        forgets: 0,
      };
      this.users.set(key, u);
    }
    // Most recently used last; one tenant's cold users cannot hold unbounded vector memory.
    reinsert(this.users, key, u);
    while (this.users.size > this.maxUsers) {
      const key = this.users.keys().next().value as string;
      const old = this.users.get(key);
      if (old) {
        old.dead = true;
        old.queued.clear();
      }
      this.users.delete(key);
      this.coverage.delete(key);
    }
    return u;
  }

  /** Queue changed items for embedding. Never throws: dense recall is additive, never a hard dependency. */
  private pinnedIds(scope: Scope): ReadonlySet<string> {
    if (!this.pinned) return new Set();
    try {
      return new Set(this.pinned(scope));
    } catch {
      // Dense recall is additive: a pin-source failure must not break embedding or search.
      return new Set();
    }
  }

  /** The bounded rescue lane eviction protects. In-window pins win first when the window is known; past
   * the pin cap a fact competes by age like any other item, so pins neither fill the window nor stall eviction. */
  private protectedPins(
    u: UserSemantic,
    inWindow?: ReadonlySet<string>,
    pinnedWindow?: ReadonlySet<string>,
  ): ReadonlySet<string> {
    if (this.maxPinned === 0) return new Set();
    const pinned = this.pinnedIds(u.scope);
    if (pinned.size === 0) return new Set();
    const ranked: { id: string; at: number; index: number; inWindow: boolean; pinLane: boolean }[] = [];
    let index = 0;
    for (const [id, entry] of u.entries) {
      if (pinned.has(id)) {
        ranked.push({
          id,
          at: entry.at,
          index,
          inWindow: inWindow?.has(id) === true,
          pinLane: pinnedWindow?.has(id) === true,
        });
      }
      index++;
    }
    ranked.sort(
      (a, b) =>
        Number(b.pinLane) - Number(a.pinLane) ||
        Number(b.inWindow) - Number(a.inWindow) ||
        b.at - a.at ||
        b.index - a.index,
    );
    return new Set(ranked.slice(0, this.maxPinned).map((x) => x.id));
  }

  /**
   * Evict the oldest content, not the first-embedded: ingestion reads sources newest-first, so insertion
   * order is anti-recency at exactly the scale the cap binds — the first fill would evict the user's newest
   * items and keep the stale ones. Evictions are rare beside the embedding call that preceded them, so the
   * scan costs nothing.
   */
  private evictOldest(u: UserSemantic, inWindow?: ReadonlySet<string>, pinnedWindow?: ReadonlySet<string>): void {
    const protectedPins = this.protectedPins(u, inWindow, pinnedWindow);
    const scan = (includeProtected: boolean): string | undefined => {
      let oldestId: string | undefined;
      let oldestAt = Infinity;
      let oldestInWindow = false;
      for (const [id, entry] of u.entries) {
        if (!includeProtected && protectedPins.has(id)) continue;
        // The window ranks ties by cache position, which eviction cannot see — but it can see membership.
        // Evicting an in-window vector over an excluded one at the same timestamp undoes the fill it
        // follows: the next search re-embeds the victim and evicts another eligible vector in turn.
        const inW = inWindow?.has(id) ?? false;
        if (entry.at < oldestAt || (entry.at === oldestAt && oldestInWindow && !inW) || oldestId === undefined) {
          oldestAt = entry.at;
          oldestId = id;
          oldestInWindow = inW;
        }
      }
      return oldestId;
    };
    // A protected pin leaves only when nothing unprotected remains: eviction still makes progress even
    // when every entry is pinned, and unpinned victims keep the same oldest/out-of-window tie discipline.
    const victim = scan(false) ?? scan(true) ?? (u.entries.keys().next().value as string);
    u.entries.delete(victim);
    this.stats.evicted++;
  }

  prepare(scope: Scope, items: readonly ContextItem[]): void {
    if (items.length === 0) return;
    const u = this.user(scope);
    for (const item of items) {
      const hash = hashOf(item);
      if (u.entries.get(item.id)?.hash !== hash) u.queued.set(item.id, item);
      const known = u.hashes.get(item.id);
      if (known?.item !== item) u.hashes.set(item.id, { item, hash, legacyHash: legacyHashOf(item) });
    }
    this.kick(u);
  }

  private kick(u: UserSemantic): void {
    if (u.working) return;
    u.working = this.drain(u).finally(() => {
      u.working = null;
      // More items may have arrived while the last batch was on the wire. A retired index is never
      // restarted: its queue exits unconsumed by design, and a kick here would spin empty drains forever.
      if (!u.dead && u.queued.size > 0) this.kick(u);
    });
  }

  private async drain(u: UserSemantic): Promise<void> {
    while (u.queued.size > 0 && !u.dead) {
      const wait = u.retryAt - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      if (u.dead) return;
      const batch = [...u.queued.values()].slice(0, Math.max(1, Math.min(u.batchNow, this.batchSize)));
      for (const item of batch) u.queued.delete(item.id);
      const forgets = u.forgets;
      try {
        const vectors = await this.embedder.embed(batch.map((item) => textOf(item, this.itemChars)));
        if (u.dead) return;
        for (let i = 0; i < batch.length; i++) {
          const item = batch[i]!;
          const vector = this.itemVector(vectors[i]!);
          if (u.dim === 0) u.dim = vector.length;
          if (vector.length !== u.dim) {
            // A changed endpoint/model cannot be mixed with old vectors; drop the old space rather than
            // score incompatible indexes against each other.
            u.entries.clear();
            u.dim = vector.length;
          }
          reinsert(u.entries, item.id, {
            hash: hashOf(item),
            legacyHash: legacyHashOf(item),
            vector,
            at: item.updatedAt ?? 0,
          });
          this.stats.embedded++;
        }
        while (u.entries.size > this.maxItems) {
          this.evictOldest(u);
        }
        // Success widens again toward the configured width: one casualty must not narrow the pipe forever.
        u.batchNow = Math.min(this.batchSize, u.batchNow + 1);
        u.retryAt = 0;
      } catch {
        this.stats.failures++;
        // A batch that never comes back — measured live: 16 items at 50s+ on a contended CPU embedder dies at
        // the client timeout every time, and clearing the queue made boot-scale coverage freeze exactly where
        // it stood — is a batch-width problem before it is an endpoint problem. The items go back, the width
        // halves toward what the endpoint can answer in time, and a backoff probes rather than hot-loops.
        // A dead index drops its batch instead: requeueing into it would re-kick a retired user's drain
        // forever — the loop exits on `dead` without consuming, the finally re-kicks, and the server spins.
        if (!u.dead) {
          // A forget crossing the flight is binding on the retry too: the first send already happened,
          // but no second one carries what the user erased. Those items rejoin only if a later store or
          // search legitimately holds them again — exactly the recovery the design always relied on.
          if (u.forgets === forgets) for (const item of batch) u.queued.set(item.id, item);
          u.batchNow = Math.max(1, Math.floor(u.batchNow / 2));
          u.retryAt = Date.now() + this.retryMs;
        }
        return;
      }
    }
  }

  /**
   * Embed any live items not already represented (a restored user, or stores made before wiring), then return
   * the best cosine hits for `query`. Missing items are bounded by `maxItemsPerUser`; failures answer empty.
   */
  async search(
    scope: Scope,
    query: string,
    liveItems: readonly ContextItem[],
    limit: number,
    signal?: AbortSignal,
  ): Promise<SemanticHit[]> {
    if (!query.trim() || limit <= 0) return [];
    if (liveItems.length === 0) {
      // An empty window is vacuously complete: sampling here keeps a cleared corpus from wearing its
      // old coverage forever (the missing check below never runs when there is nothing to check).
      this.coverage.set(scopeKey(scope), 1);
      return [];
    }
    const u = this.user(scope);
    // Rebuild holes left by a thaw or by stores made before this process wired the index. This is bounded
    // cache-derived work, not another copy of the corpus.
    // More live items than the vector cap would otherwise churn forever: embedding the oldest evicted item
    // evicts another live one, which the next search then embeds again. Dense recall covers the newest cap-sized
    // window and leaves the rest to lexical retrieval rather than making every request pay for the whole cache.
    // The dense window is the user's NEWEST maxItems. Insertion order is no recency signal at all —
    // a backfill reads sources newest-first while sweeps, polls and on-demand reads interleave — so the
    // window is taken by the items' own timestamps. At cold scale the naive slice keeps the oldest
    // content dense and the newest invisible: the exact inversion of what the cap is for.
    let pinnedWindow: ReadonlySet<string> | undefined;
    const covered =
      liveItems.length <= this.maxItems
        ? liveItems
        : (() => {
            // Pinned (memory-fact-bearing) items hold a bounded rescue lane regardless of age: the cap
            // must not make a fact the user was told about invisible to the dense lane, but pins are never
            // the whole window. The rest is the newest remainder — timestamps order it where they exist;
            // ties (untimestamped records — MCP rows carry none) fall to cache order, where a later
            // position is the more recently stored.
            const pinned = this.pinnedIds(scope);
            const ranked = liveItems
              .map((item, index) => ({ item, index }))
              .sort((a, b) => (b.item.updatedAt ?? 0) - (a.item.updatedAt ?? 0) || b.index - a.index);
            const seatedPins = new Set<string>();
            for (const x of ranked) {
              if (seatedPins.size >= this.maxPinned) break;
              if (pinned.has(x.item.id)) seatedPins.add(x.item.id);
            }
            const pinLane: ContextItem[] = [];
            const remainder: ContextItem[] = [];
            for (const x of ranked) {
              (seatedPins.has(x.item.id) ? pinLane : remainder).push(x.item);
            }
            pinnedWindow = seatedPins;
            return [...pinLane, ...remainder].slice(0, this.maxItems);
          })();
    // Hashes are read once here and reused twice: the missing check, and the scoring filter below.
    const liveHash = new Map(covered.map((item) => [item.id, hashOf(item)] as const));
    const missing = covered.filter((item) => u.entries.get(item.id)?.hash !== liveHash.get(item.id));
    // The entry's stored timestamp goes stale when a same-content update moves the item's own
    // (a file restore rewinds its mtime): eviction would keep the vector for its old rank while the
    // window judges it by the new one. Refresh from every live item on every search — the walk is
    // already paid for the window itself — so an entry is always evicted by the time its item carries.
    for (const item of liveItems) {
      const entry = u.entries.get(item.id);
      if (entry) entry.at = item.updatedAt ?? 0;
      const known = u.hashes.get(item.id);
      if (known?.item !== item) {
        u.hashes.set(item.id, { item, hash: hashOf(item), legacyHash: legacyHashOf(item) });
      }
    }
    // Ids the cache no longer holds resolve nothing: a forgotten item's judgment must not leak onto a
    // later same-id record, and an unbounded map is its own leak. The walk above already paid for the
    // live set; the prune is one pass over a smaller one.
    if (u.hashes.size > liveItems.length * 2) {
      const live = new Set(liveItems.map((item) => item.id));
      for (const id of u.hashes.keys()) if (!live.has(id)) u.hashes.delete(id);
    }
    this.coverage.set(scopeKey(scope), covered.length === 0 ? 1 : (covered.length - missing.length) / covered.length);
    // The newest few missing items ride in the query's own embed call (D2201): on hardware the embedder shares
    // with the agent's inference, a background batch queues behind generations for minutes, so the first request
    // after an item lands would otherwise search a corpus the item is not in yet — exactly the request the item
    // answers. The batch is one round trip either way; what the inline cap leaves over still backfills behind it.
    // Inline is for the steady state, where a few fresh items have not been picked up yet. A cold or
    // restoring corpus shows hundreds missing at once: batching them into every search would blow the
    // deadline each time (measured in the v736 validation wave: 31 timeouts against 6 completions), and
    // bulk recovery is the background worker's job either way.
    const inlineCap = this.batchSize - 1; // the query takes one slot of the batch
    const inline = inlineCap > 0 && missing.length <= this.batchSize ? missing.slice(-inlineCap) : [];
    // Only the overflow backfills: an item the query's own batch carries must not also be pulled by the worker
    // or it embeds twice. If the search's embed fails, the inline items join the queue then.
    const overflow = missing.slice(0, missing.length - inline.length);
    if (overflow.length > 0) {
      for (const item of overflow) u.queued.set(item.id, item);
      if (!u.working) this.kick(u);
    }
    let vectors: Promise<number[][]>;
    try {
      vectors = this.embedder.embed(
        [query.slice(0, this.itemChars), ...inline.map((item) => textOf(item, this.itemChars))],
        signal,
      );
    } catch {
      this.stats.failures++;
      for (const item of inline) u.queued.set(item.id, item);
      if (inline.length > 0 && !u.working) this.kick(u);
      return [];
    }
    const embedded = await vectors.catch(() => {
      this.stats.failures++;
      return [];
    });
    if (embedded.length === 0 && inline.length > 0) {
      for (const item of inline) u.queued.set(item.id, item);
      if (!u.working) this.kick(u);
    }
    const [raw, ...fresh] = embedded;
    for (let i = 0; i < inline.length; i++) {
      const vector = fresh[i];
      if (!vector) break;
      const item = inline[i]!;
      const qv = this.itemVector(vector);
      if (u.dim === 0) u.dim = qv.length;
      if (qv.length !== u.dim) {
        // A changed endpoint/model cannot be mixed with old vectors; drop the old space rather than
        // score incompatible indexes against each other.
        u.entries.clear();
        u.dim = qv.length;
      }
      reinsert(u.entries, item.id, {
        hash: hashOf(item),
        legacyHash: legacyHashOf(item),
        vector: qv,
        at: item.updatedAt ?? 0,
      });
      u.queued.delete(item.id);
      this.stats.embedded++;
    }
    if (inline.length > 0) {
      const windowIds = new Set(covered.map((item) => item.id));
      while (u.entries.size > this.maxItems) {
        this.evictOldest(u, windowIds, pinnedWindow);
      }
      // The items this query embedded inline count now: coverage sampled before the embed would warn about
      // a window this very search covered in full.
      const still = covered.filter((item) => u.entries.get(item.id)?.hash !== liveHash.get(item.id));
      this.coverage.set(scopeKey(scope), covered.length === 0 ? 1 : (covered.length - still.length) / covered.length);
    }
    if (!raw || u.entries.size === 0) return [];
    {
      const q = this.queryVector(raw);
      if (q.length !== u.dim) return [];
      // Score against the live corpus, not the store: a vector stored for a since-deleted or since-edited
      // item — an embed racing its forget can always land after it — is noise in memory but never a hit,
      // because only an entry whose hash matches the item the cache holds now is read (D2201).
      const hits: SemanticHit[] = [];
      for (const [id, e] of u.entries) {
        if (e.hash !== liveHash.get(id)) continue;
        // The weight scales what similarity there is to lose: multiplying a negative score would move a
        // weighted item UP the ranking (closer to zero), the opposite of the judgment's meaning — noise
        // loses its near-ties, it never gains them.
        const raw = dot(q, e.vector);
        const w = this.noiseWeight?.(u.scope, e.hash) ?? 1;
        const weighted = raw > 0 ? raw * w : raw;
        hits.push(weighted === raw ? { id, score: raw } : { id, score: weighted, raw });
      }
      hits.sort((a, b) => b.score - a.score);
      this.stats.searches++;
      return hits.slice(0, limit);
    }
  }

  /** Count of this scope's embedded items carrying a noise demotion — the observability answer to
   *  "have the judgments reached seating yet", which coverage and extraction completeness cannot say. */
  noiseJudged(scope: Scope): number {
    const u = this.users.get(scopeKey(scope));
    if (!u || !this.noiseWeight) return 0;
    let n = 0;
    for (const e of u.entries.values()) if ((this.noiseWeight(u.scope, e.hash) ?? 1) < 1) n++;
    return n;
  }

  /** The noise weight seating should apply for an item, resolved through its stored content hash.
   * One, and no judgment, whenever the item is unknown or unjudged — absence of evidence is not evidence. */
  noiseWeightOf(scope: Scope, itemId: string): number {
    const u = this.users.get(scopeKey(scope));
    if (!u || !this.noiseWeight) return 1;
    // The dense entry first, then the corpus-wide hash walk: the dense window is newest-first and
    // bounded, but a noise judgment is neither — the measured failure was verdicted noise seating
    // forever because its items aged out of the window (fixture mtimes made them the corpus's oldest),
    // and any user whose corpus outgrows the window has the same verdict-immune tail. The judgment
    // binds content, not geometry; embedding is only one of the things the content is for.
    const hashes = u.entries.get(itemId) ?? u.hashes.get(itemId);
    if (!hashes) return 1;
    return this.noiseWeight(scope, hashes.hash) ?? this.noiseWeight(scope, hashes.legacyHash) ?? 1;
  }

  /**
   * Cosines of short free-standing texts against a query, all embedded in one batch (`memorySeats`):
   * a constraint fact's statement is denser signal than its document — the fact is the constraint
   * undiluted — and its words need not be the request's, which lexical matching cannot bridge.
   * Null on any endpoint failure: dense scoring is additive, never a request-path error.
   */
  async scoreTexts(query: string, texts: readonly string[], signal?: AbortSignal): Promise<number[] | null> {
    if (!query.trim() || texts.length === 0) return texts.map(() => 0);
    const embedded = await this.embedTexts(query, texts, signal);
    if (!embedded) return texts.length ? null : [];
    if (!query.trim() || texts.length === 0) return texts.map(() => 0);
    const q = quantize(embedded.query);
    return embedded.vectors.map((v) => dot(q, quantize(v)));
  }

  /**
   * The raw vectors of a query and short free-standing texts, embedded in one batch: the reranker's
   * input. Same failure contract as `scoreTexts` — null on any endpoint failure, never a request-path
   * error — and the same empty-input cheap answers.
   */
  async embedTexts(
    query: string,
    texts: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ query: number[]; vectors: number[][] } | null> {
    if (!query.trim()) return { query: [], vectors: texts.map(() => []) };
    try {
      const vectors = await this.embedder.embed(
        [query, ...texts].map((t) => t.slice(0, this.itemChars)),
        signal,
      );
      if (!vectors[0] || vectors.length < texts.length + 1) return null;
      return { query: vectors[0], vectors: vectors.slice(1) };
    } catch {
      return null;
    }
  }

  /**
   * The stored vectors of live items, dequantized (unit-scale: callers renormalize, so the int16 error
   * is noise under the decimal the reranker reads, never a bias). Ids with no entry — never embedded,
   * or hash-mismatched against what the cache holds now — are absent from the map: same read-time
   * validation as the search itself.
   */
  vectorsOf(scope: Scope, items: readonly ContextItem[]): Map<string, number[]> {
    const u = this.users.get(scopeKey(scope));
    const out = new Map<string, number[]>();
    if (!u) return out;
    for (const item of items) {
      const e = u.entries.get(item.id);
      if (!e || e.hash !== hashOf(item)) continue;
      out.set(
        item.id,
        Array.from(e.vector, (x) => x / 32767),
      );
    }
    return out;
  }

  /** Waits for a user's queued embedding backfill (lab coordination; never on a request path). */
  async idle(scope: Scope): Promise<void> {
    const key = scopeKey(scope);
    for (;;) {
      const u = this.users.get(key);
      if (!u || (!u.working && u.queued.size === 0)) return;
      await u.working;
    }
  }

  /** Forget a user's derived vectors, or only the dropped item ids. `accountWide` says the user
   * themselves is gone (not one source of several): judgment fingerprints erase only then, because
   * extraction verdicts — unlike vectors, which the backfill re-derives — are never read again. */
  forget(scope: Scope, ids?: Iterable<string>, accountWide = true): void {
    const key = scopeKey(scope);
    if (!ids) {
      const u = this.users.get(key);
      if (u) {
        u.dead = true;
        u.queued.clear();
      }
      this.users.delete(key);
      // Readiness is per-user state like the vectors: a forgotten user that asks again reports fresh.
      this.coverage.delete(key);
      if (accountWide) this.onNoiseForget?.(scope);
      return;
    }
    const u = this.users.get(key);
    if (!u) return;
    u.forgets++;
    for (const id of ids) {
      // Memory hygiene only: a stale vector resurrected by an embed racing this forget is never scored,
      // because hits are filtered against the live corpus at read time.
      u.entries.delete(id);
      u.queued.delete(id);
    }
  }
}
