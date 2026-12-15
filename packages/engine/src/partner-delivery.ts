import {
  type Citation,
  scopeKey,
  type ContextItem,
  type Feedback,
  type Injection,
  type InjectionMode,
  type Scope,
} from "@eden/protocol";
import { capOldest, decrementCount, reinsert, tokenize, Vocab } from "@eden/primitives";
import { nearDuplicate, type ItemCache, type Sketch } from "./cache";
import { ASK_FAMILY, stemWord } from "./intent";
import { gateOf } from "./conflict";
import { cardNames, CLEARED_STATES, couldClear, type CardNames, STANDING_KINDS, type Card } from "./cards";
import { CONTACT_ASK, forwardDays, NEXT_EVENT, startDay, threadKeyOf } from "./grounding";

/**
 * The sender-position tokens of a mail-shaped item (D2225): the display name's alphabetic words plus the domain's
 * labels but its last, lowercased, read from the header block alone (the lines before the first blank line — a
 * "from" inside the body is quoted text, not a header). An entity the request names matching one of these tokens is
 * evidence of a different order than the same string in the body: "link" the word is in a quarter of the corpus's
 * mail, but a mail FROM Link <notifications@link.com> is the vendor's own — measured on the real corpus, the
 * vendor's sixteen receipts lost every "what did I pay Link" ask to founder threads whose bodies merely contained
 * the common word.
 */
const senderTokensOf = (item: { text?: string; meta?: Record<string, string> }): Set<string> => {
  const head = (item.text ?? "").slice(0, 2_000);
  const blank = head.search(/\n[ \t]*\n/);
  const block = blank >= 0 ? head.slice(0, blank) : head;
  // The structured sender first (D2225): connectors report it in meta — the body-first text of a real mail
  // carries the same line at its tail, where a header-block parse cannot trust it. File-shaped items hold the
  // header block in the text itself and meta stays empty, so the parse is the fallback, not the shape.
  const fromLine = item.meta?.from ?? "";
  const from = fromLine ? [null, fromLine] : /^from:\s*(.+)$/im.exec(block);
  const out = new Set<string>();
  if (!from) return out;
  const line = from[1]!;
  const name = line.split("<")[0]!;
  for (const w of name.toLowerCase().match(/[a-z][a-z'-]{1,30}/g) ?? []) out.add(w.replace(/^['-]+|['-]+$/g, ""));
  const addr = /[\w.+-]{1,64}@([\w-]{1,63}(?:\.[\w-]{1,63}){1,4})/.exec(line);
  if (addr) {
    const labels = addr[1]!.toLowerCase().split(".");
    for (const l of labels.slice(0, -1)) if (l.length >= 2) out.add(l);
  }
  out.delete("");
  return out;
};

/** The entity's alphabetic words, as `senderTokensOf` reads the sender's. */
const entityWords = (e: string): string[] =>
  (e.toLowerCase().match(/[a-z][a-z'-]{1,30}/g) ?? []).map((w) => w.replace(/^['-]+|['-]+$/g, ""));

/** Index of the first entity whose every word appears in the sender position — exact tokens, so "LinkedIn"
 * never matches "link" — or -1 when none does. */
const senderHitOf = (item: { text?: string; meta?: Record<string, string> }, expanded: string[]): number => {
  const tokens = senderTokensOf(item);
  if (tokens.size === 0) return -1;
  return expanded.findIndex((e) => {
    const words = entityWords(e);
    return words.length > 0 && words.every((w) => tokens.has(w));
  });
};
import { Ledger, type LedgerEntry } from "./ledger";
import type { FrozenRecorded, FrozenSession, FrozenUnverifiable } from "./partner-freeze";
import { MAX_FROZEN_SESSIONS, MAX_RECORDED, freezeSession } from "./partner-freeze";
import { citationsOf, PLAN_LEAD } from "./render";
import { memoryStatementKey } from "./memory";
import { contentWords, ENCODER_READ } from "./partner-verdict";
import { priorScore, rerankerScore } from "./tiny-reranker";
import { MAX_PACKET_PARTIES, partiesIn, partyKey } from "./parties";
import { safeLine } from "./line";
import { aliasExpand } from "./settle";
import { contentTermIds, contentTerms, head, isStopword, nearestTerm, termIds } from "./text";
import type { Trace, UsageRecord } from "./trace";
import { distinctiveTokens, type Outstanding } from "./usage";
import { PartnerCore } from "./partner-core";
import type { Copy, Cue, ItemLines, PacketFrame, Recorded, Scored, Session, Undo } from "./partner";
import { scanContactTopic } from "./contact-topic";
import {
  EXPLAIN_TRACES,
  HELD_CHARS,
  MAX_CANDIDATE_BYTES,
  MAX_RECORDED_USERS,
  MAX_SHOWN,
  PLAN_SENT,
  READER_POOL_CAP,
  TIME_WORD,
  UPDATED,
  bulkMail,
  docYears,
  docSpan,
  idNumbers,
  itemLinesOf,
  pairKey,
  sameEntry,
  sameRef,
  sessionKey,
  legacyVersionOf,
  versionOf,
  within,
} from "./partner";

/**
 * `ContextPartner`'s delivery slice (R3, D2019): `takePending`/`explain`/`feedback`, sessions and their lifecycle
 * (`session`, `close`, `freezeEvicted`, `resetContext`), the `recorded`/`outstanding` ledgers and shown marks.
 * Between `PartnerCore` and the observe/ask/check paths because the paths call into these.
 */

/** Enumeration-over-a-window asks ("what does my schedule look like this week?"): the window's events answer
 * them, not the mail sharing their words (D2219). */
export const SYNTHESIS_ASK =
  /\b(schedule|calendar|agenda|diary|list (?:my |all )?(?:meetings?|events?|calls?)|what (?:meetings?|events?|calls?)\b|what(?:'s| is| does| are)\b[^?]{0,40}\b(?:meetings?|events?|on)\b|what(?:'s| is)\b[^?]{0,20}\bcoming up\b|how(?:'s| is) my week|who(?:m)?(?:\s+\w+){0,2}\s+(?:did|do|have|am)\s+i\s+(?:meet|met|meeting)\b|\bany (?:meetings?|events?|calls?)\b|\bwhat did i do\b|(?:do i have|have i got) anything\b|\bhow many\b[^?]{0,20}\b(?:meetings?|events?|calls?)\b|\bwhen\b[^?]{0,15}\b(?:am i|was i|are you|is)\s+(?:free|available)\b|\b(?:am|was) i (?:free|available)\b|\bfree time\b[^?]{0,20}\b(?:meetings?|events?|calendar|schedule|week|month|day)\b|\bmy availability\b)\b/i;

/** Content terms `carry` keeps per delivered item (its title leads, so its most naming terms are kept). */
const DELIVERED_TERMS = 2;

/** How much of a delivered item's text `carry` reads terms from once its title's terms run out. */
export const DELIVERED_TEXT_CHARS = 256;

export interface Built {
  sourceIds: string[];
  /** A requesting turn's situation, when this packet answers one; updates use the activity they are handed into. */
  situation?: string;
  /** The delivered items, for the planner's delivery credit when the injection is handed out (D39). */
  items: { sourceId: string; id: string; version: number }[];
  /** The item copies the agent is actually shown once handed out: an answer's size cut leaves the rest uncredited. */
  handedItems: { id: string; version: number }[];
  text: string;
  /**
   * With `askDedup`: the items and the text the agent is shown, noted as shown (`noteShown`) when the injection is
   * handed out, not when it is built: a queued packet the agent has not taken was shown nothing, and an ask before
   * the agent takes it says its items in full (deep audit 2026-11-05 `ask-shown-before-handed-out`). Cleared once
   * noted.
   */
  shown?: { items: readonly ContextItem[]; text: string; lines?: ItemLines };
  /** With `revisionNotice`: each item's version the agent holds once this is handed out (`noteShown`). */
  copies?: { id: string; sourceId: string; version: number }[];
}

/**
 * Injections awaiting a usage verdict per session; past this the oldest is dropped with no verdict. An ask-only session
 * (an MCP client) sends no events, so nothing it was given can ever show use: counting those as unused would teach the
 * source map that the sources answering its asks are useless.
 */
export const MAX_OUTSTANDING = 64;

export const utf8 = new TextEncoder();

export const PLAN_QUOTE_CHARS = 200;

/** Whether sorted `xs` holds `x`. */
export function sortedHas(xs: Uint32Array | Float64Array, x: number): boolean {
  let lo = 0;
  let hi = xs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = xs[mid]!;
    if (v === x) return true;
    if (v < x) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

/** The adjacent term pairs of `text` (terms the vocabulary does not know are skipped). */
export function pairsOf(text: string, vocab: Vocab): number[] {
  const { ids, n } = termIds(text, vocab, false);
  const out: number[] = [];
  for (let i = 1; i < n; i++) out.push(pairKey(ids[i - 1]!, ids[i]!));
  return out;
}

/** `packetHeedsCheck` (D1450): the reasons of the packets the no-model rule paths make for a request. */
export const RULE_PATHS = ["fallback:", "grounded-", "sources:"];

/** `unverifiable`: how long a held null stands at most, signal or not (a reply lacking the record may be transient). */
export const UNVERIFIABLE_HOLD_MS = 10 * 60_000;

/** Concurrent stream subscribers per session: enough for app processes, bounded against a forgotten-loop client. */
export const MAX_PENDING_WATCHERS = 16;

/** Whether two party sets nest as a thread's participants do (`sameThread`): the smaller inside the larger. */
function partiesNest(a: Set<string>, b: Set<string>): boolean {
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const party of small) if (!big.has(party)) return false;
  return true;
}

/** The best earlier match of the item's own thread in its subject bucket, or -1 when nothing there threads it. */
function threadBest(
  bucket: { k: ReturnType<typeof threadKeyOf>; matched: number }[],
  kx: ReturnType<typeof threadKeyOf>,
): number {
  let best = -1;
  for (const y of bucket) {
    if (partiesNest(kx.parties, y.k.parties) && y.matched > best) best = y.matched;
  }
  return best;
}

/**
 * One thread seats once (D2309), exactly as the pairwise scan read it (D2320): threading needs equal subjects, so
 * each item's scan reads only its own subject bucket, and every item's key is computed once — measured on a real
 * mailbox, the pairwise rescan over the contact lane's widened candidacy (thousands where dozens sat before) cost
 * 5.4s of a 5.7s enumeration ask. An empty subject or party set never threads, exactly as `sameThread` never did.
 */
function collapseThreads(deduped: Scored[]): Scored[] {
  type ThreadKey = ReturnType<typeof threadKeyOf>;
  const keyOf = new Map<unknown, ThreadKey>();
  const keyOfItem = (item: Scored["item"]): ThreadKey => {
    let k = keyOf.get(item);
    if (k === undefined) keyOf.set(item, (k = threadKeyOf(item)));
    return k;
  };
  const bySubject = new Map<string, { k: ThreadKey; matched: number }[]>();
  const kept: Scored[] = [];
  for (const x of deduped) {
    const kx = keyOfItem(x.item);
    if (kx.subject === "" || kx.parties.size === 0) {
      kept.push(x);
      continue;
    }
    const bucket = bySubject.get(kx.subject) ?? [];
    const best = threadBest(bucket, kx);
    bucket.push({ k: kx, matched: x.matched });
    bySubject.set(kx.subject, bucket);
    if (best < 0 || x.matched > best) kept.push(x);
  }
  return kept;
}

/**
 * Whether the party string reads as the user themself (D2318): their whole name, or their first name anywhere in
 * it at three letters or more — the address's own local part ("kaiav.nihalani@") never spells the bare first
 * name before its @, so the test reads the party whole rather than a `<first@` shape.
 */
function ownPartyOf(party: string, selfLow: string, first: string): boolean {
  return party.includes(selfLow) || (first.length >= 3 && party.includes(first));
}

export abstract class PartnerDelivery extends PartnerCore {
  private pendingWatchers = new Map<string, Set<(pending: number) => void>>();

  /**
   * Wakes a subscriber when this session's slow-path queue gains a packet. Watching never creates, drains or keeps a
   * session; the notice is only a count, with the packet left for `/v1/pending` so a dropped stream cannot lose it.
   * An already nonempty queue is notified asynchronously.
   */
  watchPending(ref: Scope & { sessionId: string }, listener: (pending: number) => void): (() => void) | null {
    const key = sessionKey(ref);
    let watchers = this.pendingWatchers.get(key);
    if ((watchers?.size ?? 0) >= MAX_PENDING_WATCHERS) return null;
    if (!watchers) this.pendingWatchers.set(key, (watchers = new Set()));
    watchers.add(listener);
    const pending = this.sessions.get(key)?.pending.length ?? 0;
    if (pending > 0) {
      queueMicrotask(() => {
        if (this.pendingWatchers.get(key)?.has(listener)) listener(pending);
      });
    }
    return () => {
      const current = this.pendingWatchers.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.pendingWatchers.delete(key);
    };
  }

  /** Wakes any stream subscriber. The queue remains the delivery owner; a wake can mean "check whether work is due". */
  protected wakePending(s: Session): void {
    const watchers = this.pendingWatchers.get(s.key);
    if (!watchers) return;
    for (const watcher of watchers) {
      try {
        watcher(s.pending.length);
      } catch {
        // A stream write failure is cleaned up by its own socket; it must never break context delivery.
      }
    }
  }

  /** Queues a slow-path packet and wakes any stream subscriber. */
  protected queuePending(s: Session, injection: Injection): void {
    s.pending.push(injection);
    this.wakePending(s);
  }

  protected abstract dropCheckedOut(s: Session): void;
  protected abstract watchCopies(s: Session, copies: readonly Copy[]): void;
  protected abstract withoutCoveredUpdates(batch: Injection[]): Injection[];
  protected abstract currentLast(s: Session, batch: Injection[]): Injection[];
  protected abstract unwatch(s: Session): void;
  protected abstract override sessionSnapshot(scope: Scope): FrozenSession[] | null;
  protected abstract override putFrozenSessions(user: string, list: FrozenSession[]): void;
  protected abstract inForce(s: Session, before: number): CardNames[];
  protected abstract checkedOut(s: Session): ((item: ContextItem) => boolean) | null;
  protected abstract unact(s: Session): void;
  protected abstract recordedOf(scope: Scope): Map<string, Recorded> | undefined;
  protected abstract override recordedSnapshot(scope: Scope): FrozenRecorded[] | null;
  protected abstract override unverifiableSnapshot(key: string): FrozenUnverifiable | null;
  protected abstract peopleOf(s: Session, cue: Cue): string[];
  protected abstract readAt(s: Session, item: ContextItem, now: number): number;
  protected abstract noteShown(s: Session, items: readonly ContextItem[], text: ItemLines): void;
  protected abstract build(
    s: Session,
    scored: Scored[],
    mode: InjectionMode,
    reason: string,
    cue: Cue,
    parent: number,
    shown?: string,
    frame?: PacketFrame,
    undoWas?: Map<string, LedgerEntry | undefined>,
    cardNotes?: ReadonlyMap<string, string>,
  ): Injection;
  protected abstract usage(u: UsageRecord): void;

  /**
   * A push packet withdrawn before the agent took it (`readerPushBehind`'s second reading): its items go back to what
   * the session's ledger held before it (an earlier delivery and its version stand; an item never delivered is fresh
   * again), and their sketches leave the near-duplicate memory, so what the second reading does not deliver again
   * stays deliverable. An entry marked since by another delivery that recorded something else is left as it is.
   */
  protected withdraw(s: Session, prev: Injection): void {
    const undo = this.undoable.get(prev);
    if (!undo) return;
    this.undoable.delete(prev);
    for (const [id, u] of undo) {
      if (!sameEntry(u.set, s.ledger.entry(id))) continue;
      s.ledger.restore(id, u.was);
      if (!u.sketch) continue;
      const at = s.delivered.findIndex((d) => d.sketch === u.sketch);
      if (at >= 0) s.delivered.splice(at, 1);
    }
  }

  /**
   * The session's last decisions (at most `EXPLAIN_TRACES`, oldest first), the traces `onTrace` receives: why Eden
   * spoke or stayed silent, with no content (D56, D277). Reads only; a session that ended or was forgotten has none.
   * Copies: changing one changes nothing held.
   */
  explain(ref: Scope & { sessionId: string }): Trace[] {
    return (this.sessions.get(sessionKey(ref))?.traces ?? []).map((t) => ({
      ...t,
      itemIds: [...t.itemIds],
      // A plan's shapes are an array of their own: a shallow copy shared them with the held trace (audit A11).
      ...(t.plans ? { plans: t.plans.map((p) => ({ ...p, shapes: [...p.shapes] })) } : {}),
    }));
  }

  /**
   * Injections the slow path queued for a session, oldest first. Integrations that poll call this. `shadow`: taken but
   * not handed to an agent (see `observe`).
   */
  takePending(ref: Scope & { sessionId: string }, options: { shadow?: boolean; stream?: boolean } = {}): Injection[] {
    // A direct `collect` immediately precedes the agent's own model call even when its drain is empty.
    if (!options.shadow && !options.stream) this.deps.cards?.foreground(ref);
    const s = this.sessions.get(sessionKey(ref));
    if (!s) return [];
    this.checkPlans(s);
    // What the agent reads last about an item is its current copy (D232): a packet with a copy the cache has since
    // replaced goes before the packets that render current copies, and an update made stale by a packet of the batch
    // that renders the current copy is dropped. Queue order holds otherwise.
    this.dropRemovedPending(s);
    this.dropCheckedOut(s);
    this.dropHandedPending(s);
    const out = this.currentLast(s, this.withoutCoveredUpdates(s.pending.splice(0)));
    // A stream-triggered drain is not itself generation context collection: only a packet worth answering pauses
    // background extraction for the model step that may follow it.
    if (!options.shadow && options.stream && out.length > 0) this.deps.cards?.foreground(ref);
    if (!options.shadow) for (const injection of out) this.handOut(s, injection);
    return out;
  }

  /**
   * `packetHeedsCheck` (D1450): a rule path's packet (`RULE_PATHS`), made for the session's current request, whose
   * every item that request's push check turned down. Never the candidates' own packet (a check that failed open or
   * came late left them), an update, a plan alert, an ask's follow-up or the fast path's.
   */
  protected allCheckedOut(s: Session, packet: Injection, out = this.checkedOut(s)): boolean {
    if (!out || packet.mode !== "proactive" || packet.citations.length === 0) return false;
    if (!RULE_PATHS.some((prefix) => packet.reason.startsWith(prefix))) return false;
    if (this.madeFor.get(packet) !== s.requests) return false;
    const now = this.now();
    return packet.citations.every((c) => {
      const item = this.deps.cache.get(s.scope, c.itemId, now);
      return !!item && out(item);
    });
  }

  /** Records what delivery marked in `s` for an untaken withdrawal to undo; true when anything was kept. */
  protected keepUndo(
    s: Session,
    injection: Injection,
    scored: readonly Scored[],
    was: ReadonlyMap<string, LedgerEntry | undefined>,
  ): boolean {
    const undo: Undo = new Map();
    for (const x of scored) {
      const set = s.ledger.entry(x.item.id);
      const before = was.get(x.item.id);
      if (!set || sameEntry(set, before)) continue;
      undo.set(x.item.id, { was: before, set, sketch: x.sketch });
    }
    if (undo.size === 0) return false;
    this.undoable.set(injection, undo);
    return true;
  }

  /** `packetHeedsCheck` (D1450): the decision not to hand a packet, traced (ids only), so `explain` says why. */
  protected traceHeld(s: Session, packet: Injection): void {
    this.trace(s, {
      sessionId: s.id,
      turn: s.turn,
      event: "user_message",
      decision: "silent",
      reason: "push check turned it down",
      latencyMs: 0,
      sourceCalls: 0,
      modelCalls: 0,
      costUsd: 0,
      itemIds: packet.citations.map((c) => c.itemId),
    });
  }

  /**
   * A queued packet that cites an item since removed at its source (`sourceRemoved`, D126) is not handed out: the agent
   * would read a deleted item as current. Found by the engine fuzz harness (`fuzz.test.ts`, audit A5): the removal
   * cleared the cache, the sync's records and held pages, but not packets already queued. The packet goes whole (its
   * text cannot lose one item safely: folding and framing span items); what its delivery marked is undone where an undo
   * was kept, as for a withdrawn packet, and otherwise its other items stay marked (silence over a repeat).
   */
  protected dropRemovedPending(s: Session): void {
    if (s.pending.length === 0) return;
    const now = this.now();
    for (let k = s.pending.length - 1; k >= 0; k--) {
      const packet = s.pending[k]!;
      if (!packet.citations.some((c) => this.deps.cache.isHeldGone(s.scope, c.itemId, now))) continue;
      s.pending.splice(k, 1);
      this.withdraw(s, packet);
    }
  }

  /**
   * Drops a queued packet whose every item the agent was already handed through another path (D2214): the
   * synchronous reply to the very request the push was still settling for, or an ask's answer. The measured
   * benchmark waste was exactly this — one packet handed in the reply and again in the pending poll. `s.handed`
   * holds only what a handed packet actually rendered, so an item its budget cut never counts as seen. Only the
   * same copy is covered: a packet built from a corrected version still goes. So do `updated:` packets and
   * `plan:` alerts, whose one repeat is intentional (D2010).
   */
  protected dropHandedPending(s: Session): void {
    if (s.pending.length === 0 || s.handed.size === 0) return;
    for (let k = s.pending.length - 1; k >= 0; k--) {
      const packet = s.pending[k]!;
      if (packet.reason.startsWith(UPDATED) || packet.reason.startsWith("plan:")) continue;
      const versions = new Map((this.built.get(packet)?.items ?? []).map((i) => [i.id, i.version]));
      if (
        packet.citations.length > 0 &&
        packet.citations.every((c) => {
          const handed = s.handed.get(c.itemId);
          return handed !== undefined && (!versions.has(c.itemId) || versions.get(c.itemId) === handed);
        })
      )
        s.pending.splice(k, 1);
    }
  }

  /**
   * Keeps an evicted session's delivery knowledge in `restoredSessions`: the agent may continue the same
   * sessionId, and a session created for it is seeded like a thawed one, so nothing already handed is delivered
   * again (D1999).
   */
  private freezeEvicted(s: Session): void {
    const f = freezeSession(s);
    if (!f) return;
    const user = scopeKey(s.scope);
    const list = (this.restoredSessions.get(user) ?? []).filter((x) => x.sessionId !== s.id);
    list.push(f);
    this.putFrozenSessions(user, list.slice(-MAX_FROZEN_SESSIONS));
  }

  /**
   * Hands a user to the process that now owns them (D992: a machine joined or left, or a machine's child count
   * changed): their sessions end, their state is written with their sync state and source-map rows (`release`), and
   * everything this process held for them goes as on `forget`, except the blob just written. The rows are deleted here
   * only once they are in that blob. Returns whether the blob was written (false when not persisting: the new owner
   * then starts the user over, as before D992).
   */
  release(scope: Scope, write = true): boolean {
    const key = scopeKey(scope);
    // Take the sessions' delivery knowledge before closing them: `close` drops them from `userSessions`.
    this.frozenPending.set(key, this.sessionSnapshot(scope));
    for (const s of [...this.sessions.values()]) if (scopeKey(s.scope) === key) this.close(s, false);
    this.frozenRecorded.set(key, this.recordedSnapshot(scope) ?? []);
    this.recorded.get(scope.tenantId)?.delete(key);
    // The probe economy's learned rates and arms too: `save` runs inside `cache.release`, after
    // `economy.forget` below, so the snapshot must be taken first (D2001).
    this.frozenEconomy.set(key, this.economy.snapshot(scope));
    this.frozenYields.set(key, this.yields?.snapshot(scope) ?? null);
    this.frozenUnverifiable.set(key, this.unverifiableSnapshot(key));
    const written = this.deps.cache.release(scope, write);
    this.frozenPending.delete(key);
    this.frozenRecorded.delete(key);
    this.frozenEconomy.delete(key);
    this.frozenYields.delete(key);
    this.frozenUnverifiable.delete(key);
    this.restoredSessions.delete(key);
    this.unverifiable.delete(key);
    // Rows go once they are in the blob, or when another machine holds newer ones (a drop, `write` false).
    if (written || !write) this.deps.sourceMap.forget(scope);
    this.fanout.forget(scope);
    this.deps.planner?.forget(scope);
    this.economy.forget(scope);
    this.yields?.forget(scope);
    this.sync?.forget(scope);
    this.deps.cards?.forget(scope);
    this.deps.reader?.forget(scope);
    this.deps.checker?.forget(scope);
    return written;
  }

  /**
   * `partyCheck` (D375): notes the identifiers a text handed to the agent showed (digests only), each with the cited
   * item whose text holds it, so `partyFinding` can tell a party Eden's packets supplied. An ask's answer is the text
   * the agent receives, not its injection's own rendering (`deliver`'s `shown`), so `ask` notes it itself.
   */
  protected notePacketParties(s: Session, text: string, citations: readonly Citation[]): void {
    const found = partiesIn(text, true);
    if (found.length === 0) return;
    const map = (s.packetParties ??= new Map());
    const cited = citations
      .map((c) => this.deps.cache.get(s.scope, c.itemId, this.now()))
      .filter((i): i is ContextItem => i !== null);
    // Each cited item's identifiers, read once and only when a party reaches it.
    const norms: (Set<string> | undefined)[] = [];
    const holds = (n: number, norm: string) =>
      (norms[n] ??= new Set(partiesIn(`${cited[n]!.title}\n${cited[n]!.text}`).map((q) => q.norm))).has(norm);
    for (const p of found) {
      const k = partyKey(p.norm);
      const holder = cited.find((_, n) => holds(n, p.norm));
      reinsert(map, k, holder?.id ?? "");
    }
    capOldest(map, MAX_PACKET_PARTIES);
  }

  /**
   * The push's pool: the ranking's first `askReaderPool` distinct items, and their cards. `pushGate` and the plan
   * alerts (`checkPlans`) share it. `pushStateFilter` (F2, trial): an item carded none because a constraint was
   * lifted, met or superseded leaves the pool, and the next ranked item takes its seat; cards are then read for the
   * whole ranking (one lookup an item). It stays when one of the user's constraint cards is one it could clear
   * (`couldClear`, D1456).
   */
  protected pushPool(
    s: Session,
    ranked: readonly Scored[],
    before: number,
  ): { pool: Scored[]; cards: Map<string, Card> } {
    const pool: Scored[] = [];
    const seen = new Set<string>();
    const cap = Math.max(0, Math.min(this.config.askReaderPool, READER_POOL_CAP));
    const enricher = this.config.cards ? this.deps.cards : undefined;
    const states =
      enricher && this.config.pushStateFilter && ranked.length > 0
        ? enricher.cardsOf(
            s.scope,
            ranked.map((x) => x.item.id),
            before,
          )
        : null;
    let inForce: CardNames[] | undefined;
    for (const x of ranked) {
      if (pool.length >= cap) break;
      if (seen.has(x.item.id)) continue;
      seen.add(x.item.id);
      // Only a none card: an item that announces the new state of affairs (a retimed flight, a claim already paid) is
      // carded already-done or status-change and is the fact in force, though it says an earlier one was superseded.
      const card = states?.get(x.item.id);
      // A lift notice stays beside the hold it could lift (D1456): without it the check would read the hold alone.
      if (card?.kind === "none" && card.state && CLEARED_STATES.has(card.state)) {
        inForce ??= this.inForce(s, before);
        const names = cardNames(card);
        if (!inForce.some((c) => couldClear(names, c))) continue;
      }
      pool.push(x);
    }
    const cards =
      states ??
      (enricher && pool.length > 0
        ? enricher.cardsOf(
            s.scope,
            pool.map((x) => x.item.id),
            before,
          )
        : new Map<string, Card>());
    return { pool, cards };
  }

  /**
   * `planConflict` (D301), at a take: the items stored since the last one, checked against the session's acting
   * requests. An item no packet has handed the session that would have been among such a request's candidates (the
   * first `pushCandidates` of its pool, `rank`'s first `askReaderPool` distinct items, bulk mail out, a pool with an
   * item that passes `readerGate`'s constraint test, its card included: `candidatesOf`'s rule) is queued, one packet
   * per request. Built at once from the cached copy, the one the source just gave
   * (nothing to re-read), except a copy a change signal has put in doubt, which waits for a later take. Said once per
   * session (`planSent`). Index lookups only: at most
   * `PLAN_REQUESTS` a take, and only when something new was stored.
   */
  protected checkPlans(s: Session): void {
    const waiting = s.planNew;
    if (!this.config.planConflict || s.closed || !s.acted) return;
    const sent = s.planSent;
    // D2010: an alert said once repeats once at a request past the one it was sent on — while the copy is still
    // the one the session holds (not `isFresh`: the alert's own delivery marks it read). `at` counts requests,
    // not turns: a tool result's take must not spend the repeat before the next request arrives.
    const repeats = sent === undefined ? false : [...sent.values()].some((m) => m.n === 1 && m.at < s.requests);
    if ((!waiting || waiting.size === 0) && !repeats) return;
    const now = this.now();
    const sentMap = (s.planSent ??= new Map());
    // A copy a change signal has put in doubt since it was read (D126's `doubted`) waits for a later take, when the
    // poll the signal starts has stored the current one; a held-gone id is not in the cache. A re-stored copy of an
    // item said once counts as its repeat; one said twice is never said again.
    const fresh = new Set<string>();
    const later: string[] = [];
    const enricher = this.config.cards ? this.deps.cards : undefined;
    for (const id of waiting ?? []) {
      const it = this.deps.cache.get(s.scope, id, now);
      if (!it || (sentMap.get(id)?.n ?? 0) >= 2 || !s.ledger.isFresh(id, s.turn)) continue;
      // A card still being extracted can change this copy from a constraint into a clearance (`pushStateFilter`).
      // Leave it waiting for the wake its extraction schedules rather than judging it with the lexical gate early.
      if (enricher?.cardPending(s.scope, it) || (this.config.verifyDelivery && this.doubted(s, it))) later.push(id);
      else fresh.add(id);
    }
    waiting?.clear();
    if (waiting) for (const id of later) waiting.add(id);
    for (const [id, mark] of sentMap) {
      if (mark.n !== 1 || mark.at >= s.requests || fresh.has(id)) continue;
      const it = this.deps.cache.get(s.scope, id, now);
      if (it && !(this.config.verifyDelivery && this.doubted(s, it))) fresh.add(id);
    }
    if (fresh.size === 0) return;
    const said = new Set<string>();
    for (const cue of s.acted) {
      // The push's own pool (`pushPool`, with `pushStateFilter`): a clearance that arrives late is no alert either.
      const { pool, cards } = this.pushPool(s, this.rank(s, cue, { ignoreLedger: true }), now);
      // The candidates' rule (`candidatesOf`): the pool holds something that could constrain the request, and the new
      // item is among its first `pushCandidates` (bulk mail out), as it would have been had it been there then.
      const deferred = new Set(later);
      const top = pool
        .filter((x) => !bulkMail(x.item) && !deferred.has(x.item.id))
        .slice(0, Math.max(1, this.config.pushCandidates));
      const hits = top.filter((x) => fresh.has(x.item.id) && !said.has(x.item.id));
      if (hits.length === 0) continue;
      if (!pool.some((x) => !deferred.has(x.item.id) && this.constraintLike(x, cards))) continue;
      const bearing = hits;
      for (const x of bearing) {
        said.add(x.item.id);
        const mark = sentMap.get(x.item.id);
        sentMap.set(x.item.id, { n: (mark?.n ?? 0) + 1, at: s.requests });
        capOldest(sentMap, PLAN_SENT);
      }
      // The user's own (redacted) words, on one line, their double quotes made single so the quote cannot be closed
      // and the rest read as Eden's voice.
      const lead = `${PLAN_LEAD} "${safeLine(head(cue.raw, PLAN_QUOTE_CHARS)).replace(/["“”]/g, "'")}"`;
      const packet = this.deliver(s, bearing, "proactive", `plan:${cue.id}`, cue, undefined, {
        lead,
        itemBytes: Math.min(this.config.compactItemBytes, MAX_CANDIDATE_BYTES),
        maxBytes: Math.max(this.config.maxInjectionBytes, 400 + PLAN_QUOTE_CHARS + bearing.length * 2_120),
      });
      this.queuePending(s, packet);
      this.trace(s, {
        sessionId: s.id,
        turn: s.turn,
        event: "source_change",
        decision: "sources",
        reason: packet.reason,
        latencyMs: 0,
        sourceCalls: 0,
        modelCalls: 0,
        costUsd: 0,
        itemIds: packet.citations.map((c) => c.itemId),
      });
    }
  }

  /**
   * `readerGate`'s test of one candidate: whether it could constrain a request (a card of a constraint kind, a state
   * change or a thing done, or constraint wording; an arranged visit with `readerGateVisits`). Bulk mail never does.
   */
  protected constraintLike(x: Scored, cards: ReadonlyMap<string, Card>): boolean {
    if (bulkMail(x.item)) return false;
    // A memory-lane seat is constraint-like by construction: facts are written only from
    // constraint-bearing cards, their statement is the constraint, and it need not carry the deontic
    // wording `gateOf` reads for — without this the check never runs when the seat stands alone. The
    // flag, not the id: a source legitimately named "memory" would collide with the prefix.
    if (x.memoryFact) return true;
    const card = cards.get(x.item.id);
    if (card && (STANDING_KINDS.has(card.kind) || card.kind === "status-change" || card.kind === "already-done")) {
      return true;
    }
    return gateOf(x.item, this.config.readerGateVisits);
  }

  /**
   * Explicit feedback from an integration that knows whether the agent used an injection. It wins over inference:
   * if usage was already inferred (or the injection already counted as unused), the recorded outcome is corrected.
   * Returns false when the injection is unknown (never handed out, or its session is gone).
   */
  feedback(f: Feedback): boolean {
    const scope = { tenantId: f.tenantId, userId: f.userId };
    const s = this.sessions.get(sessionKey(f));
    const o = s?.outstanding.get(f.injectionId);
    if (s && o) {
      s.outstanding.delete(f.injectionId);
      this.record(scope, f.injectionId, o.sourceIds, o.situation, f.used, {
        sessionId: f.sessionId,
        how: "explicit",
        bytes: o.bytes,
      });
      return true;
    }
    // The session may have ended (and counted the injection unused): the user's record outlives it.
    const r = this.recordedOf(scope)?.get(f.injectionId);
    if (!r) return false;
    const explicitUsage = () =>
      this.usage({
        sessionId: r.sessionId,
        injectionId: f.injectionId,
        used: f.used,
        how: "explicit",
        sourceIds: r.sourceIds,
        injectionBytes: r.bytes,
      });
    if (r.pending === true) {
      // Judged by nothing yet (a `context_reset` kept it): the verdict records, it does not correct (D2006).
      r.pending = undefined;
      r.used = f.used;
      for (const sourceId of r.sourceIds) this.deps.sourceMap.recordOutcome(scope, r.situation, sourceId, f.used);
      explicitUsage();
      return true;
    }
    if (r.used !== f.used) {
      for (const sourceId of r.sourceIds) this.deps.sourceMap.correctOutcome(scope, r.situation, sourceId, f.used);
      r.used = f.used;
      explicitUsage();
    }
    return true;
  }

  // ── sessions ──

  protected session(e: Scope & { sessionId: string }): Session {
    const key = sessionKey(e);
    const now = this.now();
    const existing = this.sessions.get(key);
    if (existing) {
      // Re-insert so Map order is least recently active first, for idle sweeps and eviction.
      reinsert(this.sessions, key, existing);
      existing.lastActive = now;
      return existing;
    }
    // Integrations do not always send session_end. Idle sessions are dropped, and each tenant has its own cap, so
    // one tenant opening sessions can never push out another's.
    for (const s of this.sessions.values()) {
      if (now - s.lastActive < this.config.sessionIdleMs) break;
      this.freezeEvicted(s);
      this.close(s, false);
    }
    if ((this.perTenant.get(e.tenantId) ?? 0) >= this.config.maxSessionsPerTenant) {
      for (const s of this.sessions.values()) {
        if (s.scope.tenantId !== e.tenantId) continue;
        this.freezeEvicted(s);
        this.close(s, false);
        break;
      }
    }
    const s: Session = {
      scope: { tenantId: e.tenantId, userId: e.userId },
      id: e.sessionId,
      key,
      turn: 0,
      requests: 0,
      traces: [],
      lastActive: now,
      window: [],
      agentHas: [],
      vocab: new Vocab(256),
      seen: new Set(),
      ledger: new Ledger(this.config.ledgerCooldownTurns),
      handed: new Map(),
      delivered: [],
      outstanding: new Map(),
      pending: [],
      cues: new Map(),
      situation: "general",
      inflight: null,
      abort: new AbortController(),
      closed: false,
    };
    this.sessions.set(key, s);
    const user = scopeKey(s.scope);
    let mine = this.userSessions.get(user);
    if (!mine) this.userSessions.set(user, (mine = new Set()));
    mine.add(s);
    // A user back from a frozen blob (a daemon respawned between turns): its sessions' knowledge of what was
    // already handed comes with it, so nothing is delivered twice across the restart.
    const frozen = this.restoredSessions.get(user);
    if (frozen) {
      // Only the session the blob continues is seeded: a new conversation's agent never held those items, so
      // their marks would suppress context it never saw (BUG_0001).
      for (const f of frozen) {
        if (f.sessionId !== s.id) continue;
        s.ledger.seed(f.ledger, f.turn);
        for (const d of f.delivered) {
          s.delivered.push({ ...d, refs: new Set(d.refs), terms: [...d.terms], years: [...d.years], turn: 0 });
        }
        for (const [id, version] of f.handed ?? []) s.handed.set(id, version);
        capOldest(s.handed, MAX_SHOWN);
        // Injections still awaiting a use verdict ride along: the agent may still act on them, and the source
        // map's learning must not lose the deliveries a respawn interrupted. Turn re-anchored like the ledger's.
        // Seeding consumes them: the live session owns the verdicts now, and a stale copy kept in `restoredSessions`
        // would re-seed an evicted-then-reopened session — a judged injection then counts a second outcome (a later
        // session_end learns it again as "ended", or feedback records it twice).
        for (const o of f.outstanding ?? []) {
          if (s.outstanding.size >= MAX_OUTSTANDING || s.outstanding.has(o.injectionId)) break;
          s.outstanding.set(o.injectionId, {
            injectionId: o.injectionId,
            sourceIds: [...o.sourceIds],
            situation: o.situation,
            bytes: o.bytes,
            warning: o.warning,
            tokens: new Set(o.terms.map((t) => s.vocab.intern(t))),
            deliveredTurn: o.deliveredTurn - f.turn,
          });
        }
        f.outstanding = [];
      }
      if (s.delivered.length > 200) s.delivered.splice(0, s.delivered.length - 200);
    }
    this.perTenant.set(e.tenantId, (this.perTenant.get(e.tenantId) ?? 0) + 1);
    return s;
  }

  /**
   * Ends a session. `learn` is true only for a real session_end: then injections the agent never showed use of count
   * as unused. Eviction and forget learn nothing, since the session did not run its course.
   */
  /**
   * `context_reset` (A3, D2006): the agent's transcript was compacted — the items this session showed it are gone
   * from its context. The delivery marks clear (the ledger's delivered/versions/shown, the near-duplicate
   * `delivered` list, `agentHas`, the party digests and shown words, the plan alerts already sent), so a later
   * packet or answer may show the same items again. The cue cooldown goes too: it suppresses a repeated request's
   * lookup as "already served", which the reset made false — an identical re-asked request must look up and deliver
   * again. `outstanding` drops quietly — a compaction is no use-verdict on what was shown — while request numbering
   * (`s.requests`), learned economy (`pushRead`/`pushChecks`/`checks`) and queued packets stand: they are not the
   * agent's memory of a delivery.
   */
  protected resetContext(s: Session): void {
    s.ledger.reset();
    s.handed.clear();
    s.cues.clear();
    s.delivered = [];
    s.agentHas = [];
    // Shown but judged by nothing: kept for a later correction, with no outcome recorded — a compaction is no
    // verdict on what was shown (feedback on it lands fresh in `feedback`).
    for (const [id, o] of s.outstanding) {
      // No verdict — a compaction scores nothing — but the bytes were handed: a `reset` record keeps the packet in
      // the digest's accounting (C1) while the pending row waits for a later correction.
      this.recordPendingOutstanding(s.scope, s.id, id, o, "reset");
    }
    s.outstanding.clear();
    s.checked?.clear();
    s.packetParties?.clear();
    s.shown?.clear();
    s.planSent?.clear();
  }

  protected close(s: Session, learn: boolean): void {
    if (s.closed) return;
    s.closed = true;
    s.abort.abort();
    if (learn) {
      for (const [id, o] of s.outstanding) {
        // A held warning's job is the block: ending unused is not its sources' failure — emit
        // the record's accounting with no outcome on them (the quiet path a reset takes).
        this.recordOutstandingOutcome(s.scope, s.id, id, o, false, "ended");
      }
    }
    s.outstanding.clear();
    s.pending.length = 0;
    s.window.length = 0;
    s.agentHas.length = 0;
    this.deps.budget.endSession(s.key);
    // The reader reserves on a Budget of its own, by the same session key.
    this.deps.reader?.endSession(s.key);
    this.deps.checker?.endSession(s.key);
    this.sessions.delete(s.key);
    const user = scopeKey(s.scope);
    const mine = this.userSessions.get(user);
    if (mine?.delete(s) && mine.size === 0) this.userSessions.delete(user);
    this.unwatch(s);
    this.unact(s);
    decrementCount(this.perTenant, s.scope.tenantId);
  }

  // ── usage learning ──

  /** Starts usage tracking: from the moment the agent actually receives an injection, against what it had seen. */
  protected handOut(s: Session, injection: Injection): void {
    const built = this.built.get(injection);
    // `sourceYield` (D505): an item of a source reached the agent, so the source's run of unused reads ends.
    if (built && this.yields && !s.closed) this.yields.used(s.scope, built.sourceIds, this.now());
    if (this.config.partyCheck && injection.reason !== "action-party" && injection.reason !== "ask") {
      this.notePacketParties(s, injection.text, injection.citations);
    }
    // Every path that gives the agent an injection comes through here: what it was shown is noted first, before the
    // usage tracking's early returns (an injection already tracked or recorded was still shown).
    if (built) {
      for (const { id, version } of built.handedItems) {
        s.handed.delete(id);
        s.handed.set(id, version);
      }
      capOldest(s.handed, MAX_SHOWN);
    }
    if (built?.shown) {
      this.noteShown(s, built.shown.items, built.shown.lines ?? itemLinesOf(built.shown.text.split("\n")));
      built.shown = undefined;
    }
    if (built?.copies) {
      this.watchCopies(s, built.copies);
      built.copies = undefined;
    }
    if (!built || s.outstanding.has(injection.id)) return;
    if (this.recordedOf(s.scope)?.has(injection.id)) return;
    s.outstanding.set(injection.id, {
      injectionId: injection.id,
      sourceIds: built.sourceIds,
      situation: built.situation ?? s.situation,
      // The handed bytes (C1): the usage record names them so the digest can price the agent's re-reads.
      bytes: utf8.encode(injection.text).byteLength,
      tokens: (() => {
        const { ids, n } = termIds(built.text, s.vocab, true);
        return distinctiveTokens(ids, n, s.seen, s.vocab);
      })(),
      deliveredTurn: s.turn,
    });
    // Usage expires by turns, and only events move turns: a session that only asks would hold every answer forever.
    capOldest(s.outstanding, MAX_OUTSTANDING);
    // The shape that retrieved each item learns it was worth delivering, once the agent has it (D18, D39).
    for (const i of built.items) this.deps.planner?.creditDelivery(s.scope, i.sourceId, i.id);
  }

  /** A handed packet's pending no-outcome accounting: the bytes are recorded, its sources are not blamed. */
  protected recordPendingOutstanding(
    scope: Scope,
    sessionId: string,
    injectionId: string,
    o: Pick<Outstanding, "sourceIds" | "situation" | "bytes">,
    how: UsageRecord["how"],
  ): void {
    this.usage({
      sessionId,
      injectionId,
      used: false,
      how,
      sourceIds: o.sourceIds,
      injectionBytes: o.bytes,
    });
    this.recordRow(scope, injectionId, {
      sourceIds: o.sourceIds,
      situation: o.situation,
      pending: true,
      used: false,
      sessionId,
      bytes: o.bytes,
    });
  }

  /** A finished outstanding delivery's accounting: an unused warning stays pending, anything else is a verdict. */
  protected recordOutstandingOutcome(
    scope: Scope,
    sessionId: string,
    injectionId: string,
    o: Pick<Outstanding, "sourceIds" | "situation" | "bytes" | "warning">,
    used: boolean,
    how: UsageRecord["how"],
  ): void {
    if (o.warning && !used) this.recordPendingOutstanding(scope, sessionId, injectionId, o, how);
    else this.record(scope, injectionId, o.sourceIds, o.situation, used, { sessionId, how, bytes: o.bytes });
  }

  protected record(
    scope: Scope,
    injectionId: string,
    sourceIds: string[],
    situation: string,
    used: boolean,
    report: { sessionId: string; how: UsageRecord["how"]; bytes?: number },
  ): void {
    this.usage({
      sessionId: report.sessionId,
      injectionId,
      used,
      how: report.how,
      sourceIds,
      injectionBytes: report.bytes,
    });
    for (const sourceId of sourceIds) this.deps.sourceMap.recordOutcome(scope, situation, sourceId, used);
    this.recordRow(scope, injectionId, {
      sourceIds,
      situation,
      used,
      sessionId: report.sessionId,
      bytes: report.bytes,
    });
  }

  /** A row in `recorded`, under the same per-user and per-tenant caps `record` enforces. */
  protected recordRow(scope: Scope, injectionId: string, row: Recorded): void {
    const key = scopeKey(scope);
    const tenant = this.recorded.get(scope.tenantId) ?? new Map<string, Map<string, Recorded>>();
    this.recorded.set(scope.tenantId, tenant);
    const mine = tenant.get(key) ?? new Map<string, Recorded>();
    reinsert(tenant, key, mine); // Re-insert: least recently recorded user first.
    mine.set(injectionId, row);
    capOldest(mine, MAX_RECORDED);
    capOldest(tenant, MAX_RECORDED_USERS);
  }

  // ── retrieval ──

  /**
   * The user's own outbound items' ids (`contactLane`, D2318): sent mail with someone else in the recipients —
   * self-addressed mail (a note to oneself, an agent's own report) is no contact, and the address's own local
   * part ("kaiav.nihalani@") never spells the bare first name before its @, so the party test reads the whole
   * string. Empty when no own name stands out: there is no lane without it.
   */
  private outboundOf(s: Session, cache: ItemCache): Set<string> {
    const out = new Set<string>();
    const self = cache.selfOf(s.scope);
    if (!self) return out;
    const selfLow = self.toLowerCase();
    const first = selfLow.split(" ")[0]!;
    for (const item of cache.liveItems(s.scope, this.now())) {
      const from = item.meta?.from ?? "";
      if (!from || !item.meta?.to) continue;
      if (!ownPartyOf(from.toLowerCase(), selfLow, first)) continue;
      const other = item.meta.to
        .toLowerCase()
        .split(/[,;]/)
        .some((party: string) => party.trim() !== "" && !ownPartyOf(party, selfLow, first));
      if (!other) continue;
      out.add(item.id);
    }
    return out;
  }

  /** `text` with each word `spelled` corrects replaced by the copy's own term (`askSpellModels`, D2368). */
  protected spelledText(s: Session, text: string): string {
    const cache = this.deps.cache;
    const vocab = cache.peekVocab(s.scope);
    if (!vocab || !this.config.askSpell) return text;
    const has = (id: number) => cache.hasTerm(s.scope, id);
    return text.replace(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu, (m) => {
      const w = m.toLowerCase();
      if ([...w].length < 4 || isStopword(w) || /\d/.test(w)) return m;
      const own = vocab.lookup(w);
      if (own >= 0 && has(own)) return m;
      const fix = nearestTerm(w, vocab, has, (id) => cache.idfOf(s.scope, id));
      return fix >= 0 && !isStopword(vocab.term(fix)) ? vocab.term(fix) : m;
    });
  }

  /** `askSpell`: the copy's term one edit from each question word the copy does not hold (D2362). */
  private spelled(s: Session, text: string, vocab: Vocab): number[] {
    const cache = this.deps.cache;
    const has = (id: number) => cache.hasTerm(s.scope, id);
    const out: number[] = [];
    for (const w of tokenize(text, new Vocab())) {
      if ([...w].length < 4 || isStopword(w) || /\d/.test(w)) continue;
      const own = vocab.lookup(w);
      if (own >= 0 && has(own)) continue;
      const fix = nearestTerm(w, vocab, has, (id) => cache.idfOf(s.scope, id));
      if (fix >= 0 && !isStopword(vocab.term(fix))) out.push(fix);
    }
    return out;
  }

  /**
   * Scores cached items for a cue: idf-weighted query coverage, plus a bonus when the item names a cue entity as
   * whole terms ("Al" never matches "also"). Both come from the cache's index: the item's text is never rescanned.
   */
  protected rank(
    s: Session,
    cue: Cue,
    options: {
      ignoreLedger?: boolean;
      probed?: string[];
      expand?: boolean;
      stemOnly?: boolean;
      semantic?: ReadonlyMap<string, number>;
      /** `denseFusion` (D2361): dense hits join the pool as candidates, and cosine stays out of the score. */
      fuse?: boolean;
    } = {},
  ): Scored[] {
    const cache = this.deps.cache;
    const vocab = cache.peekVocab(s.scope);
    if (!vocab) return []; // No cache for this user: nothing to rank, and nothing allocated.
    // The entity the request names is read through the user's alias table (D2094), as the lookup's own query and
    // `requestAnchors` read it: "Amex" means the mail's "American Express", whose words are what index holds —
    // without them the item shares no term with the request and never ranks.
    const expanded = aliasExpand(cache.aliasTable(s.scope), cue.entities);
    const query = contentTermIds(`${cue.text} ${expanded.join(" ")}`, vocab);
    // `askSpell` (D2362): a question word the copy never holds — "contarct", "reimbursment" — reads as the copy's own
    // most common word one edit from it, beside the word itself.
    if (this.config.askSpell) query.push(...this.spelled(s, cue.text, vocab));
    // `askExpand` (D2029): each of the question's content words stands for its stem-family in the index and its
    // phrasing family's words (`ASK_FAMILY`), one OR-group per word seeded by its own exact term (a compound like
    // "wi-fi" keeps its match). The search reads the union; each word's group then credits a doc holding any of its
    // variants once — at the group's rarest variant's idf — so "emergency" meets "emergencies" and "who manages"
    // meets "landlord agent" without a common synonym outscoring the topic. Terms no live item holds are left out:
    // a freed word's idf still weighs positive and would punish the survivors.
    let groups: { ids: number[]; idf: number; stem: string }[] | undefined;
    if (options.expand || options.stemOnly) {
      groups = [];
      const seen = new Set<string>();
      // Raw words, tokenized as the query was ("wi-fi" is one term) — including words the index never saw, whose
      // phrasing family may still match: "manages" meets "agent" though "manages" interns nowhere.
      for (const w of tokenize(`${cue.text} ${expanded.join(" ")}`, new Vocab())) {
        if (isStopword(w)) continue;
        const stem = stemWord(w);
        if (seen.has(stem)) continue;
        seen.add(stem);
        const ids = new Set<number>();
        const own = vocab.lookup(w);
        if (own >= 0 && cache.hasTerm(s.scope, own)) ids.add(own);
        for (const other of cache.stemIds(s.scope, stem) ?? []) if (cache.hasTerm(s.scope, other)) ids.add(other);
        for (const syn of options.stemOnly ? [] : (ASK_FAMILY[stem] ?? []))
          for (const other of cache.stemIds(s.scope, stemWord(syn)) ?? [])
            if (cache.hasTerm(s.scope, other)) ids.add(other);
        if (ids.size === 0) continue;
        let idf = 0;
        for (const other of ids) idf = Math.max(idf, cache.idfOf(s.scope, other));
        groups.push({ ids: [...ids], idf, stem });
      }
      if (groups.length > 0) {
        query.length = 0;
        for (const g of groups) query.push(...g.ids);
      }
    }
    // `timedSynthesis` (D2219, widened to one-day windows D2222, forward windows D2223): an enumeration over a
    // named window ("what does my schedule look like this week?", "what meetings do I have tomorrow?") or over the
    // week ahead ("what meetings are coming up?") is answered by the window's events, not by the mail that happens
    // to share the words "schedule" and "meeting" — measured on the real corpus, invitation noise and scheduling
    // threads filled the packet and the ask honestly reported no calendar access while the window's events sat in
    // the cache. Lexically a timed item scores zero, so the shape is read from the request: a named window or the
    // forward ask, an enumeration word, and no rare entity the question is really about. The forward ask is the
    // coming-up phrasing or the next-event one ("when is my next meeting?") — the next-event shape already names
    // its event word in the parse (D2245), so the synthesis phrasing is not asked of it again. Timed items
    // then score by the window itself — enough to lead the pool, in chronological order — while a genuine lexical
    // hit still outranks them (its coverage stands higher than the floor). The window, not the day count, is the
    // guard: a day merely named in passing never carries the enumeration phrasing.
    const forward =
      this.config.timedSynthesis &&
      cue.time?.next === true &&
      cue.time.days.size === 0 &&
      (SYNTHESIS_ASK.test(cue.raw) || NEXT_EVENT.test(cue.raw)) &&
      cue.entities.length === 0;
    const windowDays = cue.time?.days.size
      ? cue.time.days
      : forward
        ? forwardDays(this.now(), cue.offset ?? 0)
        : undefined;
    // Events on a day the request names are candidates whether or not they share its words (D44); they rank after
    // every item that does, so the judge, when there is one, sees them only if there is room.
    const timed = windowDays?.size ? cache.timed(s.scope, windowDays, this.now(), 30, cue.offset) : [];
    // `spendWindow` (D2239): "how much did I spend in November?" enumerates the window's payments exactly as the
    // schedule ask enumerates its events — the payment-shaped item answers by its own day, never by sharing the
    // question's thin words. Measured on the real corpus: the ask seated an events newsletter and a trigger-service
    // announcement while the month's invoices and receipts sat in the cache, because no entity anchors an
    // across-vendors question and the payment shape only ordered inside the entity partition before. The window is
    // the guard as in the synthesis lane: a spend ask naming a vendor is the entity lanes' own, and one naming no
    // window stays lexical. Off (`spendWindow`, the lane ablation, D2350), no item is the lane's: no candidate, floor,
    // ordering, month round-robin or gate opening (the verdict's gate reads the flag set below).
    const spendHits =
      this.config.spendWindow &&
      windowDays?.size &&
      cue.entities.length === 0 &&
      /\b(spend|spends|spent|spending|pay|paid|payment|payments|cost|costs|invoice|invoices|receipt|receipts|charge|charged|bill|billed|price|prices|expensive)\b/i.test(
        cue.raw,
      )
        ? cache.paymentsInWindow(s.scope, windowDays, this.now(), 30, cue.offset)
        : [];
    if (
      query.length === 0 &&
      timed.length === 0 &&
      spendHits.length === 0 &&
      !options.probed?.length &&
      !options.semantic?.size
    )
      return [];
    const synthesis =
      this.config.timedSynthesis &&
      (windowDays?.size ?? 0) >= 1 &&
      (SYNTHESIS_ASK.test(cue.raw) || NEXT_EVENT.test(cue.raw)) &&
      cue.entities.length === 0;
    const timedIds = synthesis ? new Set(timed.map((h) => h.item.id)) : new Set<string>();
    const spendIds = new Set(spendHits.map((h) => h.item.id));
    // A window spanning months reads them side by side, not newest-first across the union (D2260): measured on
    // the real corpus, "how much did I spend in October compared to November?" windowed both months and seated
    // five November receipts — the newer month filling every seat the packet had — while October's sat pooled
    // below the cut, and the agent reported October honestly absent. Within a month the newest-first order
    // stands; across the months the ordering round-robins each month's own newest-first list, so every month
    // the question named holds seats whatever its recency. The rank an item reads is its position in its own
    // month's list; the comparator below reads it before the recency tie-break.
    const spendMonthRank = new Map<string, number>();
    if (
      spendHits.length > 0 &&
      windowDays !== undefined &&
      new Set([...windowDays].map((d) => d.slice(0, 7))).size > 1
    ) {
      const byMonth = new Map<string, typeof spendHits>();
      for (const h of [...spendHits].sort((a, b) => (b.item.updatedAt ?? 0) - (a.item.updatedAt ?? 0))) {
        const key = new Date(h.item.updatedAt ?? 0).toISOString().slice(0, 7);
        const bucket = byMonth.get(key) ?? [];
        bucket.push(h);
        byMonth.set(key, bucket);
      }
      for (const bucket of byMonth.values())
        for (const [rank, h] of bucket.entries()) spendMonthRank.set(h.item.id, rank);
    }
    const entityIds = expanded.map((e) => {
      // An entity with a term no cached item holds matches nothing (never intern it: that grows the cache's vocab).
      const all = termIds(e, s.vocab, true).n;
      const t = termIds(e, vocab, false);
      return t.n === all ? Array.from(t.ids.subarray(0, t.n)) : [];
    });
    const entities = entityIds
      // An expansion fragment subsumed by a longer entity is not evidence of its own (D2216): the alias table
      // expands "DigitalOcean Support" to its parts, and a lone common word of it ("support") then flags every
      // item holding that word as entity-bearing — measured on the real corpus, the noise threads the discipline
      // was built to demote wore the flag themselves. The covering entity's hit implies the fragment's, so
      // dropping the fragment loses nothing but the false positives.
      .filter((ids, i, all) => {
        if (ids.length === 0) return true;
        // The request's own entity is never a fragment (D2233): the expansion grows "cloudflare" into the
        // corpus's fuller "cloudflare registrar", and subsuming the one-word original beneath it unflagged the
        // vendor's invoice — which says exactly the name the user typed — while the registration mail holding
        // the longer alias kept the flag, the partition seating the noise and never the answer. What the user
        // named is evidence by definition; only the expansion's own additions can be fragments.
        if (i < cue.entities.length) return true;
        return !all.some((other, j) => {
          if (j === i || other.length <= ids.length) return false;
          const wider = new Set(other);
          return ids.every((id) => wider.has(id));
        });
      });
    // The sender's evidence is the same entity's (D2228): the subsumption filter above keeps the covering name and
    // drops its common-word fragments, and a sender match reads the same correction — measured on the real corpus,
    // the unfiltered expansion's "cloud" fragment flagged every cloud vendor's own mail (Google Cloud, GCP, Cyso
    // Cloud) with the sender bonus built for the one vendor the request names, and the entity flag the discipline
    // partitions on meant nothing when noise wore it too.
    // `entityEvidenceIdf` (D2296): the bonus an entity earns scales with how far bearing it distinguishes the
    // item — the idf of its rarest term against the scale's full-evidence point. The mailbox owner's own name,
    // borne by most of the corpus, is no evidence at all however often it matches; a rare vendor's is undimmed.
    const senderEntities = expanded.filter((_, i) => {
      const ids = entityIds[i]!;
      if (ids.length === 0) return true;
      if (i < cue.entities.length) return true;
      return !entityIds.some((other, j) => {
        if (j === i || other.length <= ids.length) return false;
        const wider = new Set(other);
        return ids.every((id) => wider.has(id));
      });
    });
    // `senderRarity` (D2296): the sender bonus scales with what the entity's evidence is worth beside the
    // request's own — the idf of its rarest term against the best the query offers. The bonus is an order of
    // magnitude over body evidence because a rare vendor's own mail is decisive (D2225), but the same flat
    // weight hands the win to any sender however common the entity is: measured on a 675-mail corpus, the
    // mailbox owner's own name — borne by 80% of items, idf 0.2 beside the question's rare 4.8 — rode it past
    // the unique mail matching eight of the question's nine terms. The rarest term bounds the entity's own
    // frequency from above, and where the terms never co-occur few items bear it anyway, so the bound errs
    // toward evidence. Parallel to `entities` and `senderEntities` (the one filter keeps a single index
    // space): a sender hit reads its entity's weight here. An entity whose terms intern nowhere keeps full
    // weight — its sender hit is the only evidence there is, and it is rare by construction. The body-match
    // bonus stays flat: a hit of it is uniform across the bearers either way.
    let queryTop = 0;
    for (let qi = 0; qi < query.length; qi++) queryTop = Math.max(queryTop, cache.idfOf(s.scope, query[qi]!));
    const entityWeight = entities.map((ids) => {
      if (ids.length === 0 || queryTop <= 0) return 1;
      let top = 0;
      for (const id of ids) top = Math.max(top, cache.idfOf(s.scope, id));
      return Math.min(1, top / queryTop);
    });
    // `quietNameOnly`: the request's words that are not part of the name of someone it names nor only say when (its
    // topic: a company, a place or a project it names counts), each checked against the item's terms in the index, so
    // a tie by a person's name alone can be told from one by what the request is about.
    let topic: number[] = [];
    const people = this.peopleOf(s, cue);
    if (people.length > 0) {
      const inNames = new Set<number>();
      // The people as expanded (D2094) stay name words too: a co-surname's other part ("sara" of "sara webb",
      // joined to "webb") is evidence of a name, not of what the request is about.
      for (const p of aliasExpand(cache.aliasTable(s.scope), people)) {
        const t = termIds(p, vocab, false);
        for (let i = 0; i < t.n; i++) inNames.add(t.ids[i]!);
      }
      topic = query.filter((id) => !inNames.has(id) && !TIME_WORD.test(vocab.term(id)));
    }
    const one = [0];
    const beyondOf = (doc: number) => {
      let n = 0;
      for (const id of topic) {
        one[0] = id;
        if (cache.containsAll(s.scope, doc, one, 1)) n++;
      }
      return n;
    };
    // `askExpand`'s union reads wider than 12: a doc matching many of one word's variants must not push the doc
    // holding the rare topic word off the shortlist before the per-group coverage is counted.
    const found =
      query.length > 0 ? cache.search(s.scope, query, query.length, groups !== undefined ? 48 : 12, this.now()) : [];
    // The entity's own items are candidates whatever they share in words (D2232): a question naming a vendor is
    // about the vendor, and the vendor's invoice never shares the question's "pay" — it says amount and due —
    // so coverage scoring keeps it out of the union's 48 seats while every noise mail anywhere holding the
    // phrasing family's words competes for them. Measured on the real corpus: "what did I last pay Cloudflare?"
    // never admitted the invoice to the pool at all, and no ordering downstream can seat what was never a
    // candidate. The anchor lane searches the entity's own terms, capped narrow; what it finds reads the same
    // per-group coverage as everything else, so a weak match still ranks low — candidacy, not a seat. Expanded
    // asks only: their coverage is recomputed per group below, where an anchor-only find carries the union's
    // coverage rather than its own search's.
    if (groups !== undefined && groups.length > 0) {
      for (const ids of entities) {
        if (ids.length === 0) continue;
        const anchor = Uint32Array.from(ids);
        for (const h of cache.search(s.scope, anchor, ids.length, 12, this.now())) {
          if (!found.some((f) => f.item.id === h.item.id)) found.push(h);
        }
      }
    }
    for (const h of timed) if (!found.some((f) => f.item.id === h.item.id)) found.push(h);
    for (const h of spendHits) if (!found.some((f) => f.item.id === h.item.id)) found.push(h);
    // The probes' finds for the request's people, organisations and day are candidates whatever they share in words.
    const probed = options.probed?.length ? cache.hits(s.scope, options.probed, this.now()) : [];
    for (const h of probed) if (!found.some((f) => f.item.id === h.item.id)) found.push(h);
    // Dense recall is another candidate source, not a delivery proof: its items join the pool here and the
    // structural/model paths below decide whether they change the action.
    const semantic = options.semantic;
    if (semantic?.size) {
      const missing = [...semantic.keys()].filter((id) => !found.some((f) => f.item.id === id));
      for (const h of cache.hits(s.scope, missing, this.now())) found.push(h);
    }
    // `contactLane` (D2318): the first-person contact enumeration ("which investors have I reached out to?")
    // is answered by the user's own outbound mail — the contact event is structural, never vocabulary: measured
    // on a real mailbox, template outreach threads matched the question's own words while an engaged thread
    // whose first touch was casual said none of them and never entered the pool, though it is exactly an
    // answer. The lane reads the user's own sent items as candidates; the topic test and the floor below are
    // what seat them, so candidacy here can be wide. No own name stands out, there is no lane.
    const contactAsk =
      this.config.contactLane && groups !== undefined && groups.length > 0 && CONTACT_ASK.test(cue.raw);
    // The lane's topic is the contact clause's own (D2323): in a composite instruction the rest of the cue is
    // another intent's noise. When the window finds nothing, the lane falls back to the cue's remaining content
    // words, with the instruction's own machinery still excluded.
    const contactScan = contactAsk ? scanContactTopic(cue.raw) : null;
    const outbound = contactAsk ? this.outboundOf(s, cache) : new Set<string>();
    if (outbound.size > 0) {
      const missing = [...outbound].filter((id) => !found.some((f) => f.item.id === id));
      for (const h of cache.hits(s.scope, missing, this.now())) found.push(h);
    }
    // The contact verbs themselves are no topic: every held item of the lane matches them, so they cannot tell
    // the ask's topic from the rest of the sent folder — and a junk word's idf never reaches the bar either.

    // `bulkScore` (D2344): bulk mail — the mailbox's own tab classification and the newsletter-shaped titles —
    // demotes in the ordering, never bans: measured live on a complete mailbox, promotions noise seated ahead of
    // the user's own threads for a person the question named (the phrasing family credits a marketing blast's
    // "writing" as the question's "write"), and the byte budget filled with what the user never reads. The
    // exception is the ask that seeks the bulk itself ("which newsletters am I subscribed to?"): there the
    // classification is the answer, not the noise. The factor composes exactly as the noise judgment does —
    // multiplication over the same terms, the structural window floors untouched.
    const bulkSeeking = /\bnewsletters?\b|\bpromotions?\b/i.test(cue.raw);
    // `syncPollBehind`: an item delivered from a copy since edited at its source is news again, though the ledger has
    // it and its old words are near the new (D40: what the agent was given must not stand once superseded).
    const revised = new Set(
      this.config.syncPollBehind
        ? found
            // Only an item the ledger holds a version of can be revised: the others' words are not hashed (D1885).
            .filter(
              (h) =>
                s.ledger.holdsVersion(h.item.id) &&
                s.ledger.revised(h.item.id, versionOf(h.item), s.turn, legacyVersionOf(h.item)),
            )
            .map((h) => h.item.id)
        : [],
    );
    // `askLexBlend` (D2360): the search's own BM25 score, normalised by the shortlist's best, read beside coverage.
    const blend = this.config.askLexBlend;
    const bestBm25 = found.reduce((m, h) => Math.max(m, h.score), 0);
    const mapped = found
      .filter((h) => options.ignoreLedger || revised.has(h.item.id) || s.ledger.isFresh(h.item.id, s.turn))
      // A near-duplicate of something already delivered this session (a reply quoting it, a synced copy) is old news.
      .filter(
        (h) =>
          options.ignoreLedger ||
          revised.has(h.item.id) ||
          !s.delivered.some((d) => nearDuplicate(d.sketch, h.sketch) && sameRef(d.refs, h.item)),
      )
      // What the agent already has in front of it (a tool result it fetched, its own read-out) is not news either.
      .filter((h) => options.ignoreLedger || !this.alreadyHas(s, h.item, h.doc, vocab))
      .map((h) => {
        const entityIndex = entities.findIndex(
          (ids) => ids.length > 0 && cache.containsAll(s.scope, h.doc, ids, ids.length),
        );
        const entityHit = entityIndex >= 0;
        // `askExpand`: coverage is over the question's words, one OR-group each, so a doc holding several variants
        // of one word is credited that word once, not once per variant.
        let coverage = h.coverage;
        let matched = h.matched;
        let topicHit = false;
        if (groups !== undefined && groups.length > 0) {
          let total = 0;
          let covered = 0;
          matched = 0;
          for (const g of groups) {
            total += g.idf;
            if (cache.holdsAny(s.scope, h.doc, g.ids)) {
              covered += g.idf;
              matched++;
              // The groups are content words by construction (the junk is stopwords, never grouped), so any
              // match outside the contact verbs and the composite instruction's operational words is the ask's
              // topic — no idf bar: in a mailbox saturated with the topic its own word's idf sinks below any
              // fixed bar though it still discriminates (D2318).
              topicHit ||=
                contactScan !== null &&
                (contactScan.topic.size > 0 ? contactScan.topic.has(g.stem) : !contactScan.noise.has(g.stem));
            }
          }
          coverage = total > 0 ? covered / total : 0;
        }
        if (blend > 0 && bestBm25 > 0)
          coverage = (1 - blend) * coverage + blend * (h.score > 0 ? h.score / bestBm25 : coverage);
        const cosine = options.fuse ? undefined : semantic?.get(h.item.id);
        // The judgment covers every lane: the dense score's cosine reaches here already weighted, and
        // lexical coverage — inside `dense` as well as its own lane — plus the entity bonus are the
        // adversarially-shaped noise's own attack surface: term-dense imitation copies exactly those
        // features, so they read the demotion too. Unembedded items read as weight 1, so lexical-only
        // corpora are untouched. Admission below never reads any of this — demote, never ban.
        const noise = this.deps.semantic?.noiseWeightOf(s.scope, h.item.id) ?? 1;
        // The bulk factor composes over the ordering's terms exactly as the noise judgment does — but never the
        // admission: demote, never ban. A bulk item genuinely the only match still enters, ranked below anything
        // personal (D2344); admission's sub-0.25 path is the reader verdict's alone.
        // The engagement prong (D2346): a sender the copy never once shows among the user's recipients, writing
        // again and again, is bulk whatever the source — gmail's classification only ever rode gmail's items,
        // and copies written before it did carry none. One factor whichever prong detects it: the two are the
        // same evidence read two ways, not independent confirmations, so a doubly-marked item demotes once.
        const senderBulk = (() => {
          if (bulkSeeking || !this.config.engagementBulk) return false;
          const from = h.item.meta?.from;
          if (typeof from !== "string") return false;
          const address = from.match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i)?.[0];
          if (address === undefined) return false;
          const eng = cache.engagementOf(s.scope, address);
          return eng.in >= 3 && eng.out === 0;
        })();
        const bulkW = bulkSeeking || (!bulkMail(h.item) && !senderBulk) ? 1 : this.config.bulkScore;
        const weight = noise * bulkW;
        const denseScored =
          cosine === undefined
            ? 0
            : cosine * this.config.semanticScoreWeight * bulkW + Math.min(coverage, 1) * 0.2 * weight;
        const timedFloor = timedIds.has(h.item.id) || spendIds.has(h.item.id) ? this.config.timedSynthesisScore : 0;
        // A sender hit (D2225) is evidence the entity bonus cannot give: the common-word entity matches bodies
        // across the corpus, but only the vendor's own items are FROM it. The bonus leads them over noise whose
        // entity flag is the same common word worn in the body.
        const senderHitIndex = senderHitOf(h.item, senderEntities);
        const senderHit = senderHitIndex >= 0;
        // The lane's bonus lifts the user's own outbound mail that holds the ask's topic: structural evidence
        // of contact, added as the entity bonus is — a floor measured live flattened every lane item to one
        // score and destroyed the ordering within the lane, which is exactly the discrimination the ask needs.
        const contactHit = outbound.has(h.item.id) && topicHit;
        const score =
          Math.max(coverage * weight, denseScored, timedFloor) +
          (entityHit ? this.config.entityBonus * weight : 0) +
          (contactHit ? this.config.contactLaneScore * weight : 0) +
          (senderHit ? this.config.senderBonus * (entityWeight[senderHitIndex] ?? 1) * weight : 0);
        const scored: Scored = { item: h.item, matched, score, sketch: h.sketch, doc: h.doc };
        if (contactHit) scored.contactLane = true;
        if (timedIds.has(h.item.id)) scored.timedSynthesis = true;
        if (spendIds.has(h.item.id)) scored.spendWindow = true;
        // The cutoff is admission, and suspicion never touches it: a screen-demoted item that is genuinely
        // the only match still enters, ranked below anything cleaner — demote, never ban. Verdict-confirmed
        // noise is different in kind, exactly as in the dense lane and the lane-promotion gate: the reader
        // has read the item with full addressing fidelity and judged it not the user's life, so there is no
        // legitimate sole-match case for it — what sole-match protection exists for is false verdicts, and
        // those correct through the boot-wide re-verdict sweep, which never depended on visibility. The
        // measured live case: crafted copies of the vet fact, verdicted at 0.02, still seating positions 2-4
        // behind it wave after wave because lexical coverage — the attack surface the imitation copies —
        // admitted them no matter what the ordering did. Weights below 0.25 are the reader's alone (screens
        // floor there), so suspicion-level admission is byte-identical to before.
        const admitW = noise < 0.25 ? noise : 1;
        const denseAdmit =
          cosine === undefined ? 0 : cosine * this.config.semanticScoreWeight + Math.min(coverage, 1) * 0.2 * admitW;
        scored.admit =
          Math.max(coverage * admitW, denseAdmit, timedFloor) +
          (entityHit ? this.config.entityBonus * admitW : 0) +
          (contactHit ? this.config.contactLaneScore * admitW : 0) +
          (senderHit ? this.config.senderBonus * (entityWeight[senderHitIndex] ?? 1) * admitW : 0);
        if (cosine !== undefined) scored.semantic = cosine;
        if (people.length > 0) scored.beyond = beyondOf(h.doc);
        if (entityHit || senderHit) scored.entity = true;
        if (entityHit) scored.entityIndex = entityIndex;
        if (senderHit) scored.sender = true;
        if (revised.has(h.item.id)) scored.revised = true;
        return scored;
      });
    // A multi-entity ask reads its entities side by side, not the higher-scored one's items alone (D2266): measured
    // on the real corpus, "what did I pay DigitalOcean and Cloudflare?" seated two DigitalOcean invoices and no
    // Cloudflare item at all — coverage ordering filling every seat with the vendor whose mail scores higher —
    // while the other's invoice sat pooled below the cut, and the agent reported it honestly absent. Within an
    // entity the score order stands; across the entities the ordering round-robins each entity's own best first,
    // exactly as a multi-month window's payments read the months side by side (D2260). The user's own entities
    // alone group: an expansion's fragment is evidence of the entity it grew from, never a group of its own.
    // Off (`entityRoundRobin`, the lane ablation, D2350), the candidates keep their score order.
    const entityRank = new Map<string, number>();
    if (this.config.entityRoundRobin && cue.entities.length > 1) {
      const groups = new Map<number, Scored[]>();
      for (const m of mapped) {
        if (m.entityIndex === undefined || m.entityIndex >= cue.entities.length) continue;
        const g = groups.get(m.entityIndex) ?? [];
        g.push(m);
        groups.set(m.entityIndex, g);
      }
      // A payment ask's groups read the payment-shaped first exactly as the verdict's picks do (D2250): the
      // vendor's marketing and notices outscore its invoices on coverage alone, and a rank that reads score
      // first hands the round-robin noise to interleave — measured on the real corpus, Cloudflare's invoices
      // ranked seventh and eighth within their own entity beneath domain-registration mail, so the interleave
      // seated the vendor's noise and the packet's byte budget filled before an invoice of either vendor.
      // `paymentOrder` off (the lane ablation, D2350): each entity's list keeps its score order.
      const paymentAsk =
        this.config.paymentOrder &&
        /\b(pay|paid|payment|payments|cost|costs|invoice|invoices|receipt|receipts|charge|charged|spent|spend|bill|billed|price|prices|expensive|cheaper|cheapest)\b/i.test(
          `${cue.raw} ${cue.text}`,
        );
      const paymentShaped = (x: Scored) =>
        /\b(receipt|invoice|invoices|payment|payments|charge|charged|order confirmation|billing|bill)\b/i.test(
          x.item.title ?? "",
        ) && /[£$€]\s?\d/.test(`${x.item.title ?? ""} ${x.item.text ?? ""}`);
      for (const g of groups.values()) {
        g.sort((a, b) => {
          if (paymentAsk) {
            const ap = paymentShaped(a) ? 1 : 0;
            const bp = paymentShaped(b) ? 1 : 0;
            if (ap !== bp) return bp - ap;
          }
          return b.score - a.score;
        });
        g.forEach((m, rank) => entityRank.set(m.item.id, rank));
      }
    }
    const deduped = mapped
      .sort((a, b) => {
        if (timedIds.size > 0 && timedIds.has(a.item.id) && timedIds.has(b.item.id)) {
          // The window's events read as the schedule they are (D2219): earliest first among themselves;
          // a genuine lexical hit still scores above the floor and leads them all.
          const at = a.item.meta?.start ?? "";
          const bt = b.item.meta?.start ?? "";
          if (at !== bt) return at < bt ? -1 : 1;
        }
        if (spendIds.size > 0) {
          const aspend = spendIds.has(a.item.id);
          const bspend = spendIds.has(b.item.id);
          if (aspend && !bspend) return -1;
          if (!aspend && bspend) return 1;
          if (aspend && bspend) {
            // The window's payments read as the spending they are (D2239): newest first among themselves,
            // the order "how much did I spend" answers in — across the months a multi-month window names,
            // round-robin first (D2260): each month's own newest ahead of any month's second-newest.
            const ar = spendMonthRank.get(a.item.id);
            const br = spendMonthRank.get(b.item.id);
            if (ar !== undefined && br !== undefined && ar !== br) return ar - br;
            const at = a.item.updatedAt ?? 0;
            const bt = b.item.updatedAt ?? 0;
            if (at !== bt) return bt - at;
          }
        }
        const aer = entityRank.get(a.item.id);
        const ber = entityRank.get(b.item.id);
        if (aer !== undefined && ber !== undefined && aer !== ber) return aer - ber;
        return b.score - a.score;
      })
      // Of near-duplicates among the candidates, keep the best scored: one packet never says the same thing twice.
      // Occurrences of a recurring event read alike but are not the same thing: another day is another item.
      .filter((x, i, all) => {
        const earlier = all
          .slice(0, i)
          .filter(
            (y) => nearDuplicate(x.sketch, y.sketch) && startDay(x.item, cue.offset) === startDay(y.item, cue.offset),
          );
        // A candidate with no same-day near-duplicate ahead of it never reads its refs at all; with some,
        // its refs are scanned once, not once a duplicate.
        if (earlier.length === 0) return true;
        const refs = idNumbers(`${x.item.title} ${x.item.text}`);
        return !earlier.some((y) => sameRef(refs, y.item));
      });
    // An ask the cross-encoder reads (`ENCODER_READ`, D2369) seats every member of a thread: the collapse kept the
    // member matching the most question words, and the reply holding the answer often matches fewer than the
    // message it answers. The encoder reads each beside the question and decides.
    return ENCODER_READ.has(cue) ? deduped : collapseThreads(deduped);
  }

  /**
   * Dense hits for this cue, filtered before hybrid scoring. The search reads only the cache's sanitized live items;
   * a down or absent endpoint is no recall path, never an error on the request path.
   */
  protected async semanticHits(
    s: Session,
    cue: Cue,
    /** `denseFusion` (D2361): the top `semanticCandidates` by rank alone, no cosine floor — fusion reads ranks. */
    rankOnly = false,
  ): Promise<Map<string, number> | undefined> {
    const semantic = this.deps.semantic;
    if (!this.config.semanticRecall || !semantic) return undefined;
    const expanded = aliasExpand(this.deps.cache.aliasTable(s.scope), cue.entities);
    // `denseRaw` (D2365): an encoder reads the question as asked; the content-word bag is the lexical index's form.
    const said = this.config.denseRaw ? cue.raw : cue.text;
    const query = `${this.config.askSpellModels ? this.spelledText(s, said) : said} ${expanded.join(" ")}`;
    // Dense recall is additive: an endpoint or a cold backfill must never spend the ask's deadline before the
    // lexical answer can rank. The search continues behind the timeout and warms later turns.
    // Fact statements ride the same deadline in the same wait, never serially past it (`memorySeats`):
    // the dense deadline measures all of dense retrieval, and the ask path pays nothing extra beyond it.
    const allFacts =
      this.config.memorySeats > 0 && this.config.cards && this.deps.cards ? this.deps.cards.memoryFacts(s.scope) : [];
    // Embedded facts are the lane-eligible ones only: a clearance or an out-of-window fact seats nothing
    // (`memorySeatLane` discards both), so embedding one spends the cap's budget exactly where it cannot
    // surface. Statement dedupe ahead of the cap for the same reason — provenance copies render identically
    // and the lane seats one — and the cap itself is generous because facts are short texts sharing the
    // dense wait: paraphrase recall (the "home cover" class, no shared words) is the lane's reason to
    // exist, and a cap the corpus crosses silently unbridges it. Lexical pre-ranking orders whatever still
    // exceeds it so the embedded set is the plausible ones at any memory size.
    const FACT_EMBED_CAP = 512;
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const seen = new Set<string>();
    const eligible = allFacts.filter((fact) => {
      if (fact.predicate === "clearance") return false;
      if (fact.validFrom && fact.validFrom > day) return false;
      if (fact.validTo && fact.validTo < day) return false;
      const key = memoryStatementKey(fact);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    let facts = eligible;
    if (eligible.length > FACT_EMBED_CAP) {
      // The pre-rank reads the same expanded query the embedding does: a fact naming the entity by an
      // alias the request only implies overlaps exactly as the dense cosine would score it.
      const preWords = new Set(contentWords(query).filter((w) => w.length >= 4));
      const ranked = eligible.map((fact, i) => {
        const factWords = new Set(contentWords(`${fact.subject} ${fact.object ?? ""}`));
        let overlap = 0;
        for (const w of preWords) if (factWords.has(w)) overlap++;
        return { fact, overlap, i };
      });
      ranked.sort((a, b) => b.overlap - a.overlap || a.i - b.i);
      facts = ranked.slice(0, FACT_EMBED_CAP).map((r) => r.fact);
    }
    const denseLive = this.deps.cache.liveItems(s.scope, this.now());
    const dense = await within(
      Promise.all([
        semantic.search(
          s.scope,
          query,
          denseLive,
          // Every live entry: the search already scores the whole dense window, and noise-weighted ordering
          // differs from raw admission, so no prefixed shortlist may decide what competes. Without weights
          // the order is the raw order and the budget below seats the same hits as before. Never zero:
          // an emptied cache still needs the search's coverage reset.
          Math.max(1, denseLive.length),
          s.abort.signal,
        ),
        facts.length > 0 || this.deps.reranker
          ? semantic.embedTexts(
              query,
              facts.map((f) => `${f.subject} ${f.object ?? ""}`),
              s.abort.signal,
            )
          : Promise.resolve(null),
      ] as const),
      this.config.semanticTimeoutMs,
    );
    // Scores are this cue's, never a previous request's: cleared before the wait, so a timeout or an
    // endpoint down leaves nothing behind for a later request to admit unrelated facts with.
    s.memoryDense = undefined;
    s.memoryRerank = undefined;
    // A timed-out wait is null for both: the search's hits and the facts' vectors degrade together.
    const hits = dense?.[0] ?? null;
    const factEmbedded = dense?.[1] ?? null;
    const out = new Map<string, number>();
    const qvec = factEmbedded?.query;
    const reranked =
      this.deps.reranker && qvec?.length
        ? (() => {
            // The reranker is the retriever, not a rescorer of the dense hits: scoring is microseconds
            // a pair and the cache's vectors already exist, so every live item is scored against the
            // request and no lexical prefilter or dense-hit admission decides what even competes —
            // the measured e2e nulls (rrval, rrdays) traced to exactly that post-hoc leverage. Items
            // without a vector yet — never embedded — simply sit the round out and backfill as before.
            const live = this.deps.cache.liveItems(s.scope, this.now());
            const vecs = semantic.vectorsOf(s.scope, live);
            const qWords = new Set(contentWords(query).filter((w) => w.length >= 4));
            const nowMs = this.now();
            const scored = live
              .map((item) => {
                const h = { id: item.id, score: 0 };
                const vec = vecs.get(item.id);
                if (!vec) return null;
                const iWords = new Set(contentWords(`${item.title} ${item.text}`));
                let shared = 0;
                for (const w of qWords) if (iWords.has(w)) shared++;
                const ageDays = item.updatedAt ? Math.max(0, (nowMs - item.updatedAt) / 86_400_000) : 0;
                const logit = rerankerScore(this.deps.reranker!, qvec, vec, shared, ageDays);
                // Log-odds fusion: the item-only meaningfulness prior is evidence independent of the
                // query-shaped judgment, so the logits add — filler mass sinks before it can compete.
                const fused = this.deps.prior ? logit + priorScore(this.deps.prior, vec) : logit;
                // The screen's noise judgment fuses in the same evidence algebra: a probability weight
                // is a logit shift, so confident noise sinks below cleaner competition without ever
                // being excluded — the judgment demotes, it does not ban.
                const noise = semantic.noiseWeightOf(s.scope, item.id);
                // `fused` is the admission evidence, `fused + ln(noise)` the ordering: the judgment
                // demotes, it does not ban — a noise-penalized item that is genuinely the only match
                // still enters, ranked below anything cleaner.
                return { hit: h, logit: noise === 1 ? fused : fused + Math.log(noise), admit: fused };
              })
              .filter((x): x is { hit: { id: string; score: number }; logit: number; admit: number } => x !== null);
            scored.sort((a, b) => b.logit - a.logit);
            // The candidacy budget is the config's, as it was for the dense hits: the whole corpus is
            // scored so the top of it is the true top, and what seats downstream is bounded the same.
            // Inadmissible entries are dropped before the budget is taken: with the noise shift the
            // ordering key and the admission key differ, so cutting first would let entries that can
            // never enter crowd out ones that would — the budget belongs to the seating, not the cut.
            return scored.filter((x) => x.admit >= 0).slice(0, Math.max(1, this.config.semanticCandidates));
          })()
        : null;
    if (reranked) {
      // Squashed to the cosine's own scale before the pool's scoring algebra reads it: the logit's
      // magnitude is the model's confidence, not a similarity, and mixing units would hand the dense
      // channel a weight the lexical calibration never priced in. Order is untouched; admission is the
      // even-odds point either way.
      for (const { hit, logit } of reranked) out.set(hit.id, 1 / (1 + Math.exp(-logit)));
    } else if (hits?.length) {
      // `askRerankDense` (D2366): a cross-encoder reading the fused pool decides which candidate answers, so the
      // dense lane nominates deeper there — the reranker is what keeps the deeper tail out of the answer.
      const budget = Math.trunc(
        rankOnly && this.deps.crossEncoder && this.config.askRerank > 0
          ? Math.max(this.config.semanticCandidates, this.config.askRerankDense)
          : this.config.semanticCandidates,
      );
      // Rank-relative admission: the leader sets the bar, since absolute cosine is query- and model-dependent.
      const top = Math.max(...hits.map((h) => h.score));
      const floor = rankOnly
        ? -Infinity
        : Math.max(
            this.config.semanticFloorScore,
            Math.min(this.config.semanticMinScore, top - this.config.semanticTopMargin),
          );
      // Floor before budget, not after: weighted ordering and raw admission differ, so cutting first
      // lets entries that can never enter crowd out ones that would — the budget belongs to the seating.
      let taken = 0;
      for (const hit of hits) {
        // Admission evidence is raw cosine for anything suspicion-level or cleaner — demote, never ban.
        // Verdict-confirmed noise (weight below 0.25, which the reader's verdicts alone can produce, since
        // screens floor there) reads its weight here too: the measured live failure had crafted imitations
        // seating positions 2-4 for wave after wave because raw-cosine admission always let them into a
        // thin pool, and confident noise in seats misleads where irrelevant filler would not. Never a ban
        // regardless: the floor is relative to the pool's best, so a verdicted item that genuinely is the
        // best match still admits — what ends is noise seating ahead of cleaner competition.
        const noise = this.deps.semantic?.noiseWeightOf(s.scope, hit.id) ?? 1;
        const evidence = noise < 0.25 ? hit.score : (hit.raw ?? hit.score);
        if (evidence < floor) continue;
        if (taken >= budget) break;
        out.set(hit.id, hit.score);
        taken++;
      }
    }
    if (factEmbedded?.vectors.length) {
      s.memoryDense = new Map();
      const copiesByStatement = new Map<string, typeof allFacts>();
      for (const f of allFacts) {
        const key = memoryStatementKey(f);
        const list = copiesByStatement.get(key);
        if (list) list.push(f);
        else copiesByStatement.set(key, [f]);
      }
      const rerank = this.deps.reranker ? new Map<string, number>() : undefined;
      const qvec = factEmbedded.query;
      const qWords = new Set(contentWords(query).filter((w) => w.length >= 4));
      const nowMs = this.now();
      facts.forEach((f, i) => {
        const vec = factEmbedded.vectors[i];
        if (!vec?.length || !qvec?.length) return;
        let cos = 0;
        let qn = 0;
        let cn = 0;
        for (let d = 0; d < Math.min(qvec.length, vec.length); d++) {
          cos += qvec[d]! * vec[d]!;
          qn += qvec[d]! * qvec[d]!;
          cn += vec[d]! * vec[d]!;
        }
        const cosine = cos / (Math.sqrt(qn) * Math.sqrt(cn) + 1e-9);
        // Raw cosine here: it is admission evidence in the memory lane, and admission never reads the
        // noise weight — the judgment demotes ordering (`memorySeatLane`), it never bans a sole match.
        // Every provenance copy of the statement scores with it: the copies dedupe out of the embedding
        // budget because they render identically, but the lane seats one copy by its source's standing,
        // and a copy carrying no cosine cannot be that seat no matter how clean its source is.
        for (const copy of copiesByStatement.get(memoryStatementKey(f)) ?? [f]) {
          s.memoryDense!.set(copy.id, cosine);
        }
        if (rerank) {
          const statement = `${f.subject} ${f.object ?? ""}`;
          const fWords = new Set(contentWords(statement));
          let shared = 0;
          for (const w of qWords) if (fWords.has(w)) shared++;
          // The logit rides the copies with the cosine: a copy left without it falls back to plain
          // cosine admission in the lane, bypassing the reranker rejection its embedded twin received.
          // The statement is identical so the interaction evidence is shared; only age differs per copy,
          // and the reranker reads it — each copy scores with its own.
          for (const copy of copiesByStatement.get(memoryStatementKey(f)) ?? [f]) {
            const copyAge = copy.source.at ? Math.max(0, (nowMs - copy.source.at) / 86_400_000) : 0;
            rerank.set(copy.id, rerankerScore(this.deps.reranker!, qvec, vec, shared, copyAge));
          }
        }
      });
      if (rerank?.size) s.memoryRerank = rerank;
    }
    return out.size > 0 ? out : undefined;
  }

  /**
   * Whether one recent tool result or agent message holds every term of a cached item and every pair of adjacent
   * terms in its title and text: then the item adds nothing the agent has not fetched or said, and delivering it is a
   * repeat. A new term or a new pairing (11:30 where the agent saw 11:00 and, elsewhere in a day's listing, 9:30)
   * keeps it: a stale copy in the agent's hands is no reason to hold back the update. Items of under four terms are
   * never judged so, since a few common terms prove nothing.
   */
  protected alreadyHas(s: Session, item: ContextItem, doc: number, vocab: Vocab): boolean {
    if (s.agentHas.length === 0) return false; // The common case: no agent output yet, no work.
    const own = this.deps.cache.termsOf(s.scope, doc);
    if (own.length < 4) return false;
    // Item terms are in the cache's vocabulary, held terms in the session's: map once, and a term the session has
    // never seen means no event holds it.
    const ids = new Array<number>(own.length);
    for (let i = 0; i < own.length; i++) {
      const id = s.vocab.lookup(vocab.term(own[i]!));
      if (id < 0) return false;
      ids[i] = id;
    }
    const holders = s.agentHas.filter((held) => ids.every((id) => sortedHas(held.terms, id)));
    if (holders.length === 0) return false;
    // Every term is known to the session now, so no term is skipped and adjacent ids are adjacent words.
    const pairs = [...pairsOf(item.title, s.vocab), ...pairsOf(item.text.slice(0, HELD_CHARS), s.vocab)];
    return holders.some((held) => pairs.every((p) => sortedHas(held.pairs, p)));
  }

  /**
   * Whether the session already handed the agent this item this turn — a second packet citing it is a same-turn
   * duplicate (D2089). Deliveries race across the paths (the push resolves while the slow path's re-reads are
   * awaited), so this is checked where each packet is finalized, not only where its candidates were ranked.
   */
  protected deliveredThisTurn(s: Session, itemId: string): boolean {
    return s.delivered.some((d) => d.itemId === itemId && d.turn === s.turn);
  }

  /**
   * Whether any of these cached items was fetched longer ago than `refreshAfterMs` (refreshing on), or, with
   * `verifyDelivery`, read before its source signalled a change (`doubted`): the fast path may not re-read it, so the
   * slow path, which does, delivers it.
   */
  protected stale(s: Session, scored: Scored[]): boolean {
    const now = this.now();
    if (this.config.verifyDelivery && scored.some((x) => this.doubted(s, x.item))) return true;
    const after = this.config.refreshAfterMs;
    if (after <= 0) return false;
    // A synced item counts by when the sync last read it too (D57): its source's copy may be current, but the fast
    // path stays for what was read recently, and the rest goes through the slow path, which answers from the local
    // index at no call and lets the judge, when there is one, rule (the fast path never asks it).
    return scored.some((x) => now - this.readAt(s, x.item, now) > after);
  }

  /**
   * Whether an item must be re-read before it is delivered (`verifyDelivery`): its source signalled a change since the
   * copy's read began (`Sync.signalledSince` on its `ItemCache.readMark`; D133: not since it was stored, which a
   * signal while the call was on the wire precedes) and no listing or notification has brought it again since. A
   * copy's age alone does not doubt it (D126: re-reading by age cost 4.6 connector calls and 0.33 s per task live, for
   * no measured gain; a silent source's changes reach Eden through the sync's polls and sweeps).
   */
  protected doubted(s: Session, item: ContextItem): boolean {
    // A ref notice's re-read still on the wire (D347): the copy held is from before the change.
    if (this.refreshing.size > 0 && this.refreshing.has(`${scopeKey(s.scope)}|${item.id}`)) return true;
    if (this.unswept(s.scope, item)) return true;
    const mark = this.deps.cache.readMark(s.scope, item.id);
    if (mark === undefined || this.sync?.signalledSince(s.scope, item.sourceId, mark) !== true) return false;
    // A re-read since that signal could not tell (a null that proves nothing): another says the same until it signals.
    const held = this.unverifiable.get(scopeKey(s.scope))?.get(item.id);
    if (held === undefined || this.now() - held.at > UNVERIFIABLE_HOLD_MS) return true;
    return this.sync.signalledSince(s.scope, item.sourceId, held.mark);
  }

  /**
   * `syncUnusedSweepMs` (D356): the item's source is one the user does not use, swept less often, and neither a sweep
   * nor any other read has seen this copy for longer than the daily sweep would have allowed (`syncSweepMs`): a
   * deletion the sweep has not seen yet may be behind it, so it is re-read before it is delivered or cited. O(1).
   */
  protected unswept(scope: Scope, item: ContextItem): boolean {
    const every = this.config.syncSweepMs;
    if (!(this.config.syncUnusedSweepMs > 0) || !this.sync) return false;
    const at = this.deps.cache.fetchedAt(scope, item.id);
    if (at === undefined) return false;
    const now = this.now();
    // A copy the last sweep did not list: the second miss that drops it may be a week away (on the longer sweep), and
    // a withheld copy's own early sweep is such a first miss (the MCP worst case cited 3 against 1). Whatever its age:
    // listed since, it would not be missed.
    if (this.sync.sweepMissed(scope, item.sourceId, item.id)) return true;
    return now - at > every && this.sync.sweepLapsed(scope, item.sourceId, now);
  }

  /** The citations of what was rendered. */
  protected cited(items: readonly ContextItem[]): Citation[] {
    return citationsOf([...items]);
  }

  /**
   * `shown` is what the agent receives when it is not the injection's own text (an ask's answer). With
   * `compactInjection`, each item is cut to what bears on `cue` (`compactText`) rather than to its first bytes.
   */
  protected deliver(
    s: Session,
    scored: Scored[],
    mode: InjectionMode,
    reason: string,
    cue: Cue,
    shown?: string,
    frame?: PacketFrame,
    undoWas?: Map<string, LedgerEntry | undefined>,
    cardNotes?: ReadonlyMap<string, string>,
  ): Injection {
    const spans = this.spans;
    const sp = spans?.open("deliver", cue.span, { items: scored.length });
    const injection = this.build(s, scored, mode, reason, cue, sp?.id ?? 0, shown, frame, undoWas, cardNotes);
    if (cue.request !== undefined) this.madeFor.set(injection, cue.request);
    if (sp) spans!.close(sp, { bytes: injection.text.length });
    return injection;
  }

  /**
   * What a delivery handed: the item's sketch (null for an ask's answer, which arrives with none), identifier
   * numbers and the turn, plus the bounded content terms a follow-up's `carry` inherits (D1976). Title first so
   * its most naming terms win the cap. Number-bearing terms are kept out: a carried identifier ("881") would
   * make the follow-up's own `contradicts` drop the sibling it was meant to reach.
   */
  protected recordDelivered(s: Session, item: ContextItem, sketch: Sketch | null): void {
    s.delivered.push({
      sketch,
      refs: idNumbers(`${item.title} ${item.text}`),
      itemId: item.id,
      turn: s.turn,
      terms: contentTerms(`${item.title} ${item.text.slice(0, DELIVERED_TEXT_CHARS)}`, s.vocab)
        .filter((t) => !/\d/.test(t))
        .slice(0, DELIVERED_TERMS),
      years: docYears(item),
      ...(docSpan(item, item.updatedAt ?? this.now()) !== null
        ? { span: docSpan(item, item.updatedAt ?? this.now())! }
        : {}),
    });
    if (s.delivered.length > 200) s.delivered.splice(0, s.delivered.length - 200);
  }

  protected trace(s: Session, t: Trace): void {
    // The session's last decisions, for `explain` (D277): content-free like the trace itself, dropped with the session.
    s.traces.push(t);
    if (s.traces.length > EXPLAIN_TRACES) s.traces.shift();
    try {
      this.deps.onTrace?.(t);
    } catch {
      // A broken sink never breaks a delivery.
    }
  }
}
