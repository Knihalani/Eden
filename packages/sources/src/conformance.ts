/**
 * The connector conformance contract (D2335): every structural feature reads item metadata, and a connector
 * whose items lack it degrades those features silently — the gmail item-id gap went unseen for months because
 * nothing measured it. `measureConformance` scores a page of one source's items against the capabilities the
 * engine's layers read, so a connector's gaps are visible in one run instead of through missing features.
 */
import type { ContextItem } from "@eden/protocol";

const ADDRESS = /[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,4}/;

// The engine's `threadKeyOf` (grounding.ts) mirrored in miniature — the engine depends on this package, so the
// import cannot run the other way: a subject past its reply prefixes, and the addresses its meta carries.
function threadKey(item: ContextItem): { subject: string; parties: number } {
  const subject = (item.title ?? "")
    .toLowerCase()
    .replace(/^(?:re|fw|fwd|aw|wg)\s*:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const parties = new Set<string>();
  for (const key of ["to", "from", "cc"] as const) {
    for (const m of (item.meta?.[key] ?? "").toLowerCase().matchAll(/[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,4}/g))
      parties.add(m[0]);
  }
  return { subject, parties: parties.size };
}

export interface Conformance {
  /** Items measured. */
  count: number;
  /** Fraction whose nonempty id and ref are each unique on the page: indexing and dedup (D2307). */
  identified: number;
  /** Fraction carrying a valid change time (`updatedAt`, or `meta.start` for event-shaped): recency, windows, depth. */
  timed: number;
  /** Fraction naming who wrote them in `meta.from` (an address): attribution, self-exclusion, outbound lanes. */
  authored: number;
  /** Fraction naming whom they reach in `meta.to`/`meta.cc`/`meta.people`: counterparty naming, thread parties. */
  addressed: number;
  /** Fraction a thread key can cluster (subject plus at least one party, `threadKeyOf`): collapse and lanes. */
  threadable: number;
}

/** Whether a meta value carries at least one address. */
const hasAddress = (value: string | undefined): boolean => ADDRESS.test(value ?? "");

/**
 * Whether a `meta.people` value names a participant the engine can match: an address, or a display name of at least
 * two words (`namesParticipant` refuses one name as too common). Addresses are stripped before the words are read.
 */
const hasParticipant = (value: string | undefined): boolean =>
  (value ?? "").split(/[;\n]/).some((entry) => {
    if (ADDRESS.test(entry)) return true;
    const display = entry.replace(ADDRESS, "");
    return (display.toLowerCase().match(/\p{L}+/gu) ?? []).length >= 2;
  });

/** The capabilities one item carries, as the booleans a page tally reads. */
function capabilities(item: ContextItem): {
  timed: boolean;
  authored: boolean;
  addressed: boolean;
  threadable: boolean;
} {
  const key = threadKey(item);
  return {
    timed: Number.isFinite(item.updatedAt) || !Number.isNaN(Date.parse(item.meta?.start ?? "")),
    authored: hasAddress(item.meta?.from),
    addressed: ["to", "cc"].some((k) => hasAddress(item.meta?.[k])) || hasParticipant(item.meta?.people),
    threadable: key.subject !== "" && key.parties > 0,
  };
}

function identifierCounts(items: ContextItem[]): { ids: Map<string, number>; refs: Map<string, number> } {
  const ids = new Map<string, number>();
  const refs = new Map<string, number>();
  for (const item of items) {
    if (item.id) ids.set(item.id, (ids.get(item.id) ?? 0) + 1);
    if (item.ref) refs.set(item.ref, (refs.get(item.ref) ?? 0) + 1);
  }
  return { ids, refs };
}

function addCapabilities(item: ContextItem, tally: Omit<Conformance, "count" | "identified">): void {
  const caps = capabilities(item);
  if (caps.timed) tally.timed += 1;
  if (caps.authored) tally.authored += 1;
  if (caps.addressed) tally.addressed += 1;
  if (caps.threadable) tally.threadable += 1;
}

/** The capabilities one page of a source's items supports, as fractions of the page. An empty page measures nothing. */
export function measureConformance(items: ContextItem[]): Conformance {
  const { ids, refs } = identifierCounts(items);
  let identified = 0;
  const tally = { timed: 0, authored: 0, addressed: 0, threadable: 0 };
  for (const item of items) {
    if (ids.get(item.id) === 1 && refs.get(item.ref) === 1) identified += 1;
    addCapabilities(item, tally);
  }
  const n = Math.max(1, items.length);
  return {
    count: items.length,
    identified: identified / n,
    timed: tally.timed / n,
    authored: tally.authored / n,
    addressed: tally.addressed / n,
    threadable: tally.threadable / n,
  };
}

/** The one-line score, for a test's failure message or a diagnostic: `identified 10/10, timed 10/10, …`. */
export function formatConformance(c: Conformance): string {
  const part = (label: string, fraction: number) => `${label} ${Math.round(fraction * c.count)}/${c.count}`;
  return [
    part("identified", c.identified),
    part("timed", c.timed),
    part("authored", c.authored),
    part("addressed", c.addressed),
    part("threadable", c.threadable),
  ].join(", ");
}
