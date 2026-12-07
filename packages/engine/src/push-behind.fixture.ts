import { SourceMap } from "@eden/graph";
import { Budget } from "@eden/llm";
import { itemId, type AgentEvent, type ContextItem, type Injection, type Scope } from "@eden/protocol";
import type { ListPage, SearchQuery, Source } from "@eden/sources";
import { ItemCache } from "./cache";
import { ContextPartner } from "./partner";
import { CORE_CONFIG } from "./parts";
import { AskReader, type ReaderInput, type ReaderKind, type ReaderMaker } from "./reader";
import type { Trace } from "./trace";

export const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 9, 27, 9);
export const REQUEST = "Pay the Harlow invoice today";
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
export const until = async (cond: () => boolean, turns = 2_000) => {
  for (let n = 0; !cond(); n++) {
    if (n >= turns) throw new Error("condition never held");
    await tick();
  }
};
export const cited = (xs: Injection[]) => xs.flatMap((x) => x.citations.map((c) => c.itemId));

/** A connector with a recent-first list call that can be held open (`hold`), to see what a lookup waits for. */
export class SlowListSource implements Source {
  readonly kind = "test";
  readonly description = "test";
  lists = 0;
  searches = 0;
  items: ContextItem[] = [];
  private held: Promise<void> | null = null;
  private free: (() => void) | null = null;
  constructor(readonly id: string) {}
  add(ref: string, title: string, text: string, at: number): void {
    this.items.push({ id: itemId(this.id, ref), sourceId: this.id, ref, title, text, updatedAt: at });
  }
  hold(): void {
    this.held = new Promise((r) => (this.free = r));
  }
  release(): void {
    this.free?.();
    this.held = null;
  }
  async search(q: SearchQuery): Promise<ContextItem[]> {
    this.searches++;
    const words = q.text.toLowerCase().split(/\W+/).filter(Boolean);
    return this.items.filter((i) => words.some((w) => `${i.title} ${i.text}`.toLowerCase().includes(w)));
  }
  async list(_scope: Scope, cursor: string | undefined, limit: number): Promise<ListPage> {
    this.lists++;
    if (this.held) await this.held;
    const sorted = [...this.items].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    const at = cursor ? Number(cursor) : 0;
    return { items: sorted.slice(at, at + limit), next: at + limit < sorted.length ? String(at + limit) : null };
  }
}

/** Flags the first of `ids` its pool holds; counts the calls that reached it. */
export class PickReader implements ReaderMaker {
  calls: ReaderInput[] = [];
  constructor(public ids: string[]) {}
  async read(input: ReaderInput) {
    this.calls.push(input);
    const i = this.ids.map((id) => input.items.findIndex((x) => x.id === id)).find((k) => k >= 0) ?? -1;
    const kind: ReaderKind = "blocks";
    return {
      bears: i >= 0 ? [{ i, kind, why: "the Harlow payment depends on it" }] : [],
      costUsd: 0.0002,
      usage: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 },
    };
  }
}

export const NEW = itemId("mail", "new");
export const HOLD = itemId("mail", "hold");

export function setup(config: Partial<typeof CORE_CONFIG> = {}, reads = [NEW, HOLD]) {
  let clock = T0;
  const src = new SlowListSource("mail");
  src.add(
    "hold",
    "Harlow invoice on hold",
    "Harlow invoice payments are on hold until the dispute ends",
    T0 - 2 * HOUR,
  );
  for (let i = 0; i < 4; i++) src.add(`n${i}`, `Note ${i}`, `Note ${i} about lunch orders`, T0 - (3 + i) * HOUR);
  const maker = new PickReader(reads);
  const traces: Trace[] = [];
  const p = new ContextPartner({
    sources: async () => [src],
    sourceMap: new SourceMap(":memory:", { seed: 1 }),
    cache: new ItemCache(),
    budget: new Budget(),
    model: null,
    now: () => clock,
    reader: new AskReader({ maker, budget: new Budget(), now: () => clock }),
    onTrace: (t) => traces.push(t),
    config: {
      ...CORE_CONFIG,
      sync: true,
      syncPageSize: 2,
      syncCallsPerMin: 600,
      syncMaxStaleMs: 4 * HOUR,
      syncPollBehind: true,
      askReader: true,
      readerPush: true,
      readerPushBehind: true,
      // The event's own lookup delivers nothing with no model here, so every packet is the push's.
      confidentScore: 99,
      fallbackMatchedTerms: 99,
      ...config,
    },
  });
  const warm = async (s: Scope) => {
    p.sync!.track(s);
    while (!p.sync!.warm(s)) await p.sync!.tick();
  };
  return { p, src, maker, traces, warm, advance: (ms: number) => (clock += ms), now: () => clock };
}

export const user = { tenantId: "t1", userId: "u1" };
export const say = (p: ContextPartner, at: number, s: Scope = user, sessionId = "s1", text = REQUEST) =>
  p.observe({ ...s, sessionId, at, kind: "user_message", text } as AgentEvent, { waitMs: 2_000 });
