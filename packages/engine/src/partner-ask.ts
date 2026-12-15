/**
 * `PartnerAsk` (D2023): the partner's ask path, split out of `partner-verdict.ts` as it passed five thousand
 * lines — `ask` and its reader (`readAsk`), the push's ask-side work (`pushAgain`, `askLater` and
 * `behindStatuses`) and the frames both name (`lookupFrame`, `candidateFrame`). The verdict core it and the push share
 * stays in `partner-verdict.ts`; `ContextPartner` extends this class (the class chain and the R3 split:
 * `partner-core.ts`, `partner-delivery.ts`, `partner-check.ts`, `partner-verdict.ts`, `partner-freeze.ts`).
 */
import type { AskRequest, AskResponse, Injection } from "@eden/protocol";
import { sanitizeForStore } from "@eden/redact";

import { glossOf } from "./gloss";
import {
  READER_MAX_ITEMS,
  readerFocus,
  readerItem,
  readerNote,
  type ReaderInput,
  type ReaderRead,
  type ReaderKind,
} from "./reader";
import { itemMark } from "./push-check";
import { CONTACT_ASK, dayOf, startDay, timeWindow } from "./grounding";
import { stripFormInstructions, isImperative, MORE_VERBS } from "./probes";
import {
  ASK_BEHIND,
  UPDATED,
  buildCue,
  bulkMail,
  focusOf,
  rebuildVocab,
  renderedCount,
  legacyVersionOf,
  versionOf,
  within,
  type Cue,
  type PacketFrame,
  type Scored,
  type Session,
} from "./partner";
import {
  ASK_LATE_LEAD,
  ASK_NUDGE,
  CANDIDATES_LEAD,
  LOOKUP_HEAD_LEAD,
  LOOKUP_LEAD,
  LOOKUP_QUIET,
  LOOKUP_USE,
  renderPacket,
  rosterCounterparties,
} from "./render";
import { datedText } from "./days";
import { anchored } from "./settle";
import { distinctTermIds } from "./text";
import {
  ASK_ITEM_BYTES,
  ASKS_BLOCKERS,
  honestAnswer,
  ITEM_GONE,
  localDay,
  MAX_CANDIDATE_BYTES,
  MIN_OWN_READ_MS,
  NO_READ,
  PartnerVerdict,
  questionShaped,
  READER_POOL_CAP,
  sameEntry,
  SEARCHING,
  userCacheKey,
} from "./partner-verdict";
import type { AskInternal, ReaderReport, ReadOpts, SearchedLive, SourceStatus } from "./partner-verdict";
import { ENCODER_READ } from "./partner-verdict";

/** The scan items whose counterparties can actually reach the 24-name roster: each name's first occurrence. */
function rosterContributors(
  scan: readonly Scored[],
  identity: { self?: string | null; userIs?: string | null; userAddresses?: readonly string[] },
  names: ReadonlyMap<string, string>,
): Scored[] {
  const byId = new Map(scan.map((x) => [x.item.id, x] as const));
  return rosterCounterparties(
    scan.map((x) => x.item),
    { ...identity, names },
  ).flatMap(({ item }) => {
    const x = byId.get(item.id);
    return x ? [x] : [];
  });
}

function readingOutcome(got: ReaderRead | "late"): "late" | "budget" | "none" {
  if (got === "late") return "late";
  if (got.overBudget) return "budget";
  return "none";
}

/**
 * Whether `a` becomes `b` with exactly one insertion, deletion, substitution or adjacent transposition
 * (D2254) — the shapes a typo takes. O(length) with early outs; both inputs are short entity words.
 */
export function oneEditAway(a: string, b: string): boolean {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    let diff = -1;
    for (let i = 0; i < la; i++) {
      if (a[i] === b[i]) continue;
      if (diff >= 0) {
        // A second differing position is one edit only as the transposition of the pair: "cloudlfare" answers
        // "cloudflare" exactly as a substitution count of two ordered the other way.
        return i === diff + 1 && a[diff] === b[i] && a[i] === b[diff] && a.slice(i + 1) === b.slice(i + 1);
      }
      diff = i;
    }
    return diff >= 0;
  }
  // One apart: the longer drops a character.
  const [long, short] = la > lb ? [a, b] : [b, a];
  let i = 0;
  while (i < short.length && long[i] === short[i]) i++;
  return long.slice(i + 1) === short.slice(i);
}

/** `searched` for a second pass that makes no calls or plans of its own. */
function uncostedSearch(searched: SearchedLive): SearchedLive {
  const { plans: _plans, ...rest } = searched;
  return { ...rest, calls: 0, ...(rest.syncCalls !== undefined ? { syncCalls: 0 } : {}) };
}

export abstract class PartnerAsk extends PartnerVerdict {
  /**
   * `readerPushBehind`: once the poll the push did not wait for is done, and only if it stored something, the push is
   * ranked again on the refreshed index and read once more (`again`: no second search, no further re-read). A pool the
   * poll left as it was reads as the same reader input, a cache hit with no call. Nothing runs for a closed session or
   * for a request the user has since followed with another. Never throws.
   */
  private pushAgain(
    s: Session,
    request: AskRequest,
    internal: AskInternal,
    polled: Promise<boolean>,
    searched: SearchedLive,
    prev: Injection | null,
  ): void {
    const work = polled
      .then(async (fresh) => {
        if (!fresh || s.closed || this.sessions.get(s.key) !== s) return;
        if (internal.request !== undefined && internal.request !== s.requests) return;
        // The calls were the first reading's; the second makes none (nor any plan) of its own.
        const again = uncostedSearch(searched);
        await this.ask(request, {
          push: true,
          request: internal.request,
          turn: internal.turn,
          // The first pass's `open` carries over: a refreshed push of an opened request is still an opened push
          // (pushOpenConstraint, D2011) — the poll finding new items must not hand what the first pass refused.
          open: internal.open,
          ...(internal.implicitAsk !== undefined ? { implicitAsk: internal.implicitAsk } : {}),
          again: { searched: again, prev },
        });
      })
      .catch(() => {});
    this.addBehind(s, work);
  }

  /**
   * `askBehind` (D430): once the work an explicit ask stopped waiting for is done, and only if it stored something,
   * the ask is ranked again on the refreshed index (`internal.late`: no second search) and what it would now cite that
   * its answer did not is queued for the agent's next take. Nothing runs for a closed session or once the user has
   * sent another request. Never throws.
   */
  private askLater(
    s: Session,
    request: AskRequest,
    polled: Promise<boolean>,
    searched: SearchedLive,
    cited: readonly string[],
  ): void {
    const asked = s.requests;
    const work = polled
      .then(async (fresh) => {
        if (!fresh || s.closed || this.sessions.get(s.key) !== s || s.requests !== asked) return;
        // The calls were the answer's; the follow-up makes none (nor any plan) of its own.
        const again = uncostedSearch(searched);
        await this.ask(request, { late: { searched: again, cited: new Set(cited), request: asked } });
      })
      .catch(() => {});
    this.addBehind(s, work);
  }

  /**
   * `askBehind` (D430): each chosen source's status once the ask stops waiting. A copy answered here that was cut or
   * not current gives its live search's outcome once that has settled (D127: a timeout or error is named), "local"
   * once its poll made it current, "error" when the work behind is done and its poll did not make it current
   * ("timeout" for a cut copy that was not searched), and "searching" (not answered: the answer says so, never an
   * all-clear) while that work runs.
   */
  private behindStatuses(
    s: Session,
    searched: SearchedLive,
    cut: ReadonlyMap<string, string>,
    settled: boolean,
  ): SourceStatus[] {
    const pending = new Set(searched.behindLocal ?? []);
    const now = this.now();
    const sv = this.sync!.view(s.scope);
    return (searched.sources ?? []).map((x) => {
      if (!pending.has(x.sourceId)) return x;
      const done = cut.get(x.sourceId);
      if (done !== undefined) return { sourceId: x.sourceId, status: done };
      const whole = sv.complete(x.sourceId);
      if (whole && sv.current(x.sourceId, now)) return x;
      if (!settled) return { sourceId: x.sourceId, status: SEARCHING };
      // The work is done and the copy is still not current: its poll failed or was skipped after failures (the
      // 2026-11-05 audit's false all-clear: never "local" or "stale"), or a cut copy got no live search (too little of
      // the deadline left, D148) and answered nothing older than its cut.
      return { sourceId: x.sourceId, status: whole ? "error" : "timeout" };
    });
  }

  async ask(request: AskRequest, internal: AskInternal = {}): Promise<AskResponse> {
    const t0 = performance.now();
    this.deps.cards?.foreground(request);
    const thawing = this.deps.cache.ready(request); // D325, as in `observe`.
    if (thawing) await thawing;
    const spans = this.spans;
    const root = spans?.open("ask", 0, { async: true });
    const s = this.session(request);
    // An ask is a sighting too (D2005): an ask-only integration (an MCP client) never sends `observe`, and its
    // user's backfill still starts at their first question.
    this.seen(s.scope);
    // An ask-only session (an MCP client) never runs observe, which keeps the session vocabulary bounded.
    if (s.vocab.size > this.config.maxSessionTerms) rebuildVocab(s, this.config.maxSessionTerms);
    // Form-of-reply instructions ("Answer in one sentence.") are stripped before anything reads the question:
    // their words name nothing a source holds and dilute every term score below (D2185).
    const question = stripFormInstructions(sanitizeForStore(request.question));
    // `itemId` (D2022, A2): an earlier citation's id asks for that item itself — the parts bearing on the question
    // in full, where an answer's items are cut at `askItemBytes`. The item comes from the cache — a cited item is
    // held — and a copy a sweep or signal doubted is re-read as an ordinary answer would check it. No search, no
    // model, nothing charged; a session's tally is untouched.
    if (request.itemId !== undefined) {
      const at = this.now();
      const item = this.deps.cache.get(s.scope, request.itemId, at);
      if (item === null) {
        if (root) spans!.close(root, { item: 0 });
        return { answer: ITEM_GONE, citations: [], usedModel: false, costUsd: 0, latencyMs: performance.now() - t0 };
      }
      const itemCue: Cue = {
        text: question,
        entities: [],
        key: "",
        id: "item",
        time: null,
        at,
        raw: question,
        offset: this.deps.cache.offsetOf(s.scope),
      };
      if (root) itemCue.span = root.id;
      // The same freshness check an ordinary answer applies (the review): a copy a sweep or signal doubted is
      // re-read before it is served, and one the sources no longer hold answers as gone.
      const held = await this.verifyItems(s, [{ item, score: 0, matched: 0, sketch: null }], itemCue);
      const latencyMs = performance.now() - t0;
      if (root) spans!.close(root, { item: held.length === 0 ? 0 : 1 });
      if (held.length === 0 || s.closed) {
        return { answer: ITEM_GONE, citations: [], usedModel: false, costUsd: 0, latencyMs };
      }
      // `held` carries the copy the re-read confirmed — a changed one, where `item` is the superseded copy in hand.
      const fresh = held[0]!.item;
      const focus = focusOf(itemCue);
      const answer = renderPacket([fresh], {
        maxBytes: ASK_ITEM_BYTES + 1_024,
        packetCoversLine: this.config.packetCoversLine,
        focus,
        itemBytes: ASK_ITEM_BYTES,
        self: this.deps.cache.selfOf(s.scope),
        userIs: this.deps.cache.userNameOf(s.scope),
        userAddresses: this.deps.cache.userAddressesOf(s.scope),
        ...(this.config.dateAnchor ? { today: this.dateAnchorWords(s.scope) } : {}),
        ...(this.config.compactParts ? { split: true } : {}),
      });
      return { answer, citations: this.cited([fresh]), usedModel: false, costUsd: 0, latencyMs };
    }
    // Extraction readiness is sampled before the lookup and before anything reads extraction-derived state
    // (intent hits and memory facts): a batch that finishes mid-ask still leaves this answer computed without
    // what extraction had not yet read. The answer-time sample below catches extraction the lookup itself queues.
    const extractingAtStart = this.deps.cards?.pending(s.scope) === true;
    // `requestGloss` (F1, D1153): a request in another language also searches with the English its words mean, ahead
    // of its own words so the cue's term cap keeps them. The request itself (`raw`) is left as written.
    const gloss = this.config.requestGloss ? glossOf(question) : "";
    const ids = distinctTermIds(gloss ? `${gloss}\n${question}` : question, s.vocab);
    const at = this.now();
    const offset = this.deps.cache.offsetOf(s.scope);
    // `pushDaySeats` (G1, D1400): the request's days read past `timeWindow`: a bare day of the month given its month
    // (`datedText`), and the glossary's English beside the request, so a weekday in another language is a day too.
    // Read in place of the cue's own reading, which would be thrown away (D1933).
    const time =
      this.config.pushDaySeats > 0
        ? timeWindow(datedText(gloss ? `${question}\n${gloss}` : question, at, offset), at, offset, {
            months: this.config.monthWindows,
          })
        : undefined;
    const cue = buildCue(question, ids, s.vocab, at, offset, this.config.probes, time, {
      months: this.config.monthWindows,
    });
    // The push's recomposition rebuilds the cue from the request's raw text, and the widening `carry` gave the
    // observe-path cue never reaches it (D2255): measured on the probe, the follow-up's candidates pass read
    // "cloudflare" alone where the observe pass read "cloudflare last pay" — the payment shape never fired and
    // the vendor's coverage-heavy noise seated exactly as if the frame had never carried. The widening is the
    // question's own exactly as the first pass's was: the session's last request is this one, its terms already
    // hold the frame, and the entity words exclude themselves — carrying it again yields the same text.
    if (internal.push === true) this.carry(s, cue);
    if (this.config.askRerank > 0 && this.deps.crossEncoder && internal.push !== true) ENCODER_READ.add(cue);
    // A name typed lowercase is the user's entity exactly as the capitalised one is (D2242): the extraction reads
    // capitalised runs, so measured on the real corpus "what did cloudflare charge me in october?" — the natural
    // typing — extracted no entity at all, and the windowed spend lane seated the whole window's cross-vendor
    // payments for a question about one vendor. What the corpus knows as a party, the question's lowercase word
    // names: the alias table already holds every party's words, and the exact full-name form among them is the
    // one the typing means — a mere fragment of a party's name ("cloud" of Impossible Cloud) is the subsumption
    // problem (D2228), never an entity of its own.
    {
      const orgs = this.deps.cache.orgWords(s.scope);
      const people = new Set<string>();
      for (const full of this.deps.cache.aliasTable(s.scope).keys()) people.add(full);
      // `entityTypos` off (the lane ablation, D2350): no word is read, so neither the lowercase party nor the typo.
      const typed = this.config.entityTypos ? (question.toLowerCase().match(/\p{L}+/gu) ?? []) : [];
      for (const w of typed) {
        if (w.length < 3 || cue.entities.some((e) => e.toLowerCase() === w)) continue;
        // An organisation the user's own senders vouch for, or a person the corpus names, typed lowercase: the
        // user's entity exactly as the capitalised spelling (D2242). A mere fragment of a name is the
        // subsumption problem (D2228), never an entity of its own — only the exact org word or full name reads.
        if (orgs.has(w) || this.deps.cache.isPerson(s.scope, w)) {
          cue.entities.push(w);
          continue;
        }
        // One edit off the vouched word is the typo of it (D2254): "cloudlfare" means cloudflare exactly as the
        // exact typing does — and the corrected entity is what composes, so the anchor lane (D2232) seats the
        // vendor's own items however the question's words match. The guards are the mistake's shape: a word the
        // corpus itself uses is never corrected (the user means the word they typed — "model" beside modal
        // stays a word); short words carry too little evidence; and the first letter holds, the keystroke a
        // typo almost never is. One edit, never two: a second edit away is another word altogether.
        if (w.length < 5 || !this.deps.cache.isRare(s.scope, w, 0.005)) continue;
        for (const org of orgs) {
          if (org.length < 5 || org[0] !== w[0]) continue;
          if (oneEditAway(w, org)) {
            cue.entities.push(org);
            break;
          }
        }
      }
    }
    if (gloss) cue.gloss = gloss;
    if (root) cue.span = root.id;
    // A contact enumeration asks for the roster, not the few best (D2319): seat `contactEnumItems` of them unless
    // the caller passed its own count — the plugin path never does, and the byte budget caps the render either way.
    const contactAsk = CONTACT_ASK.test(cue.raw);
    const limit = request.maxItems ?? (contactAsk ? this.config.contactEnumItems : 5);
    // `readerPushBehind`: the push reads the index as it stands while the sync's poll runs behind (the agent's asks
    // wait for it only with `askBehind` off, D430). Its second reading, once the poll has stored something, reuses the
    // first one's search.
    const behind =
      internal.push === true &&
      internal.again === undefined &&
      this.config.readerPushBehind &&
      this.config.syncPollBehind &&
      this.config.syncOnDemand;
    // `askBehind` (D430): an explicit ask's lookup runs behind as the push's does, and the ask waits for that work only
    // `askBehindWaitMs`. Its follow-up (`internal.late`) reuses the first search and starts none.
    const askBehind =
      !internal.push &&
      internal.again === undefined &&
      internal.late === undefined &&
      this.config.askBehind &&
      this.config.pushCutBehind &&
      this.config.syncLocalComplete &&
      this.config.syncPollBehind &&
      this.config.syncOnDemand &&
      this.sync !== null;
    if (askBehind) cue.cutStatus = new Map();
    let searched =
      internal.again?.searched ??
      internal.late?.searched ??
      (await this.searchLive(s, cue, this.config.askSources, behind || askBehind));
    // Whether the work behind the ask was done when it answered; false leaves a follow-up for what it stores.
    let settled = true;
    if (askBehind && searched.behindLocal?.length) {
      const waiting = spans?.open("ask.wait", cue.span, { async: true });
      // No work behind at all (no poll, no search started) is settled: each such copy is then named, never "local".
      settled = cue.polled ? (await within(cue.polled, this.config.askBehindWaitMs)) !== null : true;
      if (waiting) spans!.close(waiting, { settled });
      searched = { ...searched, sources: this.behindStatuses(s, searched, cue.cutStatus!, settled) };
    }
    const { calls: sourceCalls, plans, probed, local, syncCalls } = searched;
    // `intent`: what the question would change, by the requests written for each item (no model, no call).
    const intentFound = this.intentFinds(s, cue);
    const extra = [...intentFound.keys()];
    const semantic = await this.semanticHits(s, cue, this.config.denseFusion > 0 && internal.push !== true);
    // Readiness is sampled after dense recall ran, so the coverage it computed this request is what the answer
    // is described by; undefined where no semantic index is wired (the field then stays off entirely).
    const coverage = this.deps.semantic?.coverageOf(s.scope);
    // Ingestion completeness is the other half of readiness: coverage only counts items already held,
    // so a corpus still in its first pass reads falsely complete without this (measured on the real
    // benchmark: facts with older mtimes starved behind bulk noise for hours while answers read warm).
    const backfilling = this.sync?.backfillIncomplete(s.scope, searched.listable) ?? false;
    const ranking = spans?.open("rank", cue.span);
    // `askExpand` (D2029): explicit asks, and the push whose message is itself a question — one asked in
    // chat is an implicit ask, measured on the production shape (D2248): the exact-word path's twelve
    // coverage seats filled with the vendor's verification-code mail and newsletters, the receipt the
    // question named never a candidate at all, the packet handed to the agent noise end to end. The
    // conservative reading is the design for a message that is not a question: a statement or instruction
    // stays on the exact-word path exactly as before.
    const askingShape = questionShaped(cue.raw);
    // `denseFusion` (D2361): the explicit ask merges the lexical order and the dense order by rank, not by score.
    const fusing = this.config.denseFusion > 0 && internal.push !== true && (semantic?.size ?? 0) > 0;
    // The contact enumeration's instruction shape is ask-shaped however it is phrased (D2325): "find X … cut any
    // I've reached out to" is an imperative, so the push path's question test never expands it, no groups are
    // built, and the lane the instruction exists for never fires — measured live end-to-end, the composite push's
    // roster carried four names where the ask path's carried twenty-four. The conservative reading (D2248) is
    // untouched for every other instruction: this shape is the enumeration itself, never a stray contact word.
    const contactShaped = internal.push === true && this.config.contactLane && contactAsk;
    const scored = this.rank(s, cue, {
      ignoreLedger: true,
      probed: extra.length > 0 ? [...(probed ?? []), ...extra] : probed,
      expand: this.config.askExpand && (internal.push !== true || askingShape || contactShaped),
      ...(semantic ? { semantic } : {}),
      ...(fusing ? { fuse: true } : {}),
    });
    if (ranking) spans!.close(ranking, { candidates: scored.length });
    // The roster reads the lane's whole scan, not the byte-capped seating (D2324): in a composite instruction
    // the coverage competition crowds first-touch threads out of the frame though every one is an answer, and
    // the roster line carries the enumeration in a fraction of the bytes the bullets would. Score order — the
    // pool is not sorted here. Computed once for every path the pool feeds: the explicit answer, and the push's
    // frames below (a composition the roster would otherwise never reach, the review finding). The scan is wide,
    // but not wider than the request: a contact contradicted by the year or party the request names is no answer.
    const laneScan =
      this.config.contactLane && contactAsk
        ? scored.filter((x) => x.contactLane && !this.contradicts(x, cue)).sort((a, b) => b.score - a.score)
        : [];
    // Verification reads only what the roster can say: the first copy of each distinct counterparty, capped with
    // the line at 24. A scan of thousands costs no re-reads when nothing doubts it, and never widens a change
    // signal's re-read fan-out beyond the names the packet could carry.
    const laneRoster =
      laneScan.length > 0
        ? rosterContributors(
            laneScan,
            {
              self: this.deps.cache.selfOf(s.scope),
              userIs: this.deps.cache.userNameOf(s.scope),
              userAddresses: this.deps.cache.userAddressesOf(s.scope),
            },
            this.addressBookOf(s),
          )
        : [];
    // Only anchored intent hits are fused in (`anchoredIntents`); every hit still withholds the guard's line.
    const intents = this.anchoredIntents(s, cue, intentFound);
    // The candidates' facts (`decide.ts`), for the lab's dump.
    const facts = this.deps.onCandidates
      ? this.factsOf(s, cue, scored, "ask", { probed: new Set(probed ?? []), bridged: new Set(), carded: new Map() })
      : [];
    const grounding = spans?.open("ground", cue.span);
    // What the question's people and days ground comes first (D44); a named day's other events only through it, so
    // a question about a topic is not padded with that day's calendar.
    const onDay = (x: Scored) =>
      cue.time?.days.has(startDay(x.item, cue.offset) ?? "") === true || x.dayCls !== undefined;
    const grounded = this.grounded(
      s,
      cue,
      scored.filter((x) => (x.admit ?? x.score) >= this.config.candidateScore || onDay(x)),
      "ask",
    ).items;
    if (grounding) spans!.close(grounding, { grounded: grounded.length });
    // The pool `grounded` reads was gated on `contradicts`; the tail beside it was not — a look-alike scoring
    // on shared words alone (another party's booking, another year's) would ride it in ungated (D2060).
    const lexical = [
      ...grounded,
      ...scored.filter(
        (x) => (x.admit ?? x.score) >= this.config.candidateScore && !grounded.includes(x) && !this.contradicts(x, cue),
      ),
    ];
    // `groundedLead` off (D2361): the grounded items compete on their scores beside the rest, not ahead of them.
    if (!this.config.groundedLead) lexical.sort((a, b) => b.score - a.score);
    const fused = intents.size > 0 ? this.fuseIntent(lexical, scored, intents) : lexical;
    // The stale sibling answers the ask no better than the current record, so it sorts after everything that
    // is not stale: demoted past the cap it still reaches the widened pool for `askReader` to see it there.
    const staleOf = this.staleSibling(s, cue, cue.entities, fused);
    const stale = (x: Scored) => this.staleSelf(x.item, cue) || staleOf(x.item);
    let order = [...fused.filter((x) => !stale(x)), ...fused.filter(stale)];
    // Dense-primary seating: on real corpora the measured failure was the lexical algebra burying dense
    // winners under term-matched noise — raw cosine ranked the fact first of 1,223 while the ask returned
    // pure noise. Hits within a leader-relative cosine band lead the pool in cosine order, even when the
    // lexical score never admitted them; everything else keeps the lexical order behind them. Cosine
    // alone can over-trust a look-alike, so the band stays narrow and the reader below still decides.
    if (fusing) {
      // Reciprocal-rank fusion: each list's rank is evidence whatever its scale. Cosine is not calibrated across
      // embedders or queries — a static table's cosines crowd one narrow band — so no score of one list is
      // compared with the other's; an item both lists rank high leads, and one list's best still places.
      const k = this.config.denseFusion;
      const byId = new Map(scored.map((x) => [x.item.id, x] as const));
      const denseOrder = [...semantic!.entries()]
        .map(([id, cosine]) => ({ x: byId.get(id), cosine }))
        .filter((h): h is { x: Scored; cosine: number } => h.x !== undefined && !this.contradicts(h.x, cue))
        .sort((a, b) => b.cosine - a.cosine)
        .map((h) => h.x);
      const fusedScore = new Map<Scored, number>();
      order.forEach((x, i) => fusedScore.set(x, 1 / (k + i + 1)));
      denseOrder.forEach((x, i) => fusedScore.set(x, (fusedScore.get(x) ?? 0) + 1 / (k + i + 1)));
      const all = [...fusedScore.keys()];
      order = all.sort((a, b) => Number(stale(a)) - Number(stale(b)) || fusedScore.get(b)! - fusedScore.get(a)!);
    } else if (semantic?.size) {
      const byId = new Map(scored.map((x) => [x.item.id, x] as const));
      const denseHits = [...semantic.entries()]
        .map(([id, cosine]) => ({ x: byId.get(id), cosine }))
        .filter((h): h is { x: Scored; cosine: number } => h.x !== undefined && !this.contradicts(h.x, cue))
        .sort((a, b) => b.cosine - a.cosine);
      const leader = denseHits[0]?.cosine ?? 0;
      if (leader > 0) {
        // Membership by cosine, order by staleness then the lexical-fused score: measured on real
        // corpora, adapted geometry separates facts from noise decisively but collapses ordering
        // within the fact class — cosine order inside the band is near-noise, while the lexical score
        // still discriminates which fact the words are about. The band re-seats ahead of the stale
        // demotion above, so it keeps the same discipline itself: a superseded copy never leads its
        // current record no matter how the words score it.
        const band = denseHits
          .filter((h) => h.cosine >= leader * 0.85)
          .map((h) => h.x)
          .sort((a, b) => Number(stale(a)) - Number(stale(b)) || b.score - a.score);
        const seated = new Set(band.map((x) => x.item.id));
        order = [...band, ...order.filter((x) => !seated.has(x.item.id))];
      }
    }
    if (this.config.askRerank > 0 && this.deps.crossEncoder && internal.push !== true && order.length > 1)
      order = await this.reranked(s, cue, order, stale);
    // `askUnsureItems` (D2370): the encoder doubting its best, the answer shows more of the pool.
    const top = this.encoderTop.get(cue);
    const unsure = top !== undefined && top < this.config.askUnsureScore && request.maxItems === undefined;
    const wide = unsure ? Math.max(limit, this.config.askUnsureItems) : limit;
    let chosen = order.slice(0, wide);
    // `askReader` (D95): one budgeted model call reads the widened pool; the items it says bind lead, with its bearing.
    // An explicit ask waits `askReaderWaitMs` for it; the push waits for the reading itself (the observe that started
    // it stops waiting at `readerPushWaitMs`), bounded by the reader's call and the session's close.
    const readOpts: ReadOpts = {
      push: internal.push === true,
      ...(internal.request !== undefined ? { request: internal.request } : {}),
    };
    // `pushCandidates` (D236, D237): no reader call, on the push or on an ask (the agent reads the candidates).
    const candidating = this.config.pushCandidates > 0;
    // Entity discipline (D2216), only where no model judgment reads the pool after it: a lane seat (grounded,
    // intent-fused) is weak evidence beside the request's own entity — measured on the real corpus, a payment
    // question naming the vendor seated the user's own commitment threads (grounded through common words,
    // holding no entity term) ahead of the vendor's invoices the lexical algebra ranked first, and the
    // candidates packet's byte budget starved them off the pool. A reader's or check's own reading is stronger
    // evidence than the flag and keeps its say; where none runs, entity-holding candidates lead in their
    // existing order — newest first among themselves only when the asking shape is temporal-last ("last pay",
    // "most recent"), so a scheduling question keeps the upcoming event's lead — and nothing leaves the pool:
    // a true answer that never repeats the name demotes only past the items the name does tie.
    // The check reads only the pool's head, so the discipline composes before it exactly as before the reader:
    // measured on the production shape (D2247), excluding it where a check is wired left the coverage-ordered
    // head noise the perfect judgment could only hand back — the receipt never reached the judgment at all.
    // The reader's presence in the configuration is not its reading (D2227): `readAsk` returns before any call
    // for a cue that is no imperative and asks no blockers — the plain question shape an ask_context takes — so a
    // question-shaped ask has no model judgment downstream of it even with the reader wired, and the lane seats it
    // does not discipline outrank the entity evidence exactly as where no reader exists at all.
    const readerReads =
      this.config.askReader &&
      this.deps.reader &&
      (isImperative(cue.raw, MORE_VERBS) ||
        (s.request !== undefined && isImperative(s.request.raw, MORE_VERBS)) ||
        ASKS_BLOCKERS.test(cue.raw));
    if (this.config.entityLead && (candidating || !readerReads) && order.some((x) => x.entity)) {
      const temporalLast = /\b(last|latest|most recent|newest)\b/i.test(`${cue.raw} ${cue.text}`);
      const entity = order.filter((x) => x.entity);
      if (temporalLast) {
        const stamp = (x: Scored) =>
          x.item.meta?.start ?? (x.item.updatedAt !== undefined ? new Date(x.item.updatedAt).toISOString() : "");
        entity.sort((a, b) => stamp(b).localeCompare(stamp(a)));
      }
      // The payment and window orderings below are `paymentOrder`'s (the lane ablation, D2350): off, the class
      // keeps its coverage order, newest first only for the temporal-last shape above.
      // "What did I pay" asks of a payment, and a payment is the mail that carries one (D2230): the invoice
      // bears the amount, the vendor's verification codes and registration notices around it only mention
      // paying in the abstract. The shape disciplines every payment ask, temporal or not (D2235): a multi-entity
      // "what did I pay X and Y" names no last, and its invoices sat beneath registration noise exactly as the
      // single-vendor's did — the newest-first ordering is what "last" adds, not the shape. Measured on the real
      // corpus: without it both vendors' registration notices outranked both invoices.
      if (
        this.config.paymentOrder &&
        /\b(pay|paid|payment|payments|cost|costs|invoice|invoices|receipt|receipts|charge|charged|spent|spend|bill|billed|price|prices|expensive|cheaper|cheapest)\b/i.test(
          // The carried frame is the question exactly as the typed one (D2255), exactly as the subject lane reads it.
          `${cue.raw} ${cue.text}`,
        )
      ) {
        // The shape names itself in the title exactly as the spend enumeration reads it (D2240, extended to
        // the ordering here): the bare currency test cannot tell an amount the document is ABOUT from one it
        // mentions — measured on the real corpus, the vendor's "what your plan unlocks" marketing carries a
        // price and outranked the invoice for "what did I last pay", newest-first within the shaped class.
        const paymentShape = (x: Scored) =>
          /\b(receipt|invoice|invoices|payment|payments|charge|charged|order confirmation|billing|bill)\b/i.test(
            x.item.title ?? "",
          ) && /[£$€]\s?\d/.test(`${x.item.title ?? ""} ${x.item.text ?? ""}`);
        const shaped = entity.filter(paymentShape);
        const plain = entity.filter((x) => !paymentShape(x));
        // The vendor's own mail leads each class (D2234): a common-word entity wears the flag in every body
        // that shares it — "link" is in a quarter of the corpus — so the entity class alone discriminates
        // nothing there, and a noise thread carrying a price read as payment-shaped as the vendor's receipt.
        // The sender position is the evidence the body cannot fake: the vendor's own payment mail first, then
        // payment-shaped noise, then the vendor's other own mail, then the rest — each newest-first within,
        // the sort above already having ordered them so.
        const own = (xs: Scored[]) => [...xs.filter((x) => x.sender), ...xs.filter((x) => !x.sender)];
        entity.length = 0;
        entity.push(...own(shaped), ...own(plain));
      }
      // The window the ask names disciplines the entity class too, last of the orderings (D2243): "what did
      // cloudflare charge me in october?" asks OF october — measured on the real corpus the window's two invoices
      // led on coverage and the vendor's november and december mail crowded the rest of the packet exactly as if
      // the window were not there. The in-window items lead the class, the out-of-window follow it, and the sort's
      // stability keeps the payment and sender orderings reading within each half: the window is the asking, and
      // an item outside it is context for the asking, never its answer. A one-day window is excepted: "pay it today"
      // is a deadline, not a scope, and disciplining on it demotes exactly the standing constraints the packet
      // exists to carry. The item's own day reads as the spend
      // enumeration reads it: the event's start for an event, the mail's delivery for a mail.
      if (this.config.paymentOrder && cue.time && cue.time.days.size > 1) {
        const inWindow = (x: Scored) => {
          const day =
            startDay(x.item, cue.offset) ??
            (x.item.updatedAt !== undefined ? dayOf(new Date(x.item.updatedAt).toISOString(), cue.offset) : null);
          return day !== null && cue.time!.days.has(day);
        };
        entity.sort((a, b) => Number(inWindow(b)) - Number(inWindow(a)));
      }
      order = [...entity, ...order.filter((x) => !x.entity)];
      chosen = order.slice(0, limit);
    }
    // `askBehind`'s follow-up (`internal.late`) reads nothing: it makes no call of its own, model or source (D430).
    const reading =
      this.config.askReader && this.deps.reader && !candidating && internal.late === undefined
        ? await this.readAsk(
            s,
            cue,
            [...order, ...scored],
            chosen,
            limit,
            internal.push ? Infinity : this.config.askReaderWaitMs,
            readOpts,
          )
        : null;
    if (reading) chosen = reading.chosen;
    // `askNudge` (D316, D317): an ask in the request a nudged packet went out for also lists the push pool's items past
    // those handed that hold one of the request's anchors (its current copies). They take at most half the answer's
    // seats (rounded up), from the end, and never the ask's own first: the answer still cites at most `maxItems` (the
    // protocol's bound) and keeps its best match for the question (none are added at `maxItems` 1).
    if (!internal.push && this.config.askNudge && s.nudged?.request === s.requests) {
      const { anchors, deeper } = s.nudged;
      const have = new Set(chosen.map((x) => x.item.id));
      const extra: Scored[] = [];
      const seats = Math.min(Math.ceil(limit / 2), limit - 1);
      for (const id of deeper) {
        if (extra.length >= seats) break;
        if (have.has(id)) continue;
        const item = this.deps.cache.get(s.scope, id, this.now());
        if (item && !bulkMail(item) && anchored(item, anchors))
          extra.push({ item, score: 0, matched: 0, sketch: null });
      }
      chosen = [...chosen.slice(0, Math.max(0, limit - extra.length)), ...extra];
    }
    // `askBehind` (D430): the follow-up of an ask that answered before its sources were read. What it would cite now
    // that the answer did not, and the agent has not been handed, goes out as a packet for the next take, re-checked
    // like any delivery; nothing for a closed session or a request the user has since followed with another.
    if (internal.late) {
      const { cited, request: asked } = internal.late;
      // Only what the sources still being read could have brought (the answer's own sources answered it), re-read as
      // strictly as the answer was (D211): an item the answer left out as not re-checked is not handed over as news.
      const reading = new Set(searched.behindLocal ?? []);
      const fresh = chosen.filter(
        (x) => reading.has(x.item.sourceId) && !cited.has(x.item.id) && s.ledger.isFresh(x.item.id, s.turn),
      );
      const was = new Map(fresh.map((x) => [x.item.id, s.ledger.entry(x.item.id)] as const));
      const current = () => !s.closed && s.requests === asked;
      const strict = { unconfirmed: new Map<string, number>(), unswept: new Map<string, number>() };
      let checked = fresh.length > 0 && current() ? await this.verifyItems(s, fresh, cue, strict) : [];
      // As the push (audit A11): an item handed out during the re-reads is not marked twice.
      checked = checked.filter((x) => {
        const now = s.ledger.entry(x.item.id);
        if (!(now === undefined || sameEntry(was.get(x.item.id), now))) return false;
        return x.revised === true || !this.deliveredThisTurn(s, x.item.id);
      });
      const frame = {
        lead: ASK_LATE_LEAD,
        itemBytes: this.config.compactItemBytes,
        maxBytes: this.config.maxInjectionBytes,
      };
      const injection =
        checked.length > 0 && current()
          ? this.deliver(s, checked, "proactive", `${ASK_BEHIND}${cue.id}`, cue, undefined, frame)
          : null;
      if (injection) {
        // Undoable, so a packet the agent has not taken when the user's next request comes is withdrawn whole.
        this.keepUndo(s, injection, checked, was);
        this.queuePending(s, injection);
      }
      const latencyMs = Math.round(performance.now() - t0);
      this.trace(s, {
        sessionId: s.id,
        turn: s.turn,
        event: "ask",
        decision: injection ? "sources" : "silent",
        reason: "ask behind",
        latencyMs,
        sourceCalls: 0,
        modelCalls: 0,
        costUsd: 0,
        itemIds: injection ? injection.citations.map((c) => c.itemId) : [],
      });
      if (root) spans!.close(root, { session: s.id, turn: s.turn, decision: "ask-behind", delivered: !!injection });
      return { answer: "", citations: [], usedModel: false, costUsd: 0, latencyMs };
    }
    // `readerPush`: the ask was the engine's own, for the user's request. What the reader flagged goes to the agent as
    // a proactive packet (queued, taken before its next model request); nothing else is answered or handed out.
    if (internal.push) {
      // `pushOpen` (D702): a message the verb lists do not know is not kept as an acting request: a plan alert
      // (D301) quotes the request it is about, and an opened message may be a remark.
      if (this.config.planConflict && internal.again === undefined && !internal.open) this.noteActed(s, cue);
      // `readerPushKinds`: only the kinds pushed unasked (a "changes" bearing is the reader's least precise).
      const pushes = new Set<string>(this.config.readerPushKinds);
      // A question the push opened itself is an implicit ask; a question-formed instruction ("Can you move…?")
      // stays on the push's action path. `observe` decides once so an indirect extraction cannot split the reading.
      const implicitAsk = internal.implicitAsk ?? (askingShape && internal.open === true);
      // `pushCandidates` (D236): the pool's top, for the agent to judge, in place of the reader's flags.
      const gate = candidating ? this.pushGate(s, cue, [...order, ...scored], internal.byDay === true) : null;
      // `pushCheck` (D500, D828): one budgeted call over the pool, only when the gate would hand candidates. With no
      // checker wired (no model key) no await is added: the push's timing (which turn it lands in) stays as it was.
      const check =
        gate && this.config.pushCheck && this.deps.checker
          ? await this.checkPush(s, cue, gate, internal.request, internal.deadline, { implicitAsk, askRanked: chosen })
          : null;
      if (check && s.closed) {
        // The session closed while the check ran: its call was paid for, so it is traced on its own.
        if (check?.called) this.traceCheck(s, check, t0);
        return {
          answer: "",
          citations: [],
          usedModel: false,
          costUsd: 0,
          latencyMs: Math.round(performance.now() - t0),
        };
      }
      const candidates = gate
        ? this.candidatesOf(s, cue, gate, { check, askRanked: implicitAsk ? chosen : undefined })
        : null;
      let flagged: Scored[] = [];
      if (candidates) flagged = candidates.items;
      else if (reading)
        flagged = chosen.filter((x) => reading.notes.has(x.item.id) && pushes.has(reading.kinds.get(x.item.id) ?? ""));
      // A reading that lands after a newer user message answers a request the agent has moved past: not queued.
      const latest = internal.request === undefined || internal.request === s.requests;
      // `readerPushBehind`'s second reading, on the index the poll refreshed: the packet the first queued from the
      // older copies, if the agent has not taken it, gives way to this one (its items count as undelivered here). One
      // the agent has taken stays taken: only what is new to it, or what the poll changed since, goes out again.
      const prev = internal.again?.prev;
      // A candidates pass replaces the first packet only with candidates of its own (CL6 review).
      const replacing = !!prev && (reading?.read || (candidates?.items.length ?? 0) > 0) && !s.closed && latest;
      // The first packet's items count as undelivered for this reading while it is still queued. It is withdrawn only
      // after the re-reads below, in the same step as its replacement is queued: withdrawn before them, a take while a
      // re-read was on the wire found neither packet, and the push's context reached the agent a request late (audit
      // A5); a candidates pass with nothing left to deliver keeps it.
      const withdrawn = new Set<string>(
        replacing && s.pending.includes(prev) ? prev.citations.map((c) => c.itemId) : [],
      );
      const fresh = flagged.filter(
        (x) =>
          withdrawn.has(x.item.id) ||
          s.ledger.isFresh(x.item.id, s.turn) ||
          // The observe path's packet for this same turn is built before the push settles but held until it does:
          // its ledger marks must not starve the implicit ask's own composition (the weaker packet is held below).
          (implicitAsk && s.ledger.entry(x.item.id)?.turn === s.turn) ||
          (internal.again !== undefined &&
            s.ledger.revised(x.item.id, versionOf(x.item), s.turn, legacyVersionOf(x.item))),
      );
      // The re-reads come first (`verifyItems`, which may wait on a connector), then the delivery, so a user message
      // that arrives meanwhile still keeps the packet out: nothing is marked delivered that is not queued.
      // As `deliverChecked` (audit A11): an item whose ledger entry changed over the re-reads' await was handed out
      // meanwhile (this event's slow path, a fast path), and `deliver` marks without testing again; it is left out. An
      // entry gone meanwhile was swept, not handed out: kept.
      const was = new Map(fresh.map((x) => [x.item.id, s.ledger.entry(x.item.id)] as const));
      // The roster names contacts the scan found even when their items do not seat, so those copies stand in the
      // same verification gate as the items handed beside them; the union is re-read once, then split back out.
      const verifyPool = [...fresh];
      const inVerifyPool = new Set(fresh.map((x) => x.item.id));
      for (const x of laneRoster) {
        if (!inVerifyPool.has(x.item.id)) {
          inVerifyPool.add(x.item.id);
          verifyPool.push(x);
        }
      }
      const verified = fresh.length > 0 && !s.closed && latest ? await this.verifyItems(s, verifyPool, cue) : [];
      const verifiedById = new Map(verified.map((x) => [x.item.id, x] as const));
      let checked = fresh.flatMap((x) => {
        const copy = verifiedById.get(x.item.id);
        return copy ? [copy] : [];
      });
      const laneVerified = laneRoster.flatMap((x) => {
        const copy = verifiedById.get(x.item.id);
        return copy ? [copy] : [];
      });
      checked = checked.filter((x) => {
        const now = s.ledger.entry(x.item.id);
        if (!(now === undefined || sameEntry(was.get(x.item.id), now))) return false;
        // A `withdrawn` item is this reading's own replacement for the packet still queued — `build` marked it
        // delivered when the first pass queued it, and `withdraw` unmarks it in the same step below (D2089's same-turn
        // drop would otherwise strip it from its replacement before the undo runs).
        return x.revised === true || withdrawn.has(x.item.id) || implicitAsk || !this.deliveredThisTurn(s, x.item.id);
      });
      const still = internal.request === undefined || internal.request === s.requests;
      // `pushOpenConstraint` (Q4.2, opt-in; o3-push-open §5, screened and not built): on a request the push opened
      // by shape rather than a listed verb, a packet goes only when a constraint-like item is among those it would
      // hand — the pool holding one is not enough, and a constraint the agent already took does not count (its copy
      // left `fresh` in the ledger step above). A `pushLookup` packet is reference, not candidates, and an item the
      // push check itself named counts: the model already judged it against the request.
      // An item the push check named counts: the model already judged it against the request. A named rule stands
      // for the card, still the item's at any revision; a `yes` stands for the copy read — a revision the re-reads
      // found is another item (`itemMark`'s id and content hash, as `packetHeedsCheck`).
      const approved = (x: Scored): boolean => {
        if (check === null) return false;
        if (check.rules?.has(x.item.id) === true) return true;
        if (check.yes?.has(x.item.id) !== true) return false;
        const mark = check.marks?.get(x.item.id);
        return (
          mark === undefined ||
          mark === itemMark(readerItem(x.item, readerFocus(cue.raw), undefined, this.config.pushCheckItemChars))
        );
      };
      const delivering =
        checked.length > 0 &&
        !s.closed &&
        still &&
        !(
          candidates !== null &&
          candidates.lookup === undefined &&
          internal.open === true &&
          this.config.pushOpenConstraint &&
          gate !== null &&
          !checked.some((x) => this.constraintLike(x, gate.cards) || approved(x))
        );
      if (replacing && (delivering || !candidates)) {
        const at = s.pending.indexOf(prev);
        if (at >= 0) {
          s.pending.splice(at, 1);
          // The agent never got it: what its delivery marked is undone before this reading delivers.
          this.withdraw(s, prev);
        } else if (withdrawn.size > 0) {
          // The agent took it during the re-reads: its items are delivered after all, and go again only if revised.
          checked = checked.filter(
            (x) =>
              !withdrawn.has(x.item.id) ||
              s.ledger.isFresh(x.item.id, s.turn) ||
              s.ledger.revised(x.item.id, versionOf(x.item), s.turn, legacyVersionOf(x.item)),
          );
        }
      }
      // A first reading whose poll runs behind may be withdrawn by the second: its ledger entries are kept to restore.
      const undo = behind ? new Map(checked.map((x) => [x.item.id, s.ledger.entry(x.item.id)])) : null;
      let frame: PacketFrame | undefined;
      if (candidates) {
        if (candidates.lookup) frame = this.lookupFrame(candidates.lookup);
        else if (askingShape)
          frame = {
            ...this.answering(s, cue),
            askComposition: true,
          };
        else if (candidates.checked) frame = this.checkedFrame(candidates.unsettled !== undefined, check);
        else frame = this.candidateFrame(candidates.unsettled !== undefined, cue);
        if (frame && laneVerified.length > 0) frame.rosterItems = laneVerified.map((x) => x.item);
      }
      // An empty window's zero is the answer too (D2291): nothing seats for a window holding nothing, so the
      // item gate can never carry it — the ask-composed frame's lead already bears the zero, and the packet rides
      // no citations at all. Only the strict measurement shape reaches here, on the question the user asked.
      const zeroMeasurement =
        checked.length === 0 &&
        candidates &&
        askingShape &&
        /\bhow many\b/i.test(cue.raw) &&
        !(candidates.lookup === undefined && internal.open === true && this.config.pushOpenConstraint)
          ? this.countMeasurement(s, cue)
          : undefined;
      let injection =
        delivering && checked.length > 0
          ? this.deliver(
              s,
              checked,
              "proactive",
              candidates ? `candidates:${cue.id}` : `reader:${cue.id}`,
              cue,
              undefined,
              frame,
              undefined,
              candidates ? this.currentCardNotes(s, checked, cue) : undefined,
            )
          : null;
      if (!injection && zeroMeasurement?.zero === true && !s.closed && still) {
        injection = this.deliver(
          s,
          [],
          "proactive",
          candidates ? `candidates:${cue.id}` : `reader:${cue.id}`,
          cue,
          undefined,
          frame,
        );
      }
      if (injection && undo) this.keepUndo(s, injection, checked, undo);
      if (injection) {
        internal.packet = injection;
        this.queuePending(s, injection);
      }
      // `askNudge` (D316, D317): the ask the nudge asks for, in this request, may look past what was handed. A settled
      // packet (a `readerPushBehind` second pass replacing a nudged one) ends that look: the agent was not nudged.
      if (injection && candidates && !candidates.unsettled) s.nudged = undefined;
      if (injection && candidates?.unsettled && internal.request !== undefined) {
        const handed = new Set(candidates.items.map((x) => x.item.id));
        s.nudged = {
          request: internal.request,
          anchors: candidates.unsettled,
          deeper: candidates.pool.filter((x) => !handed.has(x.item.id)).map((x) => x.item.id),
        };
      }
      const latencyMs = Math.round(performance.now() - t0);
      // Most of the reader's spend with `readerPush` is this read (a later ask over the same input is cached): its
      // trace carries it, since this response goes to no caller.
      const costUsd = reading?.costUsd ?? 0;
      this.trace(s, {
        sessionId: s.id,
        turn: internal.turn ?? s.turn,
        event: "user_message",
        decision: "reader-push",
        reason: cue.id,
        latencyMs,
        // The push's lookup runs beside the event's own slow path over the same words but asks `askSources`, not
        // `lookupSources`, so it is partly new calls: `searchLive` counts only the calls a connector received (a search
        // that joined the slow path's in flight, or was answered by the fan-out's cache, is none), and a harness
        // summing `sourceCalls` over a task counts what its connectors were sent. Plans and sync use stay off.
        sourceCalls,
        modelCalls: (reading?.called ? 1 : 0) + (check?.called ? 1 : 0),
        costUsd: costUsd + (check?.costUsd ?? 0),
        ...(reading ? { readerCalls: reading.called ? 1 : 0, readerCostUsd: reading.costUsd } : {}),
        ...(candidates ? { candidates: true } : {}),
        ...(check ? { checkCalls: check.called ? 1 : 0, checkCostUsd: check.costUsd } : {}),
        itemIds: injection ? injection.citations.map((c) => c.itemId) : [],
      });
      const turn = internal.turn ?? s.turn;
      if (root) spans!.close(root, { session: s.id, turn, decision: "reader-push", delivered: !!injection });
      if (behind && cue.polled) this.pushAgain(s, request, internal, cue.polled, searched, injection);
      return { answer: "", citations: [], usedModel: reading?.called === true, costUsd, latencyMs };
    }
    // `verifyDelivery`: what the answer cites is re-read first when a signal doubted its copy; gone items are left out,
    // and so are doubted ones no re-read confirmed (D211), named in the answer.
    const unconfirmed = new Map<string, number>();
    const unswept = new Map<string, number>();
    // The explicit answer applies the same verification gate to the scan-wide roster as to the cited items,
    // re-reading the union once so overlap is neither fetched nor counted twice.
    const verifyPool = [...chosen];
    const inVerifyPool = new Set(chosen.map((x) => x.item.id));
    if (chosen.length > 0)
      for (const x of laneRoster) {
        if (!inVerifyPool.has(x.item.id)) {
          inVerifyPool.add(x.item.id);
          verifyPool.push(x);
        }
      }
    const verified = await this.verifyItems(s, verifyPool, cue, { unconfirmed, unswept });
    const verifiedById = new Map(verified.map((x) => [x.item.id, x] as const));
    const checked = chosen.flatMap((x) => {
      const copy = verifiedById.get(x.item.id);
      return copy ? [copy] : [];
    });
    const laneVerified = laneRoster.flatMap((x) => {
      const copy = verifiedById.get(x.item.id);
      return copy ? [copy] : [];
    });
    const items = checked.map((x) => x.item);
    const rendering = spans?.open("render", cue.span);
    const answering = this.answering(s, cue);
    // The implicit address book (D2314) mines the whole scored pool, not just the items the answer keeps: the
    // reply carrying the counterparty's display name collapses behind its thread's representative (D2309),
    // and the kept items alone never see it. Without it a first-touch's bare recipient address surfaces its
    // local part as a name — "emmzaoui" for the mail whose reply signed "Emmanuelle Zaoui".
    answering.names = this.addressBookOf(s);
    if (laneVerified.length > 0) answering.rosterItems = laneVerified.map((x) => x.item);
    if (reading?.notes.size) answering.note = (item) => reading.notes.get(item.id);
    const packet = items.length ? renderPacket(items, answering) : "";
    // D127: "nothing" is said only when the sources the ask chose answered; one that failed is named, in the text
    // (an MCP caller sees only the text) and in `sources`.
    // An absence answer is still read against the moment it was given ("no renewal" is only meaningful as of
    // today): the anchor leads it exactly as it leads a packet.
    const answer = (() => {
      const told = honestAnswer(
        packet,
        searched.sources,
        searched.unresolved === true,
        // The session closing during the re-reads leaves nothing checked either (D127): not an all-clear.
        searched.closed === true || s.closed,
        unconfirmed,
        unswept,
      );
      const dated =
        this.config.dateAnchor && items.length === 0
          ? `Eden: Today is ${this.dateAnchorWords(s.scope)}.
${told}`
          : told;
      // Ingestion is not invisible (D2217): an answer over a half-read corpus reads as the whole truth —
      // measured on the real benchmark, fresh users' probes returned noise for hours while nothing said the
      // index was still filling. One line, only while it is true.
      const ingesting = backfilling
        ? `Eden: still indexing the connected sources — this answer may be missing items not yet read.
`
        : "";
      // Depth is not invisible either (D2328): the copy warms to a recency horizon and deepens lazily, so an ask
      // reaching before the frontier — by the time it names, or by coming back empty — is missing what was never read.
      // The line ages away on its own as the copy completes. An absence answer earns it always: "nothing" is only
      // true of what the copy holds.
      const depthNote = (() => {
        // Read only where the line can be emitted: the push path returns before answer rendering (D2330).
        const copyDepth = this.sync?.depthOf(s.scope, searched.listable);
        if (copyDepth === undefined) return "";
        // The day is the user's own day (their zone's midnight), not UTC's — the comparison is wrong by
        // hours otherwise, warning about a covered day or hiding a missing one (review).
        const dayStart = (d: string) => new Date(`${d}T00:00:00Z`).getTime() - cue.offset * 60_000;
        const askedBefore =
          cue.time !== undefined && cue.time !== null && [...cue.time.days].some((d) => dayStart(d) < copyDepth);
        // Evidence already older than the frontier contradicts a depth line flatly: a demand search or a deep item
        // the walk never reached is in the answer. An empty answer earns the line whatever the ask named; a found
        // one does not, even when its packet's own text happens to say "nothing" (D2330).
        const covered = items.some((i) => i.updatedAt !== undefined && i.updatedAt < copyDepth);
        if (covered || (!askedBefore && items.length > 0)) return "";
        const when = new Date(copyDepth).toISOString().slice(0, 10);
        return `Eden: some connected sources reach back only to ${when} — anything older may be missing.
`;
      })();
      return `${ingesting}${depthNote}${dated}`;
    })();
    if (rendering) spans!.close(rendering, { items: items.length });
    if (this.deps.onCandidates) {
      this.dump(
        s,
        "ask",
        facts,
        // By id: a re-read copy (`verifyDelivery`) is another object for the same item.
        scored.filter((x) => items.some((i) => i.id === x.item.id)),
        items.length > 0 ? "answer" : "",
        order.map((x) => x.item.id),
      );
    }
    const usedModel = reading?.called === true;
    // What the ask spent: the reader's call (0 when its verdict was cached, joined or late).
    const costUsd = reading?.costUsd ?? 0;
    if (items.length && !s.closed) {
      const injection = this.deliver(
        s,
        items.map((item) => ({ item, score: 1, matched: 0, sketch: null })),
        "answer",
        "ask",
        cue,
        packet,
      );
      // The answer is handed out as it is returned: its items are noted as shown now.
      this.handOut(s, injection);
      // An explicit ask's answer carries its topic too: its items arrive with no sketch, but a follow-up's
      // `carry` still reads what was handed (D1976).
      for (const item of items) this.recordDelivered(s, item, null);
      if (this.config.partyCheck) this.notePacketParties(s, answer, injection.citations);
      // A packet still queued for the agent whose every item this answer says in full is not handed out again; one it
      // covers only in part stays queued (its other items are news). Removed, never `withdraw`n: the agent now has
      // each of its items, so what its delivery marked stands.
      // Only what the answer's text rendered: an item its size cap cut was not said (audit A5).
      const cited = new Set(items.slice(0, renderedCount(items, injection.text)).map((i) => i.id));
      for (let k = s.pending.length - 1; k >= 0; k--) {
        const queued = s.pending[k]!.citations;
        // An "updated:" packet goes only when the answer rendered its items' new version (`watchCopies`, D205): an
        // item cited but cut from the answer was not said.
        if (s.pending[k]!.reason.startsWith(UPDATED)) continue;
        if (queued.length > 0 && queued.every((c) => cited.has(c.itemId))) s.pending.splice(k, 1);
      }
    }
    const latencyMs = Math.round(performance.now() - t0);
    this.trace(s, {
      sessionId: s.id,
      turn: s.turn,
      event: "ask",
      decision: "answer",
      reason: cue.id,
      latencyMs,
      sourceCalls,
      modelCalls: reading?.called ? 1 : 0,
      costUsd,
      ...(reading ? { readerCalls: reading.called ? 1 : 0, readerCostUsd: reading.costUsd } : {}),
      itemIds: items.map((i) => i.id),
      ...(plans ? { plans } : {}),
      ...(local !== undefined ? { localSources: local, syncCalls: syncCalls ?? 0 } : {}),
    });
    if (root) spans!.close(root, { session: s.id, turn: s.turn, decision: "answer", delivered: items.length > 0 });
    if (askBehind && !settled && cue.polled) {
      this.askLater(
        s,
        request,
        cue.polled,
        searched,
        items.map((i) => i.id),
      );
    }
    // Extraction completeness is the third leg of readiness. An item embedded but not yet read by the
    // card maker pins nothing and holds no constraint, so the flag means "this answer was computed while
    // extraction was incomplete": sampled at the start (extraction finishing mid-ask still leaves the
    // answer computed without what it read) and again here at the end (citation verification above can
    // itself queue a changed copy). Either sample flags it; once extraction is whole the next ask reads
    // clean until newer items queue extraction again.
    const extracting = extractingAtStart || this.deps.cards?.pending(s.scope) === true;
    // How many embedded items carry a noise demotion: the readiness leg coverage cannot answer —
    // the judgments may still be sweeping when the index reports whole. Informational only, riding
    // the object when incompleteness already emits it: a demoted corpus is a permanent healthy state,
    // never a signal the index is still settling, so it never gates the object's presence itself.
    const noiseJudged = this.deps.semantic?.noiseJudged(s.scope) ?? 0;
    // What seats is what needs verifying: noise the user can see outranks every deeper item in the
    // verdict queue. The top of the seating is the visible part — beyond it the citations thin out.
    this.deps.cards?.prioritizeVerdicts(
      s.scope,
      items.slice(0, 10).map((i) => i.id),
    );
    return {
      answer,
      citations: this.cited(items),
      usedModel,
      costUsd,
      latencyMs,
      ...(searched.sources ? { sources: searched.sources } : {}),
      // Exact, never rounded: rounding 0.999 up would tell the caller a still-incomplete index is whole.
      ...((coverage !== undefined && coverage < 1) || backfilling || extracting
        ? {
            indexing: {
              ...(coverage !== undefined ? { coverage } : {}),
              ...(backfilling ? { ingesting: true } : {}),
              ...(extracting ? { extracting: true } : {}),
              ...(noiseJudged > 0 ? { noiseJudged } : {}),
            },
          }
        : {}),
    };
  }
  /**
   * `askRerank` (D2366): the pool's head read by the cross-encoder, the question and each item together, reordered by
   * that relevance — stale copies still after the rest. Lexical and dense ranks only nominate; a model that reads the
   * pair decides which candidate answers. Fail open: no scores within `semanticTimeoutMs`, or an error, and the order
   * stands.
   */
  /** `askUnsureItems` (D2370): each encoder-read cue's best cross-encoder score. */
  private readonly encoderTop = new WeakMap<Cue, number>();

  private async reranked(s: Session, cue: Cue, order: Scored[], stale: (x: Scored) => boolean): Promise<Scored[]> {
    const head = order.slice(0, this.config.askRerank);
    const passages = head.map((x) => `${x.item.title ?? ""}\n${x.item.text ?? ""}`.slice(0, 2_000));
    const scores = await within(
      this.deps
        .crossEncoder!.score(this.config.askSpellModels ? this.spelledText(s, cue.raw) : cue.raw, passages)
        .catch(() => null),
      this.config.semanticTimeoutMs,
    );
    if (!scores || scores.length !== head.length) return order;
    this.encoderTop.set(cue, Math.max(...scores));
    const at = new Map(head.map((x, i) => [x, scores[i]!] as const));
    head.sort((a, b) => Number(stale(a)) - Number(stale(b)) || at.get(b)! - at.get(a)!);
    return [...head, ...order.slice(head.length)];
  }

  /**
   * `askReader` (D95, `reader.ts`): the reader's verdict on an ask about an action, over the first `askReaderPool`
   * distinct candidates of `ranked` (the ask's pool in its order, then the rest it scored). The items it says bind
   * lead the answer, at most `limit`, the usual `chosen` fill what is left. Null when the reader is not asked; `read`
   * false when it gave no verdict within `waitMs` (fail open: `chosen` as is; Infinity waits for the verdict, with no
   * timer). A late call reports `called` false and no cost: the call this read started is traced as "reader-late" when
   * it lands.
   */
  private async readAsk(
    s: Session,
    cue: Cue,
    ranked: readonly Scored[],
    chosen: Scored[],
    limit: number,
    waitMs: number,
    opts: ReadOpts = {},
  ): Promise<{
    chosen: Scored[];
    notes: Map<string, string>;
    kinds: Map<string, ReaderKind>;
    read: boolean;
    called: boolean;
    costUsd: number;
  } | null> {
    const reader = this.deps.reader!;
    const acts = (raw: string) => isImperative(raw, MORE_VERBS);
    let request: string | undefined;
    if (acts(cue.raw)) request = cue.raw;
    else if (s.request && acts(s.request.raw)) request = s.request.raw;
    if (!request && !ASKS_BLOCKERS.test(cue.raw)) return null;
    const pool: Scored[] = [];
    const seen = new Set<string>();
    const cap = Math.max(0, Math.min(this.config.askReaderPool, READER_POOL_CAP));
    for (const x of ranked) {
      if (pool.length >= cap) break;
      if (seen.has(x.item.id)) continue;
      seen.add(x.item.id);
      pool.push(x);
    }
    // Whether the reader is shown every candidate the ask has (none cut by the pool's cap or the prompt's), so a
    // rejection of all of them is a reading of everything found (D114).
    let readsAll =
      pool.length <= READER_MAX_ITEMS &&
      ranked.every((x) => seen.has(x.item.id)) &&
      chosen.every((x) => seen.has(x.item.id));
    const t0 = performance.now();
    const report = (outcome: ReaderReport["outcome"], flagged: ReaderReport["flagged"] = []) =>
      this.deps.onReader?.({
        sessionId: s.id,
        checked: pool.length,
        pool: pool.map((x) => x.item.id),
        flagged,
        outcome,
        waitedMs: Math.round(performance.now() - t0),
      });
    if (pool.length === 0) {
      report("none");
      return null;
    }
    const main = request ?? cue.raw;
    const focus = readerFocus(main, cue.raw);
    const cards =
      this.config.cards && this.deps.cards
        ? this.deps.cards.cardsOf(
            s.scope,
            pool.map((x) => x.item.id),
            cue.arrived ?? this.now(),
          )
        : new Map();
    // `readerGate`: no call when none of the request's own candidates could constrain it: no card of a constraint kind
    // (or a state change or a thing done) and no constraint wording. Bulk mail never counts.
    if (this.config.readerGate && !pool.some((x) => this.constraintLike(x, cards))) {
      report("gated");
      return null;
    }
    // `readerReuse` (D193): an ask in the push's request reads the push's verdict, with no call of its own.
    const reuseAt = performance.now();
    const reused = opts.push ? null : await this.reusePush(s, pool, main, waitMs);
    // The session can close while the ask waits on the push's verdict: no call for it (audit A5).
    if (s.closed) return null;
    // The ask's own read, when there was nothing to reuse, waits only what is left of its wait.
    const readWaitMs = Number.isFinite(waitMs) ? waitMs - (performance.now() - reuseAt) : waitMs;
    // The likely deliveries are re-read while the reader reads (`verifyDelivery`): the delivery then waits on no call.
    // Only once the reader will read (D134): an empty pool or a gated ask has no reading to overlap, and its delivery
    // re-reads what it actually cites (`verifyItems`), so a re-read started ahead there is a connector call wasted.
    // `readerVerifyAfter` (D192) starts none here: only what the reader names and a delivery cites is re-read.
    if (!this.config.readerVerifyAfter && !reused) this.checkAhead(s, pool);
    const input: ReaderInput = {
      request: main,
      ...(request && cue.raw !== request ? { question: cue.raw } : {}),
      items: pool.map((x) =>
        readerItem(x.item, focus, cards.get(x.item.id), {
          chars: this.config.askReaderItemChars,
          entities: cue.entities,
        }),
      ),
      today: localDay(this.now(), this.deps.cache.offsetOf(s.scope)),
      // Sticky routing to the provider that holds the user's cached prefix, as the judge, answer and cards calls do.
      cacheKey: userCacheKey(s.scope),
      ...(this.config.readerStopEarly ? { stopEarly: true } : {}),
    };
    // Who makes the call, for the accounting: a read that finds a verdict cached, or a call another read started
    // (an ask joining its push), makes none. Known before the read, for when this ask's wait runs out first.
    const fresh =
      !reused && reader.peek(s.scope, s.key, input) === undefined && !reader.inFlight(s.scope, s.key, input);
    // A paid call this ask could not wait for (the push's verdict came null with almost none of the wait left) is not
    // started: it would only buy a cached verdict (wave-1 review). A cached or joined verdict is still read.
    const tooLate = fresh && Number.isFinite(waitMs) && readWaitMs < Math.min(MIN_OWN_READ_MS, waitMs / 4);
    const starts = fresh && !tooLate;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading: Promise<ReaderRead>;
    if (reused) reading = Promise.resolve(reused === "late" ? NO_READ : { ...NO_READ, verdict: reused.verdict });
    else if (tooLate) reading = Promise.resolve(NO_READ);
    else reading = reader.read(s.scope, s.key, input, s.abort.signal);
    // The push's reading, for a later ask in the same request (`readerReuse`): its pool's items and their content.
    if (opts.push && this.config.readerReuse) {
      s.pushRead = {
        request: opts.request ?? s.requests,
        main,
        hashes: new Map(input.items.map((it) => [it.id, it.hash])),
        verdict: reading.then(
          (r) => r.verdict,
          () => null,
        ),
      };
    }
    let got: ReaderRead | "late";
    try {
      // An explicit ask stops waiting at `waitMs`; the push (Infinity) waits for the reading, with no timer left
      // pending, bounded by the reader's call and the session's close.
      if (tooLate) got = "late";
      else if (reused) got = reused === "late" ? "late" : await reading;
      else if (Number.isFinite(waitMs)) {
        got = await Promise.race([
          reading,
          new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), Math.max(0, readWaitMs)))),
        ]);
      } else got = await reading;
    } catch {
      got = NO_READ;
    } finally {
      clearTimeout(timer);
    }
    // A late call is not this ask's to report (its `costUsd` 0, `called` false, so `AskResponse.usedModel` is false):
    // when the call this ask started lands, it gets a "reader-late" trace of its own with its cost, so a harness that
    // sums traces counts each call once. Emitted even if the session has closed by then: the call was paid for. A
    // read that joined another's call (`starts` false) leaves that call to the read that started it. A read the budget
    // refused, a cached one and a joined one made no call.
    if (got === "late" && starts) {
      const turn = s.turn;
      void reading.then(
        (r) => {
          if (!r.called) return;
          this.trace(s, {
            sessionId: s.id,
            turn,
            event: "ask",
            decision: "reader-late",
            reason: cue.id,
            latencyMs: Math.round(performance.now() - t0),
            sourceCalls: 0,
            modelCalls: 1,
            costUsd: r.costUsd,
            readerCalls: 1,
            readerCostUsd: r.costUsd,
            itemIds: [],
          });
        },
        () => undefined,
      );
    }
    const costUsd = got === "late" ? 0 : got.costUsd;
    const called = got === "late" ? false : got.called;
    const unchanged = {
      chosen,
      notes: new Map<string, string>(),
      kinds: new Map<string, ReaderKind>(),
      read: false,
      called,
      costUsd,
    };
    if (got === "late" || got.verdict === null) {
      report(readingOutcome(got));
      return unchanged;
    }
    const verdict = got.verdict;
    // A reused verdict read the push's pool: it read every candidate here only if each was in that pool, unchanged.
    if (reused && reused !== "late" && !reused.all) readsAll = false;
    const byId = new Map(pool.map((x) => [x.item.id, x]));
    const notes = new Map<string, string>();
    const kinds = new Map<string, ReaderKind>();
    const lead: Scored[] = [];
    for (const b of verdict.bears) {
      const x = byId.get(b.id);
      if (!x || lead.includes(x) || lead.length >= limit) continue;
      lead.push(x);
      notes.set(b.id, readerNote(b.kind, b.why));
      kinds.set(b.id, b.kind);
    }
    report(
      "read",
      verdict.bears.filter((b) => notes.has(b.id)).map((b) => ({ id: b.id, kind: b.kind })),
    );
    // `askReaderDrop`: what the reader read and rejected by name leaves the answer (never what it flagged).
    const rejected = this.config.askReaderDrop ? new Set(verdict.rejected ?? []) : new Set<string>();
    let rest = chosen.filter((x) => !lead.includes(x) && !rejected.has(x.item.id));
    // A drop that would leave the answer empty is made only when the reader read every candidate (D114): otherwise
    // the empty answer ("Nothing in the connected sources") would be a false all-clear over items it never read (D93).
    if (lead.length === 0 && rest.length === 0 && !readsAll) rest = chosen.filter((x) => !lead.includes(x));
    return {
      chosen: [...lead, ...rest].slice(0, limit),
      notes,
      kinds,
      read: true,
      called,
      costUsd,
    };
  }
  /** `pushLookup` (D1252): the records a silent push hands, framed as reference and cut as candidates are. */
  private lookupFrame(kind: "named" | "head"): PacketFrame {
    const lead = kind === "head" ? LOOKUP_HEAD_LEAD : LOOKUP_LEAD;
    // `pushLookupQuiet`: the last sentence says the records are background, not a reason to warn.
    return {
      ...this.candidateFrame(),
      lead: this.config.pushLookupQuiet ? lead.replace(LOOKUP_USE, LOOKUP_QUIET) : lead,
    };
  }

  /**
   * `pushCandidates` (D236): how the candidates' packet is framed and cut — `CANDIDATES_LEAD`'s "nothing has
   * checked them" hedge; a check-named packet takes `checkedFrame`'s `CHECKED_LEAD` instead (D2083).
   */
  private candidateFrame(nudge = false, cue?: Cue): PacketFrame {
    // At most the pool's items (`candidatesOf`), each at most `MAX_CANDIDATE_BYTES`: the packet's size is bounded too.
    const k = Math.min(this.config.pushCandidates, this.config.askReaderPool, READER_POOL_CAP);
    const each = Math.min(this.config.compactItemBytes, MAX_CANDIDATE_BYTES);
    return {
      lead: nudge ? `${CANDIDATES_LEAD} ${ASK_NUDGE}` : CANDIDATES_LEAD,
      ...(this.config.pushUnsureAskNudge && cue ? { unsureAskTopic: cue.entities[0] || cue.text } : {}),
      itemBytes: each,
      // Room for every candidate's excerpt and its `- [source] title: ` line, beyond the usual packet's cap.
      maxBytes: Math.max(this.config.maxInjectionBytes, 400 + k * (each + 120)),
    };
  }
}
