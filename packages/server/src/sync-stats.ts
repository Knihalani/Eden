import { createHmac, randomBytes } from "node:crypto";
import type { SyncProgress } from "@eden/engine";

/**
 * A stable user pseudonym for the sync stats line (D2338). With the persistence key the same user correlates across
 * restarts, and the operator who holds that key can reproduce a tag; without it (dev or EDEN_PERSIST=off) the tag is
 * process-local. Either way the log line never carries the tenant/user key itself.
 */
export function syncUserPseudonyms(operatorKey?: Uint8Array): (scopeKey: string) => string {
  const root = operatorKey ?? randomBytes(32);
  const key = createHmac("sha256", root).update("eden sync stats user pseudonyms").digest();
  return (scopeKey) => createHmac("sha256", key).update(scopeKey).digest("hex").slice(0, 16);
}

/**
 * The depth rows in their logged shape: the scope key replaced by its pseudonym, source ids left readable as the
 * content-free connector ids traces already carry (D56). Rows are arrays rather than an object keyed by user.
 */
export function syncProgressForLog(rows: SyncProgress[], pseudonym: (scopeKey: string) => string): unknown[] {
  return rows.map(({ key, ...row }) => ({ ...row, user: pseudonym(key) }));
}
