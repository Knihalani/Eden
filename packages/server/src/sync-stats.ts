import { createHmac, randomBytes } from "node:crypto";
import type { SyncProgress } from "@eden/engine";

type Pseudonym = (key: string) => string;

function keyedPseudonyms(purpose: string, root: Uint8Array): Pseudonym {
  const key = createHmac("sha256", root).update(`eden sync stats ${purpose} pseudonyms`).digest();
  return (value) => createHmac("sha256", key).update(value).digest("hex").slice(0, 16);
}

/**
 * Stable pseudonyms for the sync stats line (D2338). With the persistence key the same user or source correlates
 * across restarts, and the operator who holds that key can reproduce a tag; without it (dev or EDEN_PERSIST=off)
 * the tags are process-local. Either way the log line never carries the tenant/user key or a configured source id,
 * which per-user source configuration may make an account email.
 */
export function syncLogPseudonyms(operatorKey?: Uint8Array): { user: Pseudonym; source: Pseudonym } {
  const root = operatorKey ?? randomBytes(32);
  return { user: keyedPseudonyms("user", root), source: keyedPseudonyms("source", root) };
}

/** A depth row as the stats line carries it: the scope and source keys replaced by their pseudonyms. */
export type SyncProgressLogRow = Omit<SyncProgress, "key" | "sources"> & {
  user: string;
  sources: SyncProgress["sources"];
};

/**
 * The depth rows in their logged shape: the scope key and every configured source id replaced by keyed pseudonyms.
 * Rows are arrays rather than an object keyed by user.
 */
export function syncProgressForLog(
  rows: SyncProgress[],
  pseudonyms: { user: Pseudonym; source: Pseudonym },
): SyncProgressLogRow[] {
  return rows.map(({ key, sources, ...row }) => ({
    ...row,
    user: pseudonyms.user(key),
    sources: Object.fromEntries(Object.entries(sources).map(([id, source]) => [pseudonyms.source(id), source])),
  }));
}
