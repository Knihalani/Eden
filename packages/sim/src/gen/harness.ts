/**
 * The generalisation benchmark's harness (plans/generalisation.md, D2350): one corpus served to the engine exactly as
 * `eden-local` runs it — the shipped default configuration with local mode's `compactAsk` (main.ts, D2310), the
 * background sync filling the user's local copy, no model — then asked questions. What is scored is what the agent
 * would be handed: the answer's citations and text.
 *
 * Two ways to serve a source:
 * - `first-party`: a connector Eden ships (gmail, calendar): the items are exactly that connector's (the loaders
 *   write them so), served by a term search and a newest-first listing;
 * - `mcp`: an MCP server Eden has never seen, in the platform's own JSON shape, through the real `McpSource` in
 *   discovery mode (no tool names, no mapping): the "any source" arm.
 */
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ContextPartner, ItemCache, SemanticIndex } from "@eden/engine";
import { SourceMap } from "@eden/graph";
import {
  Budget,
  LocalEmbedder,
  OnnxCrossEncoder,
  OnnxEmbedder,
  StaticEmbedder,
  type CrossEncoder,
  type Embedder,
} from "@eden/llm";
import type { AskResponse, ContextItem, Scope } from "@eden/protocol";
import { McpSource, type ListPage, type SearchQuery, type Source } from "@eden/sources";
import type { Corpus, CorpusSource, SourceKind } from "./corpus";

const STOP = new Set(
  "the a an and or of to in on for with at by from is are was were be been do did does i me my we our you your it its this that what when where who which how about any have has had not".split(
    " ",
  ),
);

export const termsOf = (text: string): string[] => [
  ...new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'.@-]*/gu) ?? []).filter((w) => w.length > 1 && !STOP.has(w)),
  ),
];

/**
 * A connector's search, as most mail, chat and tracker APIs behave: any of the query's words (and its entities as
 * phrases), ranked by how many distinct words an item holds, newest first among ties. Deliberately plain: the engine,
 * not the source, is under test.
 */
export class TermIndex {
  private readonly lowered: string[];
  constructor(readonly items: readonly { title: string; text: string; time: number }[]) {
    this.lowered = items.map((i) => `${i.title}\n${i.text}`.toLowerCase());
  }
  search(text: string, entities: readonly string[], limit: number): number[] {
    const words = [...termsOf(text), ...entities.map((e) => e.toLowerCase()).filter((e) => e.length > 1)];
    if (words.length === 0) return [];
    const hits: { i: number; n: number }[] = [];
    for (let i = 0; i < this.lowered.length; i++) {
      const t = this.lowered[i]!;
      let n = 0;
      for (const w of words) if (t.includes(w)) n++;
      if (n > 0) hits.push({ i, n });
    }
    hits.sort((a, b) => b.n - a.n || this.items[b.i]!.time - this.items[a.i]!.time);
    return hits.slice(0, limit).map((h) => h.i);
  }
}

/** A first-party connector over a corpus source: its items verbatim, a term search, a newest-first listing. */
export class FirstPartySource implements Source {
  readonly kind = "gen";
  readonly id: string;
  readonly description: string;
  readonly fetchesById = true;
  readonly calls = { search: 0, list: 0 };
  private readonly items: ContextItem[];
  private readonly index: TermIndex;
  private readonly byRef: Map<string, ContextItem>;

  constructor(source: CorpusSource) {
    this.id = source.id;
    this.description = source.description;
    this.items = [...source.items].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    this.index = new TermIndex(this.items.map((i) => ({ title: i.title, text: i.text, time: i.updatedAt ?? 0 })));
    this.byRef = new Map(this.items.map((i) => [i.ref, i]));
    if (source.listsByTime) Object.defineProperty(this, "listsByTime", { value: true });
  }

  async search(query: SearchQuery): Promise<ContextItem[]> {
    this.calls.search++;
    return this.index.search(query.text, query.entities, query.limit).map((i) => this.items[i]!);
  }

  async fetch(ref: string): Promise<ContextItem | null> {
    return this.byRef.get(ref) ?? null;
  }

  async list(_scope: Scope, cursor: string | undefined, limit: number): Promise<ListPage> {
    this.calls.list++;
    const at = Math.max(0, Number(cursor ?? 0) || 0);
    const items = this.items.slice(at, at + limit);
    return { items, next: at + limit < this.items.length ? String(at + limit) : null };
  }
}

/** A platform's own JSON row for an item, as its MCP server would return it; the loader writes it in `meta.row`. */
export function rowOf(item: ContextItem): Record<string, unknown> {
  if (item.meta?.row) return JSON.parse(item.meta.row) as Record<string, unknown>;
  // A mail item served by an unfamiliar mail server: the message as such servers commonly return it.
  const m = item.meta ?? {};
  return {
    id: item.ref,
    subject: item.title,
    ...(m.from ? { from: m.from } : {}),
    ...(m.to ? { to: m.to } : {}),
    ...(m.cc ? { cc: m.cc } : {}),
    ...(item.updatedAt ? { date: new Date(item.updatedAt).toISOString() } : {}),
    body: item.text.replace(/\n+From: [\s\S]*$/, ""),
  };
}

/** What an unfamiliar MCP server calls a source kind's items in its tool names. */
function nounOf(kind: SourceKind): string {
  if (kind === "issues") return "issues";
  if (kind === "chat") return "messages";
  return "posts";
}

/**
 * An unfamiliar MCP server over a corpus source: a read-only search tool and a cursor-paged list tool returning the
 * platform's own rows, connected through `McpSource` in discovery mode — Eden is told nothing about the server.
 */
export function mcpSource(source: CorpusSource): McpSource {
  const items = [...source.items].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const rows = items.map(rowOf);
  const index = new TermIndex(items.map((i) => ({ title: i.title, text: i.text, time: i.updatedAt ?? 0 })));
  const noun = nounOf(source.kind);
  const make = () => {
    const server = new McpServer({ name: `${source.kind}-server`, version: "1.0.0" });
    const ro = { annotations: { readOnlyHint: true } };
    server.registerTool(
      `search_${noun}`,
      {
        description: `Search ${noun} by keywords.`,
        inputSchema: { query: z.string(), limit: z.number().optional() },
        ...ro,
      },
      async ({ query, limit }) => ({
        content: [
          { type: "text", text: JSON.stringify({ results: index.search(query, [], limit ?? 20).map((i) => rows[i]) }) },
        ],
      }),
    );
    server.registerTool(
      `list_${noun}`,
      {
        description: `List ${noun}, newest first.`,
        inputSchema: { cursor: z.string().optional(), limit: z.number().optional() },
        ...ro,
      },
      async ({ cursor, limit }) => {
        const n = limit ?? 50;
        const at = Math.max(0, Number(cursor ?? 0) || 0);
        const page = rows.slice(at, at + n);
        const next = at + n < rows.length ? { nextCursor: String(at + n) } : {};
        return { content: [{ type: "text", text: JSON.stringify({ results: page, ...next }) }] };
      },
    );
    return server;
  };
  return new McpSource({
    id: source.id,
    description: source.description,
    transport: () => {
      const [client, side] = InMemoryTransport.createLinkedPair();
      void make().connect(side);
      return client;
    },
  });
}

export type Serve = "first-party" | "mcp";

/** How each source kind is served by default: the kinds Eden ships connectors for, and MCP for every other. */
export const defaultServe = (s: CorpusSource): Serve =>
  s.kind === "mail" || s.kind === "calendar" ? "first-party" : "mcp";

export interface Harness {
  scope: Scope;
  ask(question: string, maxItems?: number): Promise<AskResponse>;
  /** The copy's size per source after the sync ran. */
  copy: Record<string, number>;
  /** Lab probes only: the partner and its cache, to read a lookup's stages. */
  partner: ContextPartner;
  cache: ItemCache;
  /** The harness's simulated clock. */
  now(): number;
  close(): Promise<void>;
}

/**
 * Builds the local partner over a corpus and runs its background sync until the copy stops growing (`ticks` at most,
 * a simulated minute each): a user who has had Eden running for a while. `fresh` stops at the first warm copy instead.
 */
/** The simulated time between two questions. */
const ASK_GAP_MS = 60_000;

/** The dense lane's embedder the options name: an in-process table, an endpoint, or none. */
function embedderOf(options: {
  embed?: { baseUrl: string; model: string };
  staticEmbed?: string;
}): Embedder | undefined {
  // `EDEN_EMBED_QUERY_PREFIX` (D2365): the encoder's query instruction, as eden-local reads it.
  const queryPrefix = process.env.EDEN_EMBED_QUERY_PREFIX;
  const prefix = queryPrefix ? { queryPrefix } : {};
  // `onnx:DIR` loads ONNX Runtime from `EDEN_ORT_MODULE` when set (the lab installs it outside the repo).
  if (options.staticEmbed?.startsWith("onnx:"))
    return new OnnxEmbedder({
      dir: options.staticEmbed.slice("onnx:".length),
      ...(process.env.EDEN_ORT_MODULE ? { runtime: process.env.EDEN_ORT_MODULE } : {}),
      ...prefix,
    });
  if (options.staticEmbed) return new StaticEmbedder({ dir: options.staticEmbed.replace(/^static:/, "") });
  return options.embed ? new LocalEmbedder({ ...options.embed, ...prefix }) : undefined;
}

/**
 * The cross-encoder for `askRerank` (D2366): `EDEN_RERANK_ONNX` loads one in process, as eden-local does; the lab's
 * `EDEN_RERANK_URL` posts `{query, documents}` to a scoring endpoint answering `{scores}` instead.
 */
function crossEncoderOf(): CrossEncoder | undefined {
  const dir = process.env.EDEN_RERANK_ONNX;
  if (dir)
    return new OnnxCrossEncoder({
      dir,
      ...(process.env.EDEN_ORT_MODULE ? { runtime: process.env.EDEN_ORT_MODULE } : {}),
    });
  const url = process.env.EDEN_RERANK_URL;
  if (!url) return undefined;
  return {
    id: `http-ce:${url}`,
    async score(query, documents) {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query, documents }),
      });
      if (!res.ok) throw new Error(`rerank ${res.status}`);
      return ((await res.json()) as { scores: number[] }).scores;
    },
  };
}

/** The partner's `crossEncoder` dependency, when one is configured. */
function rerankDeps(): { crossEncoder?: CrossEncoder } {
  const crossEncoder = crossEncoderOf();
  return crossEncoder ? { crossEncoder } : {};
}

/** The dense lane over that embedder, holding `denseWindow` items per user when set. */
function denseOf(options: Parameters<typeof embedderOf>[0] & { denseWindow?: number }): SemanticIndex | undefined {
  const embedder = embedderOf(options);
  if (!embedder) return undefined;
  return new SemanticIndex(embedder, options.denseWindow ? { maxItemsPerUser: options.denseWindow } : {});
}

export async function openHarness(
  corpus: Corpus,
  options: {
    serve?: (s: CorpusSource) => Serve;
    ticks?: number;
    fresh?: boolean;
    config?: Record<string, unknown>;
    /** An OpenAI-compatible embeddings endpoint: the dense lane eden-local wires when `EDEN_EMBED_MODEL` is set. */
    embed?: { baseUrl: string; model: string };
    /** A model2vec directory: the in-process static embedder (D2361) in place of an endpoint. */
    staticEmbed?: string;
    /** Items per user the dense lane holds (the semantic index's own default when unset). */
    denseWindow?: number;
  } = {},
): Promise<Harness> {
  const serve = options.serve ?? defaultServe;
  const sources: Source[] = corpus.sources.map((s) => (serve(s) === "mcp" ? mcpSource(s) : new FirstPartySource(s)));
  const clock = { at: corpus.now };
  const now = () => clock.at;
  const semantic = denseOf(options);
  // A copy cap past the cache's own synced limit raises that limit with it, as a deployment that sets one must.
  const syncMax = Number(options.config?.syncMaxItems ?? 0);
  const cache = new ItemCache(syncMax > 5_000 ? { maxSyncedPerUser: syncMax } : {});
  const partner = new ContextPartner({
    sources: async () => sources,
    sourceMap: new SourceMap(":memory:"),
    cache,
    budget: new Budget(),
    model: null,
    // Local mode's own default (main.ts: `{ compactAsk: true }` when no EDEN_ENGINE_CONFIG is set, D2310).
    config: { compactAsk: true, ...options.config },
    now,
    ...(semantic ? { semantic } : {}),
    ...rerankDeps(),
  });
  const scope: Scope = { tenantId: "gen", userId: corpus.id };
  await partner.observe({ ...scope, sessionId: "gen-start", at: now(), kind: "session_start", agent: "gen" });
  const sync = partner.sync!;
  await settle(sync, scope, clock, options);
  // Every synced item embedded before the first question, as on a copy that has had time to settle.
  await semantic?.idle(scope);
  const progress = sync.progress()[0];
  const copy = Object.fromEntries(Object.entries(progress?.sources ?? {}).map(([k, v]) => [k, v.items]));
  let n = 0;
  return {
    scope,
    copy,
    partner,
    cache,
    now,
    // Each question a simulated minute after the last, the sync ticking as eden-local's timer does: asked at one
    // frozen instant, eighty questions drained the per-minute source-call budget (`syncCallsPerMin`) that real time
    // refills, and every live search after the first few answered "limited".
    ask: async (question, maxItems) => {
      clock.at += ASK_GAP_MS;
      await sync.tick();
      return partner.ask({ ...scope, sessionId: `gen-${n++}`, question, ...(maxItems ? { maxItems } : {}) });
    },
    close: async () => {
      partner.stopSync();
      for (const s of sources) await s.close?.();
    },
  };
}

/**
 * Ticks the sync a simulated minute at a time (`ticks` at most) until the copy is warm and has not grown for 30 ticks
 * running, or, `fresh`, until it is first warm.
 */
async function settle(
  sync: NonNullable<ContextPartner["sync"]>,
  scope: Scope,
  clock: { at: number },
  options: { ticks?: number; fresh?: boolean },
): Promise<void> {
  const size = () => sync.progress().find((p) => p.items >= 0)?.items ?? 0;
  const max = options.ticks ?? 4000;
  let still = 0;
  let last = -1;
  for (let t = 0; t < max; t++) {
    clock.at += 60_000;
    const made = await sync.tick();
    if (options.fresh && sync.warm(scope)) break;
    const n = size();
    still = n === last && made === 0 ? still + 1 : 0;
    last = n;
    if (sync.warm(scope) && still >= 30) break;
  }
}
