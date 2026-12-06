/** Conversation bookkeeping shared by the client integrations: packet placement, seen keys, and key hashing. */
import { createHash } from "node:crypto";

/** Packet text kept in place per session, as the proxy's `maxKeptBytes` (D336). */
const MAX_KEPT_BYTES = 64_000;
/** Messages remembered as reported per session; the oldest go first. */
const MAX_SEEN = 4_000;

export const hashText = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 32);

/** Records `key` in insertion order, bounded oldest-first; false when it was already present. */
export function rememberSeen(seen: Map<string, number>, key: string): boolean {
  if (seen.has(key)) return false;
  seen.set(key, 1);
  if (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value!);
  return true;
}

/**
 * Packet text kept in place (D336): a turn's packet in its user message (`before`), and one landing mid-turn after
 * the message it followed (`after`). The first-in entries whose message left the prompt go first, then the oldest
 * over the byte cap — never the entry just placed.
 */
export class PacketPlacements {
  readonly before = new Map<string, string>();
  readonly after = new Map<string, string>();
  private keptBytes = 0;

  get empty(): boolean {
    return this.before.size === 0 && this.after.size === 0;
  }

  keep(map: Map<string, string>, key: string, text: string, live: ReadonlySet<string>): void {
    const old = map.get(key);
    if (old !== undefined) this.keptBytes -= Buffer.byteLength(old);
    map.delete(key);
    map.set(key, text);
    this.keptBytes += Buffer.byteLength(text);
    for (const onlyGone of [true, false]) {
      for (const m of [this.before, this.after]) {
        for (const [k, v] of m) {
          if (this.keptBytes <= MAX_KEPT_BYTES) return;
          if ((m === map && k === key) || (onlyGone && live.has(k))) continue;
          m.delete(k);
          this.keptBytes -= Buffer.byteLength(v);
        }
      }
    }
  }
}
