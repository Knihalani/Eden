import { describe, expect, test } from "bun:test";
import type { ContextItem } from "@eden/protocol";
import { reachedSource, sharedKey, SourceFanout, type SharedCalls } from "./guarded";
import { PlannedSource, QueryPlanner } from "./planner";
import type { SearchQuery, Source } from "./source";

const scope = { tenantId: "t", userId: "u" };
const query = (text = "renewal"): SearchQuery => ({ scope, text, entities: ["Dana Lee"], limit: 5 });
const item = (text: string): ContextItem => ({ id: "s:1", sourceId: "s", ref: "1", title: "t", text });

function source(behave: (call: number, signal: AbortSignal) => Promise<ContextItem[]>): Source & { calls: number } {
  const s = {
    id: "s",
    kind: "test",
    description: "",
    calls: 0,
    search: (_q: SearchQuery, signal: AbortSignal) => behave(++s.calls, signal),
  };
  return s;
}
const redactAll = (items: ContextItem[]) =>
  items.map((i) => ({ ...i, text: i.text.replace(/secret\S*/g, "[REDACTED]") }));

describe("SourceFanout", () => {
  test("results are sanitized before they are returned or cached, and a fresh repeat is a cache hit", async () => {
    const src = source(async () => [item("token secretXYZ here")]);
    const f = new SourceFanout({ sanitize: redactAll });
    const [first] = await f.search([src], query(), { timeoutMs: 1_000 });
    expect(first).toMatchObject({ status: "ok" });
    expect(first!.items[0]!.text).toBe("token [REDACTED] here");
    const [second] = await f.search([src], query(), { timeoutMs: 1_000 });
    expect(second!.status).toBe("cached");
    expect(second!.items[0]!.text).toBe("token [REDACTED] here");
    expect(src.calls).toBe(1);
  });

  test("a stale result is served when the source times out", async () => {
    let now = 0;
    const src = source(async (call, signal) => {
      if (call === 1) return [item("v1")];
      return new Promise<ContextItem[]>((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    });
    const f = new SourceFanout({ sanitize: (x) => x, freshMs: 10, staleMs: 10_000, now: () => now });
    await f.search([src], query(), { timeoutMs: 1_000 });
    now = 100; // past fresh, within stale
    const [out] = await f.search([src], query(), { timeoutMs: 30 });
    expect(out).toMatchObject({ status: "stale", items: [expect.objectContaining({ text: "v1" })] });
  });

  test("identical concurrent searches share one call", async () => {
    const src = source(async () => {
      await Bun.sleep(20);
      return [item("x")];
    });
    const f = new SourceFanout({ sanitize: (x) => x, cacheBytes: 0 });
    const outs = await Promise.all([1, 2, 3].map(() => f.search([src], query(), { timeoutMs: 1_000 })));
    expect(outs.map((o) => o[0]!.status)).toEqual(["ok", "ok", "ok"]);
    expect(src.calls).toBe(1);
  });

  test("a failing source opens its breaker and is then skipped without a call", async () => {
    const src = source(async () => {
      throw new Error("500 upstream");
    });
    const f = new SourceFanout({ sanitize: (x) => x, cacheBytes: 0, breaker: { minCalls: 3, failureRate: 0.5 } });
    for (let i = 0; i < 3; i++) await f.search([src], query(`q${i}`), { timeoutMs: 1_000 });
    const [out] = await f.search([src], query("next"), { timeoutMs: 1_000 });
    expect(out!.status).toBe("open");
    expect(src.calls).toBe(3);
  });

  test("a caller giving up (session end, forget) is no evidence against the source (branch review)", async () => {
    const src = source(
      (call, signal) =>
        new Promise((resolve, reject) => {
          if (call > 3) resolve([item("ok")]);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const f = new SourceFanout({ sanitize: (x) => x, cacheBytes: 0, breaker: { minCalls: 3, failureRate: 0.5 } });
    for (let i = 0; i < 3; i++) {
      const ac = new AbortController();
      const pending = f.search([src], query(`q${i}`), { timeoutMs: 5_000, signal: ac.signal });
      ac.abort(new Error("session ended"));
      await pending;
    }
    const [out] = await f.search([src], query("next"), { timeoutMs: 1_000 });
    expect(out!.status).toBe("ok"); // Not "open": three abandoned calls did not trip the breaker.
    expect(src.calls).toBe(4);
  });

  test("a 429 with Retry-After pushes the rate limit back", async () => {
    const src = source(async () => {
      throw new Error("429 Too Many Requests, retry after 60");
    });
    const f = new SourceFanout({ sanitize: (x) => x, cacheBytes: 0, breaker: { minCalls: 100 } });
    await f.search([src], query("a"), { timeoutMs: 1_000 });
    const [out] = await f.search([src], query("b"), { timeoutMs: 1_000 });
    expect(out!.status).toBe("limited");
    expect(src.calls).toBe(1);
  });

  test("the connector's own 429 is throttled (the call reached it), our own limit's skip is limited (D212)", async () => {
    const src = source(async () => {
      throw new Error("MCP error -32000: 429 Too Many Requests");
    });
    const f = new SourceFanout({ sanitize: (x) => x, cacheBytes: 0, breaker: { minCalls: 100 } });
    const [first] = await f.search([src], query("a"), { timeoutMs: 1_000 });
    expect(first!.status).toBe("throttled");
    expect(reachedSource(first!)).toBe(true);
    const [second] = await f.search([src], query("b"), { timeoutMs: 1_000 });
    expect(second!.status).toBe("limited");
    expect(reachedSource(second!)).toBe(false);
    // A plain failure stays an error; "rate limit" and "too many requests" in prose are throttled too.
    for (const [message, status] of [
      ["upstream 500", "error"],
      ["rate limit exceeded", "throttled"],
      ["Too many requests", "throttled"],
    ] as const) {
      const g = new SourceFanout({ sanitize: (x) => x, cacheBytes: 0 });
      const [out] = await g.search([source(async () => Promise.reject(new Error(message)))], query(), {
        timeoutMs: 1_000,
      });
      expect(out!.status).toBe(status);
    }
  });

  test("a listing's and a fetch's 429 say throttled too", async () => {
    const f = new SourceFanout({ sanitize: (x) => x, cacheBytes: 0 });
    const s: Source = {
      id: "s",
      kind: "test",
      description: "",
      search: async () => [],
      list: async () => Promise.reject(new Error("429 Too Many Requests")),
      fetch: async () => Promise.reject(new Error("429 Too Many Requests")),
    };
    expect(await f.list(s, scope, undefined, 10, { timeoutMs: 1_000 })).toBe("throttled");
    const g = new SourceFanout({ sanitize: (x) => x, cacheBytes: 0 });
    expect(await g.fetchChecked(s, scope, "1", { timeoutMs: 1_000 })).toEqual({ status: "failed", why: "throttled" });
    const h = new SourceFanout({ sanitize: (x) => x, cacheBytes: 0 });
    const flaky = { ...s, fetch: async () => Promise.reject(new Error("socket hang up")) };
    expect(await h.fetchChecked(flaky, scope, "1", { timeoutMs: 1_000 })).toEqual({ status: "failed", why: "error" });
    expect(await h.fetchChecked({ ...s, fetch: undefined }, scope, "1", { timeoutMs: 1_000 })).toEqual({
      status: "failed",
      why: "no-fetch",
    });
    const quiet = { ...s, fetch: async () => null };
    expect(await h.fetchChecked(quiet, scope, "1", { timeoutMs: 1_000 })).toEqual({ status: "failed", why: "null" });
  });

  test("forget drops a user's cached results", async () => {
    const src = source(async () => [item("x")]);
    const f = new SourceFanout({ sanitize: (x) => x });
    await f.search([src], query(), { timeoutMs: 1_000 });
    f.forget(scope);
    await f.search([src], query(), { timeoutMs: 1_000 });
    expect(src.calls).toBe(2);
  });

  test("users never share cached results", async () => {
    const src = source(async () => [item("alice's")]);
    const f = new SourceFanout({ sanitize: (x) => x });
    await f.search([src], query(), { timeoutMs: 1_000 });
    const bob = { ...query(), scope: { tenantId: "t", userId: "bob" } };
    const [out] = await f.search([src], bob, { timeoutMs: 1_000 });
    expect(out!.status).toBe("ok");
    expect(src.calls).toBe(2);
  });
});

describe("SourceFanout.planCalls (the query planner's calls)", () => {
  /** A connector that matches the whole query as one substring. */
  const substring = () => {
    const log: string[] = [];
    const docs = [item("Dana Lee asked about the secretPLAN renewal"), { ...item("Globex invoice"), id: "s:2" }];
    const s: Source & { log: string[] } = {
      id: "s",
      kind: "test",
      description: "",
      log,
      search: async (q) => (log.push(q.text), docs.filter((d) => d.text.toLowerCase().includes(q.text.toLowerCase()))),
    };
    return s;
  };
  // The cue's terms ("dana lee") are the planner's first shape, and match.
  const cue = (entities = ["Dana Lee"], who = scope): SearchQuery => ({
    scope: who,
    text: "dana lee",
    entities,
    limit: 5,
  });
  const planned = (f: SourceFanout, src: Source, who = scope) =>
    new PlannedSource(src, new QueryPlanner({ seed: 1, epsilon: 0 }), () => f.permit(who, src.id), f.planCalls(src));
  const shapeQuery = (who = scope, text = "dana lee"): SearchQuery => ({ scope: who, text, entities: [], limit: 5 });
  const signal = new AbortController().signal;

  test("a shape's query answered recently is served from the cache: no call, no rate token", async () => {
    const src = substring();
    // One token: the first lookup's admission. The second is admitted, then its shape is answered from the cache.
    const f = new SourceFanout({ sanitize: redactAll, burst: 2, ratePerSec: 0.001, now: () => 0 });
    // Two lookups that differ (so the whole-lookup cache misses) but send the same shape query.
    const [a] = await f.search([planned(f, src)], cue(["Dana Lee"]), { timeoutMs: 1_000 });
    const [b] = await f.search([planned(f, src)], cue(["Dana"]), { timeoutMs: 1_000 });
    expect(a!.status).toBe("ok");
    expect(b!.status).toBe("ok");
    expect(b!.items.map((i) => i.text)).toEqual(a!.items.map((i) => i.text));
    expect(src.log).toEqual(["dana lee"]);
  });

  test("planned calls are sanitized once, before they are held, and the lookup is not gated twice", async () => {
    const src = substring();
    let gated = 0;
    const f = new SourceFanout({ sanitize: (items) => ((gated += items.length), redactAll(items)) });
    const [out] = await f.search([planned(f, src)], cue(), { timeoutMs: 1_000 });
    expect(out!.items[0]!.text).toBe("Dana Lee asked about the [REDACTED] renewal");
    expect(gated).toBe(1);
    expect(f.planCalls(src).cached(shapeQuery())![0]!.text).toContain("[REDACTED]");
  });

  test("a planned source with calls from another fan-out is still sanitized", async () => {
    const src = substring();
    const f = new SourceFanout({ sanitize: redactAll });
    const other = new SourceFanout({ sanitize: (x) => x });
    const foreign = new PlannedSource(src, new QueryPlanner({ seed: 1 }), undefined, other.planCalls(src));
    const [out] = await f.search([foreign], cue(), { timeoutMs: 1_000 });
    expect(out!.items[0]!.text).toContain("[REDACTED]");
  });

  test("a later shape answered recently takes no call and no rate token", async () => {
    const src = substring();
    const f = new SourceFanout({ sanitize: (x) => x });
    // Every cascade shape for this cue is already held: per entity ("Dana Lee") and entity plus term.
    for (const text of ["Dana Lee", "Dana Lee status"]) await f.planCalls(src).call(shapeQuery(scope, text), signal);
    const before = src.log.length;
    let permits = 0;
    const planner = new QueryPlanner({ seed: 1, epsilon: 0, cascadeMin: 0 });
    const p = new PlannedSource(src, planner, () => (permits++, true), f.planCalls(src));
    // The cue's terms ("status" alone) find nothing on this connector, so the cascade runs.
    const [out] = await f.search([p], { ...cue(), text: "status" }, { timeoutMs: 1_000 });
    expect(out!.status).toBe("ok");
    expect(p.last!.shapes).toHaveLength(2);
    expect(src.log.slice(before)).toEqual(["status"]);
    expect(permits).toBe(0);
  });

  test("a planner call still running when its user is forgotten holds nothing afterwards", async () => {
    for (const abort of [true, false]) {
      const { promise: gate, resolve: release } = Promise.withResolvers<void>();
      // A connector that ignores the abort and answers late, as a slow server may.
      const src: Source = { id: "s", kind: "t", description: "", search: async () => (await gate, [item("Dana Lee")]) };
      const f = new SourceFanout({ sanitize: (x) => x });
      const ac = new AbortController();
      const p = new PlannedSource(src, new QueryPlanner({ seed: 1 }), undefined, f.planCalls(src));
      const out = f.search([p], cue(), { timeoutMs: 5_000, signal: ac.signal });
      await Bun.sleep(5);
      if (abort) ac.abort();
      f.forget(scope);
      release();
      await out;
      await Bun.sleep(5);
      expect(f.planCalls(src).cached(shapeQuery())).toBeUndefined();
    }
  });

  test("a connector's recent call latency is known per user after enough calls, and forgotten with them", async () => {
    const src = substring();
    const t = 0;
    const f = new SourceFanout({ sanitize: (x) => x, cacheBytes: 0, now: () => t });
    const bob = { tenantId: "t", userId: "bob" };
    // The lookup that admits the source makes its state; planner calls then record into it.
    await f.search([planned(f, src)], cue(), { timeoutMs: 1_000 });
    const calls = f.planCalls(src);
    for (let i = 0; i < 3; i++) await calls.call(shapeQuery(scope, `q${i}`), signal);
    // The lookup's own call plus three: too few to trust a quantile yet.
    expect(calls.expectMs!(shapeQuery(), 0.9)).toBe(0);
    await calls.call(shapeQuery(scope, "q3"), signal);
    expect(calls.expectMs!(shapeQuery(), 0.9)).toBeGreaterThan(0);
    expect(calls.expectMs!(shapeQuery(bob), 0.9)).toBe(0);
    f.forget(scope);
    expect(calls.expectMs!(shapeQuery(), 0.9)).toBe(0);
  });

  test("a planner call still running when its user is forgotten brings back no state", async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const slow: Source = { id: "s", kind: "t", description: "", search: async () => (await gate, [item("x")]) };
    const f = new SourceFanout({ sanitize: (x) => x });
    await f.search([slow], { ...cue(), text: "warm" }, { timeoutMs: 5 }).catch(() => {});
    const pending = f.planCalls(slow).call(shapeQuery(), signal);
    f.forget(scope);
    release();
    await pending;
    expect((f as unknown as { per: Map<string, unknown> }).per.size).toBe(0);
  });

  test("a call cut off by its timeout counts with its time so far; one abandoned otherwise does not", async () => {
    const hang: Source = {
      id: "s",
      kind: "t",
      description: "",
      search: (_q, sig) => new Promise((_, reject) => sig.addEventListener("abort", () => reject(sig.reason))),
    };
    const f = new SourceFanout({ sanitize: (x) => x, cacheBytes: 0 });
    const calls = f.planCalls(hang);
    // Admit the source (its state exists), then abandon five calls by session end and five by timeout.
    await f.search([hang], { ...cue(), text: "warm" }, { timeoutMs: 5 });
    for (let i = 0; i < 5; i++) {
      const ac = new AbortController();
      const p = calls.call(shapeQuery(scope, `ended ${i}`), ac.signal).catch(() => {});
      // Ended after 10 ms: were these recorded, the history would read about 10 ms.
      await Bun.sleep(10);
      ac.abort();
      await p;
    }
    expect(calls.expectMs!(shapeQuery(), 0.5)).toBe(0);
    for (let i = 0; i < 5; i++) {
      await calls.call(shapeQuery(scope, `slow ${i}`), AbortSignal.timeout(20)).catch(() => {});
    }
    expect(calls.expectMs!(shapeQuery(), 0.5)).toBeGreaterThanOrEqual(15);
  });

  test("shape cache keys cannot alias query text and window boundaries", async () => {
    const src = substring();
    const f = new SourceFanout({ sanitize: (x) => x });
    const calls = f.planCalls(src);
    await calls.call(shapeQuery(scope, "dana|2026-01-01..2026-01-02"), signal);
    const dated: SearchQuery = {
      ...shapeQuery(scope, "dana"),
      window: { start: "2026-01-01", end: "2026-01-02" },
    };
    expect(calls.cached(dated)).toBeUndefined();
  });

  test("planned results are per user and dropped by forget", async () => {
    const src = substring();
    const f = new SourceFanout({ sanitize: (x) => x });
    const bob = { tenantId: "t", userId: "bob" };
    await f.search([planned(f, src)], cue(), { timeoutMs: 1_000 });
    expect(f.planCalls(src).cached(shapeQuery())).toBeDefined();
    expect(f.planCalls(src).cached(shapeQuery(bob))).toBeUndefined();
    f.forget(scope, "s");
    expect(f.planCalls(src).cached(shapeQuery())).toBeUndefined();
  });
});

describe("SourceFanout fetch", () => {
  const readable = (fetch: Source["fetch"]) => ({ ...source(async () => []), fetch });

  test("returns the source's copy sanitized; null for a source without fetch or with no such record", async () => {
    const f = new SourceFanout({ sanitize: redactAll });
    const got = await f.fetch(
      readable(async () => item("token secretXYZ")),
      scope,
      "1",
      { timeoutMs: 1_000 },
    );
    expect(got?.text).toBe("token [REDACTED]");
    expect(
      await f.fetch(
        source(async () => []),
        scope,
        "1",
        { timeoutMs: 1_000 },
      ),
    ).toBeNull();
    expect(
      await f.fetch(
        readable(async () => null),
        scope,
        "1",
        { timeoutMs: 1_000 },
      ),
    ).toBeNull();
  });

  test("fetchChecked: ok, gone only from a source whose null means gone, failed otherwise", async () => {
    const f = new SourceFanout({ sanitize: redactAll });
    const opts = { timeoutMs: 1_000 };
    const ok = await f.fetchChecked(
      readable(async () => item("token secretXYZ")),
      scope,
      "1",
      opts,
    );
    expect(ok.status === "ok" && ok.item.text).toBe("token [REDACTED]");
    const holds = { ...readable(async () => null), fetchReportsGone: true };
    expect(await f.fetchChecked(holds, scope, "1", opts)).toEqual({ status: "gone" });
    // A null from a source that does not say it means gone (an MCP tool) proves nothing.
    expect(
      await f.fetchChecked(
        readable(async () => null),
        scope,
        "1",
        opts,
      ),
    ).toEqual({ status: "failed", why: "null" });
    expect(
      await f.fetchChecked(
        source(async () => []),
        scope,
        "1",
        opts,
      ),
    ).toEqual({ status: "failed", why: "no-fetch" });
    const throws = readable(async () => {
      throw new Error("500");
    });
    expect(await f.fetchChecked({ ...throws, fetchReportsGone: true }, scope, "2", opts)).toEqual({
      status: "failed",
      why: "error",
    });
  });

  test("dropResults: the next search of that user's source asks it again; other users and sources keep theirs", async () => {
    const f = new SourceFanout({ sanitize: (x) => x });
    const other = { tenantId: "t", userId: "v" };
    const src = source(async () => [item("renewal on Friday")]);
    await f.search([src], query(), { timeoutMs: 1_000 });
    await f.search([src], { ...query(), scope: other }, { timeoutMs: 1_000 });
    expect((await f.search([src], query(), { timeoutMs: 1_000 }))[0]!.status).toBe("cached");
    f.dropResults(scope, "s");
    expect((await f.search([src], query(), { timeoutMs: 1_000 }))[0]!.status).toBe("ok");
    expect((await f.search([src], { ...query(), scope: other }, { timeoutMs: 1_000 }))[0]!.status).toBe("cached");
    expect(src.calls).toBe(3);
  });

  test("dropResults is per (user, source): another user's in-flight search still holds its page", async () => {
    const f = new SourceFanout({ sanitize: (x) => x });
    const other = { tenantId: "t", userId: "v" };
    const held = (resolve: (r: () => void) => void) => new Promise<void>((r) => resolve(r));
    let free: () => void = () => {};
    const gate = held((r) => (free = r));
    const src = source(async (call) => {
      if (call === 1) await gate;
      return [item("renewal on Friday")];
    });
    const running = f.search([src], query(), { timeoutMs: 1_000 });
    await Bun.sleep(1);
    f.dropResults(other, "s"); // Another user's notification while this user's call runs.
    free();
    await running;
    expect((await f.search([src], query(), { timeoutMs: 1_000 }))[0]!.status).toBe("cached");
    // This user's own drop while a call runs: the page is not held.
    let free2: () => void = () => {};
    const gate2 = held((r) => (free2 = r));
    const slow = source(async () => {
      await gate2;
      return [item("renewal on Friday")];
    });
    const q2 = query("invoice");
    const own = f.search([slow], q2, { timeoutMs: 1_000 });
    await Bun.sleep(1);
    f.dropResults(scope, "s");
    free2();
    await own;
    expect((await f.search([slow], q2, { timeoutMs: 1_000 }))[0]!.status).not.toBe("cached");
  });

  test("held pages are per user: another user or tenant sees none, and one user's drop leaves another's", async () => {
    const f = new SourceFanout({ sanitize: (x) => x });
    const userB = { tenantId: "t", userId: "v" };
    const otherTenant = { tenantId: "t2", userId: "u" };
    const src = source(async () => [item("renewal on Friday")]);
    await f.search([src], query(), { timeoutMs: 1_000 });
    await f.search([src], { ...query(), scope: userB }, { timeoutMs: 1_000 });
    expect(f.held("s", query())?.items).toHaveLength(1);
    expect(f.held("s", { ...query(), scope: { tenantId: "t", userId: "w" } })).toBeUndefined();
    expect(f.held("s", { ...query(), scope: otherTenant })).toBeUndefined();
    f.dropResults(scope, "s");
    expect(f.held("s", query())).toBeUndefined();
    expect(f.held("s", { ...query(), scope: userB })?.items).toHaveLength(1);
  });

  test("a failing source opens the breaker for searches too; a failing gate does not count against the source", async () => {
    const breaker = { minCalls: 2, failureRate: 0.5, openMs: 60_000 };
    const f = new SourceFanout({ sanitize: (x) => x, breaker, ratePerSec: 100, burst: 100 });
    const failing = readable(async () => {
      throw new Error("500 Internal Server Error");
    });
    await f.fetch(failing, scope, "1", { timeoutMs: 1_000 });
    await f.fetch(failing, scope, "1", { timeoutMs: 1_000 });
    const [out] = await f.search([failing], query(), { timeoutMs: 1_000 });
    expect(out!.status).toBe("open");
    let calls = 0;
    const counted = readable(async () => {
      calls++;
      return item("v1");
    });
    expect(await f.fetch(counted, scope, "1", { timeoutMs: 1_000 })).toBeNull(); // Open: not called.
    expect(calls).toBe(0);
    const gateFails = new SourceFanout({
      sanitize: () => {
        throw new Error("gate failed");
      },
      breaker,
      ratePerSec: 100,
      burst: 100,
    });
    const fine = readable(async () => item("v1"));
    for (let i = 0; i < 4; i++) expect(await gateFails.fetch(fine, scope, "1", { timeoutMs: 1_000 })).toBeNull();
    const [after] = await gateFails.search([{ ...fine, search: async () => [] }], query(), { timeoutMs: 1_000 });
    expect(after!.status).not.toBe("open");
  });

  test("a 429 holds off later calls; the caller giving up says nothing against the source", async () => {
    const f = new SourceFanout({ sanitize: (x) => x, ratePerSec: 100, burst: 100 });
    let calls = 0;
    const limited = readable(async () => {
      calls++;
      throw new Error("429 Too Many Requests");
    });
    await f.fetch(limited, scope, "1", { timeoutMs: 1_000 });
    await f.fetch(limited, scope, "1", { timeoutMs: 1_000 });
    expect(calls).toBe(1);
    const breaker = { minCalls: 1, failureRate: 0.5, openMs: 60_000 };
    const g = new SourceFanout({ sanitize: (x) => x, breaker, ratePerSec: 100, burst: 100 });
    const hang = readable(
      (_ref, _scope, signal) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
    );
    const caller = new AbortController();
    const pending = g.fetch(hang, scope, "1", { timeoutMs: 5_000, signal: caller.signal });
    caller.abort();
    expect(await pending).toBeNull();
    const [out] = await g.search([{ ...hang, search: async () => [] }], query(), { timeoutMs: 1_000 });
    expect(out!.status).not.toBe("open");
  });

  test("never throws, and shares the rate limit with searches", async () => {
    const f = new SourceFanout({ sanitize: (x) => x, ratePerSec: 1, burst: 1 });
    let calls = 0;
    const failing = readable(async () => {
      calls++;
      throw new Error("500 Internal Server Error");
    });
    expect(await f.fetch(failing, scope, "1", { timeoutMs: 1_000 })).toBeNull();
    expect(await f.fetch(failing, scope, "1", { timeoutMs: 1_000 })).toBeNull(); // The burst of 1 is spent.
    expect(calls).toBe(1);
  });

  test("a call past its timeout is abandoned, not awaited", async () => {
    const f = new SourceFanout({ sanitize: (x) => x });
    const slow = readable(
      (_ref, _scope, signal) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
    );
    const t0 = performance.now();
    expect(await f.fetch(slow, scope, "1", { timeoutMs: 30 })).toBeNull();
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe("SharedCalls (one lookup's planner and probes)", () => {
  const q = (text: string): SearchQuery => ({ scope, text, entities: [], limit: 8 });
  const signal = new AbortController().signal;

  test("a query already sent in the lookup is answered by it: no second call", async () => {
    const src = source(async () => [item("from the source")]);
    const f = new SourceFanout({ sanitize: async (items) => items });
    const shared: SharedCalls = new Map();
    shared.set(sharedKey("s", q("Dana Lee")), Promise.resolve([item("from the probe")]));
    const got = await f.planCalls(src, shared).call(q("dana lee"), signal);
    expect(got.map((i) => i.text)).toEqual(["from the probe"]);
    expect(src.calls).toBe(0);
  });

  test("a failed shared answer is no answer: the call is made, and registered for the next", async () => {
    const src = source(async () => [item("from the source")]);
    const f = new SourceFanout({ sanitize: async (items) => items });
    const shared: SharedCalls = new Map();
    shared.set(sharedKey("s", q("Dana Lee")), Promise.resolve(null));
    const got = await f.planCalls(src, shared).call(q("Dana Lee"), signal);
    expect(got.map((i) => i.text)).toEqual(["from the source"]);
    expect(src.calls).toBe(1);
    expect(await shared.get(sharedKey("s", q("dana  lee")))!).toEqual(got);
  });

  test("keys ignore case and spacing, and keep quotes, the source and the window apart", () => {
    expect(sharedKey("s", q("Dana  Lee"))).toBe(sharedKey("s", q("dana lee")));
    expect(sharedKey("s", q('"Dana Lee"'))).not.toBe(sharedKey("s", q("dana lee")));
    expect(sharedKey("t", q("dana lee"))).not.toBe(sharedKey("s", q("dana lee")));
    const windowed = { ...q(""), window: { start: "2026-11-04", end: "2026-11-05", offsetMinutes: 0 } };
    expect(sharedKey("s", windowed)).not.toBe(sharedKey("s", q("")));
  });
});

describe("a refusal the connector's 429 caused is pushedBack until the bucket refills (D232)", () => {
  for (const [msg, label] of [
    ["429 Too Many Requests, retry after 0", "Retry-After 0"],
    ["429 Too Many Requests, retry after 2", "Retry-After 2 s"],
  ] as const) {
    test(label, async () => {
      let clock = 1_000_000;
      let fail = true;
      const src = {
        id: "mail",
        kind: "test",
        description: "mail",
        search: async () => [],
        fetch: async (ref: string): Promise<ContextItem | null> => {
          if (fail) {
            fail = false;
            throw new Error(msg);
          }
          return { id: `mail:${ref}`, sourceId: "mail", ref, title: "t", text: "x" };
        },
      } as Source;
      const f = new SourceFanout({ sanitize: (i) => i, now: () => clock });
      const scope = { tenantId: "t", userId: "u" };
      expect(await f.fetchChecked(src, scope, "a", { timeoutMs: 1_000 })).toMatchObject({ why: "throttled" });
      const seen: string[] = [];
      for (let t = 0; t < 4_000; t += 50) {
        const r = await f.fetchChecked(src, scope, "a", { timeoutMs: 1_000 });
        if (r.status === "ok") break;
        seen.push(r.status === "failed" ? `${r.guard ?? r.why}${r.pushedBack ? "/pb" : ""}` : r.status);
        clock += 50;
      }
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.filter((x) => x === "limited")).toEqual([]);
    });
  }
});

describe("the tenant's pace per connector (S1-P1)", () => {
  const listing = (id = "s"): Source => ({
    id,
    kind: "test",
    description: "",
    search: async () => [item("x")],
    list: async () => ({ items: [item("l")], next: null }),
  });
  const at = (tenantId: string, userId: string) => ({ tenantId, userId });

  const pacedFanout = (now: () => number) =>
    new SourceFanout({
      sanitize: (x) => x,
      cacheBytes: 0,
      tenantRatePerSec: 0.5, // one call per 2 s
      tenantBurst: 1,
      now,
    });

  test("background listings share the tenant's pace; a lookup's own call is never held", async () => {
    let now = 0;
    const f = pacedFanout(() => now);
    const s = listing();
    const bg = { timeoutMs: 1_000, reserve: 2 };
    // User A's background listing takes the tenant's one burst token.
    expect(await f.list(s, at("t1", "u1"), undefined, 10, bg)).toMatchObject({ items: expect.any(Array) });
    // User B of the same tenant, background: the tenant's pace is spent, though the pair's is full.
    expect(await f.list(s, at("t1", "u2"), undefined, 10, bg)).toBe("limited");
    // But the same user's own demand calls — its lookup's poll and its search — are never held by it.
    expect(await f.list(s, at("t1", "u2"), undefined, 10, { timeoutMs: 1_000 })).toMatchObject({
      items: expect.any(Array),
    });
    const [out] = await f.search(
      [s],
      { scope: at("t1", "u2"), text: "q", entities: [], limit: 5 },
      {
        timeoutMs: 1_000,
      },
    );
    expect(out!.status).toBe("ok");
    // Another tenant's background call is paced by its own bucket, not t1's.
    expect(await f.list(s, at("t2", "w1"), undefined, 10, bg)).toMatchObject({ items: expect.any(Array) });
    // The demand listing and the search were still charged to the tenant's pace (the connector received them):
    // two tokens are owed past the background listing's, so t1's background calls go again only 6 s out.
    now = 2_100;
    expect(await f.list(s, at("t1", "u2"), undefined, 10, bg)).toBe("limited");
    now = 6_100;
    expect(await f.list(s, at("t1", "u2"), undefined, 10, bg)).toMatchObject({ items: expect.any(Array) });
  });

  test("a demand call that goes anyway still charges the tenant's pace", async () => {
    let now = 0;
    const f = pacedFanout(() => now);
    const s = listing();
    const scope = at("t1", "u1");
    const bg = { timeoutMs: 1_000, reserve: 2 };
    // The background listing spends the bucket's one token.
    expect(await f.list(s, scope, undefined, 10, bg)).toMatchObject({ items: expect.any(Array) });
    // The user's own demand listing goes anyway — but the connector still received the call, so the pace
    // charges it: the next token is owed 4 s out, not 2 s.
    expect(await f.list(s, scope, undefined, 10, { timeoutMs: 1_000 })).toMatchObject({ items: expect.any(Array) });
    now = 2_100;
    expect(await f.list(s, scope, undefined, 10, bg)).toBe("limited");
    now = 4_100;
    expect(await f.list(s, scope, undefined, 10, bg)).toMatchObject({ items: expect.any(Array) });
  });

  test("a connector's 429 on one user's search pushes the tenant's background calls back, not another tenant's", async () => {
    const now = 0;
    const f = new SourceFanout({
      sanitize: (x) => x,
      cacheBytes: 0,
      tenantRatePerSec: 1,
      tenantBurst: 4,
      now: () => now,
    });
    const failing: Source = {
      id: "s",
      kind: "test",
      description: "",
      search: async () => Promise.reject(new Error("429 Too Many Requests")),
      list: async () => ({ items: [item("l")], next: null }),
    };
    const bg = { timeoutMs: 1_000, reserve: 1 };
    const [throttled] = await f.search(
      [failing],
      { scope: at("t1", "u1"), text: "q", entities: [], limit: 5 },
      {
        timeoutMs: 1_000,
      },
    );
    expect(throttled!.status).toBe("throttled");
    // The pair's own push-back aside, the tenant's pace is pushed back too: another user's background
    // listing of the same connector waits, where the pair's own 5 s pair-pushback could not reach it.
    expect(await f.list(failing, at("t1", "u2"), undefined, 10, bg)).toBe("limited");
    // A demand listing of the same user is still never held.
    expect(await f.list(failing, at("t1", "u2"), undefined, 10, { timeoutMs: 1_000 })).toMatchObject({
      items: expect.any(Array),
    });
    // A different tenant's background calls are untouched.
    expect(await f.list(failing, at("t2", "w1"), undefined, 10, bg)).toMatchObject({ items: expect.any(Array) });
  });

  test("a tight pace is spent in value order: a sweep waits while a source's first page goes", async () => {
    const f = new SourceFanout({
      sanitize: (x) => x,
      cacheBytes: 0,
      tenantRatePerSec: 0.5,
      tenantBurst: 4,
      now: () => 0,
    });
    const s = listing();
    const scope = at("t1", "u1");
    const bg = { timeoutMs: 1_000, reserve: 2 };
    // Three of the bucket's four tokens spent on first pages: one is free — enough for the next first page
    // (tier 0) or a poll (tier 1), not for a deeper backfill page or a sweep, which ask a fuller bucket.
    for (let i = 0; i < 3; i++)
      expect(await f.list(s, scope, undefined, 10, { ...bg, tier: 0 })).toMatchObject({ items: expect.any(Array) });
    expect(await f.list(s, scope, undefined, 10, { ...bg, tier: 3 })).toBe("limited"); // sweep
    expect(await f.list(s, scope, undefined, 10, { ...bg, tier: 2 })).toBe("limited"); // deeper backfill
    expect(await f.list(s, scope, undefined, 10, { ...bg, tier: 1 })).toBe("limited"); // a poll asks two free
    expect(await f.list(s, scope, undefined, 10, { ...bg, tier: 0 })).toMatchObject({ items: expect.any(Array) });
  });

  test("unset, the tenant's users are paced per (user, source) only", async () => {
    const f = new SourceFanout({ sanitize: (x) => x, cacheBytes: 0 });
    const s = listing();
    const bg = { timeoutMs: 1_000, reserve: 2 };
    for (let i = 1; i <= 5; i++)
      expect(await f.list(s, at("t1", `u${i}`), undefined, 10, bg)).toMatchObject({ items: expect.any(Array) });
  });
});
