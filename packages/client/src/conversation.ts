/** Conversation plumbing shared by the client integrations: scanning, packet placement, seen keys and parsing. */
import { createHash } from "node:crypto";
import { tupleKey, type Injection } from "@eden/protocol";

import type { EdenClient, EventInput } from "./client.ts";

/** Packet text kept in place per session, as the proxy's `maxKeptBytes` (D336). */
const MAX_KEPT_BYTES = 64_000;
/** Messages remembered as reported per session; the oldest go first. */
const MAX_SEEN = 4_000;

export const hashText = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 32);

/** Hash of an exact tuple of strings: separators inside a field cannot move a boundary and alias two tuples. */
export const hashParts = (parts: readonly string[]): string => hashText(tupleKey(parts));

/** Records `key` in insertion order, bounded oldest-first; false when it was already present. */
export function rememberSeen(seen: Map<string, number>, key: string): boolean {
  if (seen.has(key)) return false;
  seen.set(key, 1);
  if (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value!);
  return true;
}

/** `key`'s next copy number in a bounded least-recently-used count map. */
export function nextCopy(copies: Map<string, number>, key: string): number {
  const n = (copies.get(key) ?? 0) + 1;
  copies.delete(key);
  copies.set(key, n);
  if (copies.size > MAX_SEEN) copies.delete(copies.keys().next().value!);
  return n;
}

/** Mutable scan state for one conversation: what was reported, and whether this is its first model call. */
export type ConversationScanState = { readonly seen: Map<string, number>; firstCall: boolean };

/** One prompt message as the scan needs it; `events` is lazy so only new messages are decoded. */
export type ConversationScanMessage = {
  readonly key: string;
  readonly system: boolean;
  readonly user: boolean;
  readonly events: () => readonly EventInput[];
};

/** JSON text as its value when it parses, otherwise the text unchanged (a tool input is whatever the model sent). */
export function parseJsonText(input: unknown): unknown {
  if (typeof input !== "string") return input;
  try {
    return JSON.parse(input);
  } catch {
    return input;
  }
}

/** Sends `session_start` without rejecting, as every integration does when its session object is made (D755). */
export function observeSessionStart(eden: EdenClient): Promise<void> {
  return Promise.resolve()
    .then(() => eden.observe({ kind: "session_start" }))
    .then(
      () => undefined,
      () => undefined,
    );
}

/** Reports a prompt's new messages and keeps their packets in place; returns the prompt's copy-numbered keys. */
export async function observeConversation(
  eden: EdenClient,
  state: ConversationScanState,
  messages: readonly ConversationScanMessage[],
  packets: PacketPlacements,
  extra: () => readonly Injection[] = () => [],
): Promise<string[]> {
  const copies = new Map<string, number>();
  const keys = messages.map(({ key }) => {
    const n = (copies.get(key) ?? 0) + 1;
    copies.set(key, n);
    return `${key}#${n}`;
  });
  const lastUser = messages.map((m) => m.user).lastIndexOf(true);
  const fresh = messages
    .map((m, i) => ({ m, i }))
    .filter(({ m, i }) => !m.system && rememberSeen(state.seen, keys[i]!) && (!state.firstCall || i >= lastUser));
  state.firstCall = false;
  const got: Injection[] = [];
  let turnFresh = false;
  for (const { m, i } of fresh) {
    for (const ev of m.events()) {
      // Only the latest user message waits for its lookup (the client's default wait); others do not.
      const waits = ev.kind === "user_message" && i === lastUser;
      if (waits) turnFresh = true;
      const { injection } = await eden.observe(ev, waits ? {} : { waitMs: 0 });
      if (injection) got.push(injection);
    }
  }
  got.push(...(await eden.pending()), ...extra());
  if (got.length > 0 && lastUser >= 0) {
    const text = got.map((p) => p.text).join("\n\n");
    // A new turn's packet goes into its user message; one that lands between a turn's model calls goes after the
    // last message, so the earlier requests stay a prefix of this one (the provider's cache).
    const live = new Set(keys);
    if (turnFresh) packets.keep(packets.before, keys[lastUser]!, text, live);
    else packets.keep(packets.after, keys.at(-1)!, text, live);
  }
  return keys;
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
