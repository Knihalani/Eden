/**
 * Canonical temporal memory: the durable, structured form of what items say, separate from the documents that said
 * it. This module is only the memory primitive — no extraction and no model — so every fact carries provenance and a
 * confidence chosen by the writer, and deletion of the source item deletes the fact. Text entering a fact must already
 * have passed `sanitizeForStore`; the memory neither redacts nor persists content itself.
 *
 * Facts are small logical statements (`subject`, `predicate`, optional object/action) with validity windows. A
 * functional predicate (the default) has one current value for a subject/action: a newer overlapping value supersedes
 * the old one, while `multi` predicates (several simultaneous constraints or relationships) coexist. Explicit
 * `supersedes` wins when an extractor knows the replacement relation even across a renamed entity or predicate.
 */
import { tupleKey } from "@eden/protocol";
import { createHash } from "node:crypto";

export type MemoryStatus = "active" | "superseded" | "retracted";

export interface MemoryProvenance {
  /** The cached item this fact was derived from; deletion of the item deletes the fact. */
  itemId: string;
  sourceId: string;
  ref?: string;
  /** Source time in epoch ms when known; memory ordering falls back to ingestion order. */
  at?: number;
}

export interface MemoryFactInput {
  subject: string;
  /** A stable verb or relation name (`hotel-cap`, `reports-to`, `payment-status`), lower-case canonicalised here. */
  predicate: string;
  object?: string;
  /** The canonical action the fact bears on, when it is action-relevant (the card vocabulary can use this field). */
  action?: string;
  /** Inclusive YYYY-MM-DD validity bounds; either side open. */
  validFrom?: string;
  validTo?: string;
  /** Writer confidence in [0, 1]; extraction uncertainty belongs here, never in retrieval wording. */
  confidence?: number;
  /** True for predicates that may hold several simultaneous values (allergies, attendees, constraints). */
  multi?: boolean;
  /** Existing fact ids or canonical keys this fact explicitly replaces. */
  supersedes?: string[];
  source: MemoryProvenance;
}

export interface MemoryFact extends Omit<MemoryFactInput, "supersedes"> {
  id: string;
  key: string;
  subject: string;
  /** The normalized subject exactly as written before alias canonicalisation; corrections re-resolve from this. */
  writtenSubject: string;
  predicate: string;
  object?: string;
  action?: string;
  confidence: number;
  status: MemoryStatus;
  supersededBy?: string;
  /** Whether a supersession came from the functional-key invariant or a writer's explicit replacement. */
  supersessionCause?: "functional" | "explicit";
  ingestedAt: number;
}

export interface MemoryQuery {
  subjects?: readonly string[];
  actions?: readonly string[];
  /** A YYYY-MM-DD instant the fact must be valid at; omitted means no validity filtering. */
  at?: string;
  includeInactive?: boolean;
  limit?: number;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const norm = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const dayTime = (d: string) => Date.parse(`${d}T00:00:00Z`);

function checkDay(d: string | undefined, name: string): void {
  // `Date.parse` normalises impossible calendar days (2026-02-31 becomes March 3): validate the round trip so a
  // malformed validity boundary does not silently become a different day.
  const valid =
    d !== undefined &&
    DAY.test(d) &&
    !Number.isNaN(dayTime(d)) &&
    new Date(dayTime(d)).toISOString().slice(0, 10) === d;
  if (d !== undefined && !valid) throw new Error(`memory ${name} must be YYYY-MM-DD`);
}

function overlaps(a: MemoryFact, b: MemoryFact): boolean {
  const a0 = a.validFrom ? dayTime(a.validFrom) : -Infinity;
  const a1 = a.validTo ? dayTime(a.validTo) : Infinity;
  const b0 = b.validFrom ? dayTime(b.validFrom) : -Infinity;
  const b1 = b.validTo ? dayTime(b.validTo) : Infinity;
  return a0 <= b1 && b0 <= a1;
}

function hash(parts: readonly string[]): string {
  return createHash("sha256").update(tupleKey(parts)).digest("hex").slice(0, 24);
}

/**
 * One user's canonical memory. Bounded neither by content nor time here: callers bind it to the item cache
 * lifecycle.
 */
/** One exact statement identity for read-path dedupe; provenance copies of it render as the same words. */
export function memoryStatementKey(fact: Pick<MemoryFact, "subject" | "object">): string {
  return tupleKey([fact.subject, fact.object ?? ""]);
}

export class CanonicalMemory {
  private readonly facts = new Map<string, MemoryFact>();
  private readonly byKey = new Map<string, Set<string>>();
  private readonly bySubject = new Map<string, Set<string>>();
  private readonly byAction = new Map<string, Set<string>>();
  private readonly aliases = new Map<string, string>();
  private seq = 0;
  readonly stats = { ingested: 0, superseded: 0, retracted: 0, forgotten: 0 };

  constructor(private readonly now: () => number = Date.now) {}

  /** Records that `alias` names `canonical`, canonicalising existing facts as well as future writes and lookups. */
  alias(alias: string, canonical: string): void {
    const a = norm(alias);
    const c = norm(canonical);
    if (!a || !c) throw new Error("memory aliases must be non-empty");
    this.aliases.set(a, c);
    for (const f of this.facts.values()) {
      this.unindex(f);
      f.subject = this.subject(f.writtenSubject);
      f.key = this.key(f.subject, f.predicate, f.action);
      this.index(f);
    }
    // A correction can separate subjects a mistaken alias had merged. Supersessions caused only by that functional
    // merge are not historical truth and reopen; explicit replacements still stand across renamed keys.
    for (const f of this.facts.values()) {
      if (f.status !== "superseded" || f.supersessionCause !== "functional" || !f.supersededBy) continue;
      const winner = this.facts.get(f.supersededBy);
      if (!winner || (winner.status === "active" && (winner.key !== f.key || !overlaps(winner, f)))) {
        f.status = "active";
        delete f.supersededBy;
        delete f.supersessionCause;
      }
    }
    this.reconcileFunctional();
  }

  private subject(s: string): string {
    let n = norm(s);
    const seen = new Set<string>();
    while (this.aliases.has(n) && !seen.has(n)) {
      seen.add(n);
      n = this.aliases.get(n)!;
    }
    return n;
  }

  private key(subject: string, predicate: string, action?: string): string {
    return tupleKey([subject, norm(predicate), action ? norm(action) : ""]);
  }

  private addIndex<T>(map: Map<T, Set<string>>, key: T, id: string): void {
    let ids = map.get(key);
    if (!ids) map.set(key, (ids = new Set()));
    ids.add(id);
  }

  private dropIndex<T>(map: Map<T, Set<string>>, key: T, id: string): void {
    const ids = map.get(key);
    if (!ids) return;
    ids.delete(id);
    if (ids.size === 0) map.delete(key);
  }

  private index(f: MemoryFact): void {
    this.addIndex(this.byKey, f.key, f.id);
    this.addIndex(this.bySubject, f.subject, f.id);
    if (f.action) this.addIndex(this.byAction, norm(f.action), f.id);
  }

  private unindex(f: MemoryFact): void {
    this.dropIndex(this.byKey, f.key, f.id);
    this.dropIndex(this.bySubject, f.subject, f.id);
    if (f.action) this.dropIndex(this.byAction, norm(f.action), f.id);
  }

  /** Enforces the one-current-value invariant after aliases merge keys that were distinct when their facts arrived. */
  private reconcileFunctional(): void {
    for (const ids of this.byKey.values()) {
      const active = [...ids]
        .map((id) => this.facts.get(id)!)
        .filter((f) => f.status === "active" && !f.multi)
        .sort(
          (a, b) =>
            (b.source.at ?? b.ingestedAt) - (a.source.at ?? a.ingestedAt) ||
            b.confidence - a.confidence ||
            b.id.localeCompare(a.id),
        );
      const kept: MemoryFact[] = [];
      for (const f of active) {
        const newer = kept.find((k) => k.object !== f.object && overlaps(k, f));
        if (newer) this.retire(f, newer.id, "superseded", "functional");
        else kept.push(f);
      }
    }
  }

  private retireNamed(
    fact: MemoryFact,
    supersedes: readonly string[] | undefined,
    preserveExplicit = false,
  ): Set<string> {
    const replace = new Set<string>();
    for (const named of supersedes ?? []) {
      if (this.facts.has(named)) replace.add(named);
      for (const other of this.byKey.get(norm(named)) ?? []) replace.add(other);
    }
    for (const otherId of replace)
      if (otherId !== fact.id)
        this.retire(this.facts.get(otherId), fact.id, "superseded", preserveExplicit ? "replay" : "explicit");
    return replace;
  }

  /**
   * Inserts or replaces one fact. The same provenance deriving the same statement is idempotent; a changed statement
   * from the same item is a new fact and, for a functional predicate, supersedes the old value when it is newer.
   */
  ingest(input: MemoryFactInput): MemoryFact {
    checkDay(input.validFrom, "validFrom");
    checkDay(input.validTo, "validTo");
    if (input.validFrom && input.validTo && input.validFrom > input.validTo)
      throw new Error("memory validFrom must not follow validTo");
    const subject = this.subject(input.subject);
    const predicate = norm(input.predicate);
    const action = input.action ? norm(input.action) : undefined;
    const object = input.object === undefined ? undefined : norm(input.object);
    if (!subject || !predicate) throw new Error("memory facts need a subject and predicate");
    const key = this.key(subject, predicate, action);
    if (
      input.confidence !== undefined &&
      (!Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1)
    )
      throw new Error("memory confidence must be in [0, 1]");
    const confidence = input.confidence ?? 0.5;
    const at = input.source.at ?? this.now();
    // Identity is the statement as written plus its provenance, not the alias-dependent canonical key: learning an
    // alias later must not rename ids a writer may already have used in `supersedes`. Validity is part of identity so
    // one item can state the same value for disjoint windows. An exact replay is idempotent and never resurrects a
    // fact retraction or replacement has retired.
    const id = hash([
      norm(input.subject),
      predicate,
      action ?? "",
      object ?? "",
      input.validFrom ?? "",
      input.validTo ?? "",
      input.source.itemId,
      String(input.source.at ?? ""),
    ]);
    const old = this.facts.get(id);
    if (old) {
      // Replaying an active statement may carry replacement knowledge the first write lacked. Apply that metadata
      // without resetting the statement itself; inactive facts stay retired either way.
      if (old.status === "active") this.retireNamed(old, input.supersedes, true);
      return old;
    }
    const fact: MemoryFact = {
      ...input,
      subject,
      predicate,
      ...(action ? { action } : {}),
      ...(object !== undefined ? { object } : {}),
      confidence,
      writtenSubject: norm(input.subject),
      validFrom: input.validFrom,
      validTo: input.validTo,
      id,
      key,
      status: "active",
      ingestedAt: this.now(),
      multi: input.multi ?? false,
    };
    delete (fact as MemoryFact & { supersedes?: string[] }).supersedes;
    this.facts.set(id, fact);
    this.index(fact);
    this.stats.ingested++;

    const replace = this.retireNamed(fact, input.supersedes);
    if (!fact.multi) {
      for (const otherId of this.byKey.get(key) ?? []) {
        if (otherId === id || replace.has(otherId)) continue;
        const other = this.facts.get(otherId);
        if (
          !other ||
          other.status !== "active" ||
          other.multi ||
          !overlaps(fact, other) ||
          other.object === fact.object
        )
          continue;
        const otherAt = other.source.at ?? other.ingestedAt;
        if (at >= otherAt) this.retire(other, id, "superseded", "functional");
        else this.retire(fact, otherId, "superseded", "functional");
      }
    }
    for (const otherId of replace) if (otherId !== id) this.retire(this.facts.get(otherId), id, "superseded");
    return fact;
  }

  private retire(
    f: MemoryFact | undefined,
    by: string,
    status: Exclude<MemoryStatus, "active">,
    cause: "functional" | "explicit" | "replay" = "explicit",
  ): void {
    if (!f) return;
    // Retraction is provenance deletion and dominates every other state. Explicit replacement is writer knowledge:
    // naming an already functionally superseded fact still records that the replacement was deliberate, so a later
    // alias correction cannot mistake it for an artifact of the merge.
    if (f.status !== "active") {
      if (status === "retracted" && f.status !== "retracted") {
        f.status = status;
        f.supersededBy = by;
        delete f.supersessionCause;
        this.stats.retracted++;
      } else if (
        status === "superseded" &&
        (cause === "explicit" || (cause === "replay" && f.supersessionCause !== "explicit")) &&
        f.status === "superseded"
      ) {
        f.supersededBy = by;
        f.supersessionCause = cause === "replay" ? "explicit" : cause;
      }
      return;
    }
    f.status = status;
    f.supersededBy = by;
    if (status === "superseded") f.supersessionCause = cause === "replay" ? "explicit" : cause;
    if (status === "superseded") this.stats.superseded++;
    else this.stats.retracted++;
  }

  /** Every active fact, newest provenance first: retrieval lanes read the whole set (hundreds a user at most). */
  activeFacts(): MemoryFact[] {
    return [...this.facts.values()]
      .filter((f) => f.status === "active")
      .sort((a, b) => (b.source.at ?? 0) - (a.source.at ?? 0));
  }

  /** Marks every fact whose provenance is one of `itemIds` retracted (or every fact when omitted). */
  forgetItems(itemIds?: readonly string[]): void {
    const ids = itemIds ? new Set(itemIds) : undefined;
    for (const f of this.facts.values()) {
      if (ids && !ids.has(f.source.itemId)) continue;
      this.retire(f, "forget", "retracted");
      this.stats.forgotten++;
    }
  }

  /** Removes all facts and aliases. */
  forget(): void {
    this.facts.clear();
    this.byKey.clear();
    this.bySubject.clear();
    this.byAction.clear();
    this.aliases.clear();
  }

  /** Active facts matching any canonicalised subject or action, newest provenance first. */
  query(q: MemoryQuery): MemoryFact[] {
    const wanted = new Set<string>();
    for (const s of q.subjects ?? []) {
      const subject = this.subject(s);
      for (const id of this.bySubject.get(subject) ?? []) wanted.add(id);
    }
    for (const a of q.actions ?? []) {
      for (const id of this.byAction.get(norm(a)) ?? []) wanted.add(id);
    }
    if (!q.subjects?.length && !q.actions?.length) for (const id of this.facts.keys()) wanted.add(id);
    const at = q.at ? dayTime(q.at) : undefined;
    const out = [...wanted]
      .map((id) => this.facts.get(id)!)
      .filter((f) => {
        if (!q.includeInactive && f.status !== "active") return false;
        if (at === undefined) return true;
        if (f.validFrom && dayTime(f.validFrom) > at) return false;
        if (f.validTo && dayTime(f.validTo) < at) return false;
        return true;
      })
      .sort((a, b) => (b.source.at ?? b.ingestedAt) - (a.source.at ?? a.ingestedAt) || b.confidence - a.confidence);
    return out.slice(0, q.limit ?? 32);
  }

  /** One fact by id, whatever its state (callers filtering memory-backed records need the inactive states too). */
  fact(id: string): MemoryFact | undefined {
    return this.facts.get(id);
  }

  /** Removes named derived facts when the bounded record that wrote them is dropped. */
  removeFacts(ids: Iterable<string>): void {
    for (const id of ids) {
      const fact = this.facts.get(id);
      if (!fact) continue;
      this.unindex(fact);
      this.facts.delete(id);
      this.stats.retracted++;
    }
  }

  /** Removes every fact whose provenance is one of `itemIds` (or every fact when omitted). */
  removeItems(itemIds?: Iterable<string>): void {
    const wanted = itemIds ? new Set(itemIds) : undefined;
    this.removeFacts([...this.facts.values()].filter((f) => !wanted || wanted.has(f.source.itemId)).map((f) => f.id));
    this.stats.forgotten++;
  }

  /** A read-only-ish snapshot for diagnostics and tests; callers must not mutate the facts. */
  all(): MemoryFact[] {
    return [...this.facts.values()];
  }
}
