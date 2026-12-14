/**
 * A source backed by an MCP server's read tools: the way the partner reaches every connector the customer's agent
 * already has (mail, calendar, docs, CRM, a memory product). One instance per user and server.
 *
 * Read-only, as far as a client can check: the partner only ever calls the configured search tool and, when one is
 * configured, one fetch tool (read one record by its id), and each only if the server declares it
 * `readOnlyHint: true` or the operator lists it in `trustedReadTools` after checking it by hand (D7, D35). The MCP
 * spec says annotations are untrusted, so a server that lies passes this check: connect only servers the operator
 * trusts (D7). A failed connect is retried after RETRY_AFTER_MS, not on every lookup.
 */
import { createHash } from "node:crypto";
import { McpClient, type Tool, type Transport } from "./mcp";
import { itemId, type ContextItem, type Scope } from "@eden/protocol";
import {
  buildArgs,
  buildFetchArgs,
  buildListArgs,
  fetchUsable,
  listUsable,
  mapFetchArgs,
  mapListArgs,
  mapSearchArgs,
  MAX_CURSOR_CHARS,
  usable,
  type ArgMapping,
  type FetchMapping,
  type ListMapping,
  type ToolSchema,
} from "./schema-args";
import { untilAborted } from "./abort";
import { FetchErrorResult, type ListPage, type SearchQuery, type Source } from "./source";

export interface McpSourceOptions {
  id: string;
  description: string;
  /** The integrator forwards this source's change notifications (`Source.notifies`; the engine's `syncPush`). */
  notifies?: boolean;
  /**
   * `Source.callPriced`: true billed per call, false first-party or flat-rate, absent unknown (counted as priced, so
   * the engine's freshness floor skips it, D1133).
   */
  callPriced?: boolean;
  /** Builds the transport for this user's connection (stdio for local servers, streamable HTTP for remote ones). */
  transport: () => Transport;
  /**
   * The read tool to search with, and how a query becomes its arguments: an `args` function, or (without one) a
   * mapping read from the tool's input schema at connect (`schema-args.ts`), with `fixed` values the operator sets
   * (a collection, a channel) sent on every call.
   */
  /**
   * Without `searchTool` the source discovers its tools itself (A4): every read tool's schema is tried as a
   * search, a list and a fetch, and whatever maps is wired — a connector with only a list tool still syncs,
   * one with only a get still fetches, and a source with no mappable read connects cleanly and answers empty.
   */
  searchTool?: {
    name: string;
    args?: (query: SearchQuery) => Record<string, unknown>;
    fixed?: Record<string, unknown>;
  };
  /**
   * The read tool that returns one record by its id, for refreshing a cached item (`fetch`), if the server has one:
   * an `args` function, or a mapping read from its input schema, with `fixed` values as for search. Without it,
   * `fetch` returns null and cached items are refreshed only by searches that return them again.
   */
  fetchTool?: {
    name: string;
    args?: (ref: string) => Record<string, unknown>;
    fixed?: Record<string, unknown>;
  };
  /**
   * The read tool that lists the user's records most recently updated first, page by page, for a background sync
   * (`list`, D57), if the server has one: an `args` function, or a mapping read from its input schema (its cursor and
   * page-size arguments), with `fixed` values as for search. It passes the same read-only check as the search tool,
   * and one that fails it fails the connect. Without it, the source is not synced and is searched live.
   */
  listTool?: {
    name: string;
    args?: (cursor: string | undefined, limit: number) => Record<string, unknown>;
    fixed?: Record<string, unknown>;
  };
  /** Tools the server does not annotate read-only but an operator has verified are. */
  trustedReadTools?: string[];
  /** A connection that closes sooner than this after connecting delays the next connect (default 5 s). */
  quickCloseMs?: number;
}

export class ReadOnlyViolation extends Error {}

/** The search tool's schema could not be mapped to a call: no query argument, or a required one with no value. */
export class ArgumentMappingError extends Error {}

const RETRY_AFTER_MS = 30_000;
/** A connection that closes sooner than this after connecting waits `RETRY_AFTER_MS` before the next connect. */
const QUICK_CLOSE_MS = 5_000;
/** Pages of `tools/list` read at most: a server that keeps returning cursors cannot hold a connect forever. */
const MAX_TOOL_PAGES = 20;

/** Tools read across `tools/list` pages at most: past it the listing stops (each reply is capped at 4 MiB too). */
const MAX_TOOLS_SEEN = 10_000;

/**
 * The first tool of each name, across `tools/list` pages. With `wanted`, only those names are kept and the listing
 * stops once all are found; without it every tool is kept for discovery mode. Either way it stops on a cursor seen
 * before, after `MAX_TOOL_PAGES` pages or `MAX_TOOLS_SEEN` tools (a server that pages descriptions without end held
 * ~760 MB a connect when every tool was). A wanted name not found is then "server has no tool", as before; the
 * read-only check runs on what is kept, unchanged (D7).
 */
async function listTools(client: McpClient, wanted?: ReadonlySet<string>): Promise<Tool[]> {
  const found = new Map<string, Tool>();
  const cursors = new Set<string>();
  let seen = 0;
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const res = await client.listTools(cursor ? { cursor } : undefined);
    for (const t of res.tools) {
      if ((wanted === undefined || wanted.has(t.name)) && !found.has(t.name)) found.set(t.name, t);
    }
    seen += res.tools.length;
    cursor = res.nextCursor;
    if (
      !cursor ||
      (wanted !== undefined && found.size === wanted.size) ||
      seen >= MAX_TOOLS_SEEN ||
      cursors.has(cursor)
    )
      break;
    cursors.add(cursor);
  }
  return [...found.values()];
}

export class McpSource implements Source {
  readonly kind = "mcp";
  readonly id: string;
  readonly description: string;
  private client: McpClient | null = null;
  private connecting: Promise<McpClient> | null = null;
  /** After a failed connect, no retry until this time: a broken server must not cost a reconnect per lookup. */
  private retryAt = 0;
  private lastError: unknown = null;
  private mapping: ArgMapping | null = null;
  private fetchMapping: FetchMapping | null = null;
  private listMapping: ListMapping | null = null;
  /** `list`, when a list tool is configured or discovery may find one; a source without any stays un-synced. */
  readonly list?: Source["list"];
  readonly notifies: boolean;
  readonly callPriced: boolean | undefined;
  /** Resolved at connect in discovery mode: the tool names each role settled on, when not configured. */
  private searchName: string | null = null;
  private fetchName: string | null = null;
  private listName: string | null = null;
  /** A get tool is wired (`fetchTool`, or discovered): without one `fetch` answers null to every ref (D356). */
  get fetchesById(): boolean {
    return this.options.fetchTool !== undefined || this.fetchName !== null;
  }

  constructor(private readonly options: McpSourceOptions) {
    this.id = options.id;
    this.description = options.description;
    this.notifies = options.notifies === true;
    this.callPriced = options.callPriced;
    if (options.listTool || !options.searchTool) {
      this.list = (scope, cursor, limit, signal) => this.listPage(scope, cursor, limit, signal);
    }
  }

  /**
   * `connect`, given up when `signal` aborts: `connect` and `tools/list` are sent with no signal and wait up to the
   * client's 60 s request timeout (the SDK's, kept by D1704), so a server that never answers held a listing or
   * re-read past the lookup's deadline (audit A5). The connect itself goes on, shared by the next call.
   */
  private connectFor(signal?: AbortSignal): Promise<McpClient> {
    return signal ? untilAborted(this.connect(), signal) : this.connect();
  }

  /**
   * Discovery (A4): with no `searchTool` configured, pick the source's tools from the server's own
   * schemas. Read-only tools only (declared or `trustedReadTools`), tried in a stable order: the
   * first whose schema maps as a search is the search tool; of the rest, the first that maps as a
   * listing is the list tool and the first that maps as a fetch is the fetch tool. A server with
   * none of them connects cleanly — its searches answer empty, its list errors are a failed sync.
   */
  private discover(tools: Tool[]): void {
    const reads = tools.filter(
      (t) => t.annotations?.readOnlyHint === true || (this.options.trustedReadTools?.includes(t.name) ?? false),
    );
    const schema = (t: Tool) => t.inputSchema as ToolSchema;
    const searchFirst = (a: Tool, b: Tool) =>
      Number(/search|query|find|lookup|retrieve/i.test(b.name)) -
      Number(/search|query|find|lookup|retrieve/i.test(a.name));
    for (const t of [...reads].sort(searchFirst)) {
      if (!this.searchName && usable(mapSearchArgs(schema(t)))) this.searchName = t.name;
    }
    // List and fetch candidates are name-ranked too: an unrelated no-arg read tool (get_status) would otherwise
    // claim the list role just for being declared first (a connector discovery review finding).
    const listFirst = (a: Tool, b: Tool) =>
      Number(/list|all|feed|browse|inbox|recent|timeline|history|entries|updates|collection/i.test(b.name)) -
      Number(/list|all|feed|browse|inbox|recent|timeline|history|entries|updates|collection/i.test(a.name));
    const rest = reads.filter((t) => t.name !== this.searchName);
    for (const t of [...rest].sort(listFirst)) {
      if (listUsable(mapListArgs(schema(t)))) {
        this.listName = t.name;
        break;
      }
    }
    const fetchFirst = (a: Tool, b: Tool) =>
      Number(/get|fetch|read|download|open|show|view|load|detail|lookup/i.test(b.name)) -
      Number(/get|fetch|read|download|open|show|view|load|detail|lookup/i.test(a.name));
    for (const t of rest.filter((t) => t.name !== this.listName).sort(fetchFirst)) {
      if (fetchUsable(mapFetchArgs(schema(t)))) {
        this.fetchName = t.name;
        break;
      }
    }

    if (!this.searchName && !this.listName && !this.fetchName) {
      this.lastError = new ArgumentMappingError(`${this.id}: no read tool's schema maps to search, list or fetch`);
    }
  }

  private async connect(): Promise<McpClient> {
    if (this.client) return this.client;
    if (Date.now() < this.retryAt) throw this.lastError;
    this.connecting ??= (async () => {
      const client = new McpClient({ name: "eden-partner", version: "0.0.0" });
      try {
        await client.connect(this.options.transport());
        const o = this.options;
        const wanted = new Set(
          [o.searchTool?.name, o.fetchTool?.name, o.listTool?.name].filter((n) => n !== undefined),
        );
        const tools = o.searchTool ? await listTools(client, wanted) : await listTools(client);
        // Discovery (A4): no search tool configured — try every read tool's schema as a search, a
        // list and a fetch. A configured fetchTool/listTool keeps its name and is not re-picked.
        if (!o.searchTool) this.discover(tools);
        const searchName = o.searchTool?.name ?? this.searchName;
        const tool = searchName ? this.readTool(tools, searchName) : null;
        if (tool && !o.searchTool?.args) {
          const m = mapSearchArgs(tool.inputSchema as ToolSchema, o.searchTool?.fixed);
          if (!usable(m)) {
            const why = m.text ? `required arguments with no value: ${m.missing.join(", ")}` : "no query argument";
            if (o.searchTool) throw this.cannotCall("search", tool.name, why);
            this.searchName = null;
          } else {
            this.mapping = m;
          }
        }
        // A fetch tool is checked like the search tool, and a bad one fails the connect: an operator who configured
        // one expects refreshes, and a source that silently never refreshes would hide the mistake.
        const fetchTool = this.options.fetchTool;
        const fetchName = fetchTool?.name ?? this.fetchName;
        if (fetchName) {
          const t = this.readTool(tools, fetchName);
          if (!fetchTool?.args) {
            const m = mapFetchArgs(t.inputSchema as ToolSchema, fetchTool?.fixed);
            if (!fetchUsable(m)) {
              const why = m.ref ? `required arguments with no value: ${m.missing.join(", ")}` : "no id argument";
              if (fetchTool) throw this.cannotCall("fetch", t.name, why);
              this.fetchName = null;
            } else {
              this.fetchMapping = m;
            }
          }
        }
        // A list tool likewise: read-only or trusted, and mappable, or the connect fails and no tool is called.
        const listTool = this.options.listTool;
        const listName = listTool?.name ?? this.listName;
        if (listName) {
          const t = this.readTool(tools, listName);
          if (!listTool?.args) {
            const m = mapListArgs(t.inputSchema as ToolSchema, listTool?.fixed);
            if (!listUsable(m)) {
              if (listTool)
                throw this.cannotCall("list", t.name, `required arguments with no value: ${m.missing.join(", ")}`);
              this.listName = null;
            } else {
              this.listMapping = m;
            }
          }
        }
        // A dropped connection (a stdio server that exited, an expired HTTP session) clears the client, so the next
        // call connects again instead of failing with "Not connected" for the life of this source.
        const connectedAt = Date.now();
        client.onclose = () => {
          if (this.client !== client) return;
          this.client = null;
          // A server that dies right after connecting (crashing on every call) must not cost a process per lookup.
          if (Date.now() - connectedAt < (this.options.quickCloseMs ?? QUICK_CLOSE_MS)) {
            this.lastError = new Error(`${this.id}: connection closed ${Date.now() - connectedAt} ms after connecting`);
            this.retryAt = Date.now() + RETRY_AFTER_MS;
          }
        };
        this.client = client;
        return client;
      } catch (e) {
        // Close on every failure, or a stdio server process leaks per attempt.
        await client.close().catch(() => {});
        this.lastError = e;
        this.retryAt = Date.now() + RETRY_AFTER_MS;
        throw e;
      }
    })();
    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  /**
   * Lists by time when its search tool takes an event's range (`start`/`end`, `timeMin`/`timeMax`): a calendar. A mail
   * tool's `since`/`before` does not count (D44). Read at connect: false until then.
   */
  get listsByTime(): boolean {
    return this.mapping?.window?.events === true;
  }

  async search(query: SearchQuery, signal: AbortSignal): Promise<ContextItem[]> {
    const client = await this.connectFor(signal);
    const name = this.options.searchTool?.name ?? this.searchName;
    // A connector with no search-mappable tool (a list-only server) is a valid source: searched live,
    // it simply finds nothing — its items still arrive through sync.
    if (!name) return [];
    const result = await client.callTool(
      {
        name,
        arguments: this.options.searchTool?.args
          ? this.options.searchTool.args(query)
          : buildArgs(this.mapping!, query.text, query.limit, Date.now(), query.window),
      },
      { signal },
    );
    if (result.isError) return [];
    return toItems(this.id, result.content, query.limit, result.structuredContent);
  }

  /** The argument-mapping failure of a configured read tool, named by the operator-facing setting. */
  private cannotCall(kind: "search" | "fetch" | "list", tool: string, why: string): ArgumentMappingError {
    return new ArgumentMappingError(`${this.id}: cannot call ${tool}: ${why}; set ${kind}Tool.fixed or args`);
  }

  /** The named tool, if the server has it and it is read-only (declared, or trusted by the operator). */
  private readTool(tools: Tool[], name: string): Tool {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`${this.id}: server has no tool ${name}`);
    const trusted = this.options.trustedReadTools?.includes(tool.name) ?? false;
    if (tool.annotations?.readOnlyHint !== true && !trusted) {
      throw new ReadOnlyViolation(`${this.id}: ${tool.name} is not declared read-only and is not trusted`);
    }
    return tool;
  }

  /**
   * The current version of one item, by its ref, through the fetch tool; null when there is none, the server has no
   * such record, or the ref is Eden's own content hash (a row with no id of its own cannot be asked for again). Only
   * a returned row whose own id is the ref counts: prose ("No note found"), another record, or a row with no id is
   * null, never stored under the ref. The result is not redacted: whoever holds it runs it through the gate (D10).
   */
  async fetch(ref: string, _scope: Scope, signal?: AbortSignal): Promise<ContextItem | null> {
    const fetchTool = this.options.fetchTool;
    const fetchName = fetchTool?.name ?? this.fetchName;
    if (!fetchName || ref.startsWith(CONTENT_REF)) return null;
    const client = await this.connectFor(signal);
    const args = fetchTool?.args ? fetchTool.args(ref) : buildFetchArgs(this.fetchMapping!, ref);
    if (!args) return null;
    const result = await client.callTool({ name: fetchName, arguments: args }, { signal });
    // An error result says nothing about the record, and may pass: thrown, so it is never held as the item's state.
    if (result.isError) throw new FetchErrorResult(`${this.id}: ${fetchName} returned an error`);
    // The record itself first: a reply that is one object with this id wins over the rows it holds (Gmail's
    // get_thread is `{id, messages: [...]}`, whose rows carry message ids, never the thread's; D294).
    const json = blockJson(result.content);
    // Matched by the same ref rule rowItem derives: a row keyed only by an id-like name (blob_id) resolves
    // by that key, not just the fixed ID_KEYS.
    const row =
      topObjects(result.content, result.structuredContent, json).find((r) => rowRef(r) === ref) ??
      jsonRows(result.content, result.structuredContent, json).find((r) => rowRef(r) === ref);
    return row ? rowItem(this.id, row) : null;
  }

  /**
   * One page of the user's records through the list tool, most recently updated first (D57), and the cursor of the
   * next. The next cursor is the server's (`nextCursor`, `nextPageToken`, Slack's `response_metadata.next_cursor`
   * and the like) or, for a tool that pages by offset, this one plus the rows returned while a page comes back full.
   * An error result throws, so a sync never reads a failed page as an empty listing (which would drop every item).
   * A page that is not offset-paged may hold more than `limit` items (the server's whole page). Items are not
   * redacted here: whoever holds them runs them through the gate (D10).
   */
  private async listPage(_scope: Scope, cursor: string | undefined, limit: number, signal: AbortSignal) {
    const client = await this.connectFor(signal);
    const listTool = this.options.listTool;
    const listName = listTool?.name ?? this.listName;
    if (!listName) throw new Error(`${this.id}: server has no list-mappable tool`);
    const args = listTool?.args ? listTool.args(cursor, limit) : buildListArgs(this.listMapping!, cursor, limit);
    const result = await client.callTool({ name: listName, arguments: args }, { signal });
    if (result.isError) throw new Error(`${this.id}: ${listName} returned an error`);
    // Only an offset page may be cut to `limit`: Eden's next offset counts the rows it returns. A server's own token
    // points past the whole page it sent, so rows cut from a token page (a tool with no page-size argument, or an
    // operator's `args` that ignores `limit`) would never be listed; the page is kept whole, up to `MAX_LIST_ROWS`.
    const offset = !listTool?.args && this.listMapping?.cursor?.kind === "offset";
    const keep = offset ? limit : Math.max(limit, MAX_LIST_ROWS);
    const json = blockJson(result.content);
    const items = toItems(this.id, result.content, keep, result.structuredContent, json);
    const page: ListPage = { items, next: null };
    if (offset) {
      const at = cursor === undefined ? 0 : Number(cursor);
      page.next = items.length >= limit && Number.isSafeInteger(at) ? String(at + items.length) : null;
    } else if (listTool?.args || this.listMapping?.cursor) {
      page.next = nextCursorOf(result.content, result.structuredContent, json);
    }
    return page;
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = null; // first, so `onclose` sees a deliberate close and sets no reconnect backoff
    await client?.close();
  }
}

/**
 * Most rows Eden keeps from one page of a server-paged (token) listing that returns more than it was asked for. Rows
 * past it are lost, so it is set well above any page a list tool returns (Gmail's largest is 500).
 */
export const MAX_LIST_ROWS = 1_000;

type Block = { type: string; text?: string };
type Row = Record<string, unknown>;

/** Keys under which servers put the next page's cursor, best first. */
const NEXT_KEYS = [
  "nextCursor",
  "next_cursor",
  "nextPageToken",
  "next_page_token",
  "nextToken",
  "next_token",
  "continuation",
  "continuationToken",
  "endCursor",
  "cursor",
];
/** Objects a cursor may sit in (`response_metadata` is Slack's, `pageInfo` GraphQL's). */
const CURSOR_HOLDERS = ["response_metadata", "pagination", "paging", "meta", "page_info", "pageInfo"];

/**
 * The next page's cursor in a list tool's result, or null when there is none (the last page). Read from the
 * structured content, else from the first text block that holds a JSON object: a known key at the top level or in
 * one known holder object, a non-empty string of at most `MAX_CURSOR_CHARS` (or a finite number). A result that says
 * `has_more: false` (`hasMore`, GraphQL's `hasNextPage`) has no next page whatever cursor it echoes. A fixed number of
 * key lookups: the rows are never scanned.
 */
export function nextCursorOf(
  content: unknown,
  structured?: unknown,
  json: BlockJson = blockJson(content),
): string | null {
  let o: unknown = structured;
  if (!isObject(o)) {
    const blocks = Array.isArray(content) ? (content as Block[]) : [];
    const index = blocks.findIndex(
      (b) => b.type === "text" && typeof b.text === "string" && b.text.trimStart()[0] === "{",
    );
    o = index >= 0 ? json(index) : undefined;
  }
  if (!isObject(o)) return null;
  const pick = (x: Row): string | null => {
    if (x.has_more === false || x.hasMore === false || x.hasNextPage === false) return null;
    for (const k of NEXT_KEYS) {
      const v = x[k];
      if (typeof v === "string" && v.length > 0 && v.length <= MAX_CURSOR_CHARS) return v;
      if (typeof v === "number" && Number.isFinite(v)) return String(v);
    }
    return null;
  };
  if (o.has_more === false || o.hasMore === false || o.hasNextPage === false) return null;
  const top = pick(o);
  if (top !== null) return top;
  for (const h of CURSOR_HOLDERS) {
    const holder = o[h];
    if (!isObject(holder)) continue;
    if (holder.has_more === false || holder.hasMore === false || holder.hasNextPage === false) return null;
    const got = pick(holder);
    if (got !== null) return got;
  }
  return null;
}

/**
 * Turns a tool result into items. Rows come from the result's `structuredContent` when it has them, else from each
 * text block that holds JSON (the whole block, or after one prose line ending in a colon, as in "Search results for
 * 'x':"); any other text block is one item. JSON that holds an empty result list is no items.
 *
 * An item's ref is the row's own id when it has one. Otherwise it is a hash of the row's identifying content (title
 * and full text, never scores or per-query excerpts), never its position: the partner's cache, ledger and dedup key
 * items by id, so a positional ref (the n-th row of every lookup) made different items from different lookups
 * overwrite each other (docs/research/connector-lab.md, finding 5).
 */
export function toItems(
  sourceId: string,
  content: unknown,
  limit: number,
  structured?: unknown,
  json: BlockJson = blockJson(content),
): ContextItem[] {
  const out: ContextItem[] = [];
  const fromStructured = structured === undefined ? null : rowsOf(structured, 0);
  // Only the rows kept are mapped: a row with no id is hashed and stringified, ~2 µs each, so a 100,000-row reply
  // cost ~200 ms for a search keeping 10.
  if (fromStructured) return fromStructured.slice(0, limit).map((row) => rowItem(sourceId, row));
  const blocks = Array.isArray(content) ? (content as Block[]) : [];
  for (const [index, block] of blocks.entries()) {
    if (out.length >= limit) break;
    if (block.type !== "text" || !block.text) continue;
    const parsed = json(index);
    if (parsed === undefined) {
      const ref = contentRef(block.text);
      out.push({ id: itemId(sourceId, ref), sourceId, ref, title: "", text: block.text });
      continue;
    }
    // JSON with no rows in it (`[]`, `{"totalFound": 0, "messages": []}`, `{}`) is an empty result.
    for (const row of rowsOf(parsed, 0) ?? []) {
      if (out.length >= limit) break;
      out.push(rowItem(sourceId, row));
    }
  }
  return out.slice(0, limit);
}

/**
 * The JSON objects of a tool result that may be a fetched record itself, not its rows: the top-level object of its
 * `structuredContent` and of each text block, each followed by the objects its container keys hold (an envelope's
 * `{data: {...}}`, to `rowsOf`'s depth). The text blocks are read even beside a structuredContent, as `jsonRows` falls
 * back to them: a server may put the record in its text and something else there (FastMCP's `{result: "<text>"}`).
 */
function topObjects(content: unknown, structured?: unknown, json: BlockJson = blockJson(content)): Row[] {
  const out: Row[] = [];
  const add = (o: unknown, depth: number): void => {
    if (depth > 3 || !isObject(o)) return;
    out.push(o);
    for (const k of CONTAINER_KEYS) add(o[k], depth + 1);
  };
  add(structured, 0);
  const blocks = Array.isArray(content) ? (content as Block[]) : [];
  for (const [index, b] of blocks.entries()) if (b.type === "text" && b.text) add(json(index), 0);
  return out;
}

/** The rows of a tool result: its `structuredContent`, else every text block that holds JSON. Prose is no row. */
function jsonRows(content: unknown, structured?: unknown, json: BlockJson = blockJson(content)): Row[] {
  const fromStructured = structured === undefined ? null : rowsOf(structured, 0);
  if (fromStructured) return fromStructured;
  const blocks = Array.isArray(content) ? (content as Block[]) : [];
  return blocks.flatMap((b, index) => {
    const parsed = b.type === "text" && b.text ? json(index) : undefined;
    return parsed === undefined ? [] : (rowsOf(parsed, 0) ?? []);
  });
}

/** Fields that identify a row, most specific first. Not `name` or `title`: two contacts can share a name. */
const ID_KEYS = [
  "id",
  "ref",
  "uid",
  "uuid",
  "key",
  "_id",
  "permalink",
  "messageId",
  "message_id",
  "path",
  "file_path",
  "filePath",
  "uri",
  "url",
  "html_url",
  "link",
];
const TITLE_KEYS = ["title", "subject", "name", "summary", "filename"];
const TEXT_KEYS = ["text", "content", "body", "snippet", "excerpt", "description", "document", "observations"];
const URL_KEYS = ["url", "html_url", "link", "uri"];
/** Keys under which servers put their list of results, tried before any other array of objects. */
const CONTAINER_KEYS = [
  "results",
  "hits",
  "items",
  "data",
  "messages",
  "entities",
  "documents",
  "records",
  "issues",
  "notes",
  "events",
  "matches",
  "value",
  "result",
];

/** Fields that change from one query to the next for the same row: left out of a content-hash ref. */
const VOLATILE = /^(_.*|score|rank|distance|distances|relevance|similarity|highlights?|matches|snippet|excerpt|ex)$/i;

/** A row key ending in an id (`doc_id`, `messageID`, `externalId`): the ref when it is the only one. */
const ID_LIKE = /(^|_)(id|ID)$|[a-z0-9](Id|ID)$/;

/** A row's ref as rowItem derives it, or undefined when only a content hash could name it. */
function rowRef(row: Row): string | undefined {
  const idLike = Object.keys(row).filter((k) => ID_LIKE.test(k) && str(row[k]));
  return first(row, ID_KEYS) ?? (idLike.length === 1 ? str(row[idLike[0]!]) : undefined);
}

function rowItem(sourceId: string, row: Row): ContextItem {
  // A listed ref is kept whole however long: fetch calls the connector with it, and a clamped copy
  // (checkSourceItems bounds pushed ones) would resolve no record.
  const ref = rowRef(row) ?? contentRef(identity(row));
  const url = URL_KEYS.map((k) => str(row[k])).find((u) => u && /^https?:\/\//.test(u));
  const meta = structureOf(row);
  const updatedAt = timeOf(row);
  return {
    id: itemId(sourceId, ref),
    sourceId,
    ref,
    title: first(row, TITLE_KEYS) ?? "",
    text: first(row, TEXT_KEYS) ?? JSON.stringify(row),
    url,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(meta ? { meta } : {}),
  };
}

/**
 * A key that names a timestamp, by the shape APIs name them rather than by any one API (D2352): `created_at`,
 * `updatedAt`, `creation_date`, `last_activity_date`, `lastModifiedDateTime`, `date`, `ts`, `timestamp`. Without it an
 * unfamiliar server's rows carried no time at all (D2351: conformance `timed` 0 on mail, forum and issue rows alike),
 * so recency, windows and the copy's depth read nothing.
 */
const TIME_KEY =
  /(^|_)(at|date|time|ts|timestamp|datetime|on)$|[a-z](At|Date|Time|DateTime|Timestamp|On)$|^(created|updated|modified|edited|posted|sent|received)$/;
/** A timestamp of the row's last change, preferred as `updatedAt` over one of its creation. */
const CHANGED_KEY = /updat|modif|edit|last_?activ|lastActiv/i;
/** Timestamps that are not when the row was written or changed: a start (D44's `meta.start`), an end, a deadline. */
const NOT_WRITTEN = /start|end|due|deadline|expir|birth|remind|snooze|scheduled|begin/i;
const MIN_TIME = Date.UTC(1990, 0, 1);
const MAX_TIME = Date.UTC(2100, 0, 1);

/** A timestamp as epoch ms: an ISO or RFC 2822 string, or epoch seconds or milliseconds (as a number or a string). */
export function epochOf(v: unknown): number | undefined {
  const t = rawEpochOf(v);
  return t !== undefined && Number.isFinite(t) && t >= MIN_TIME && t < MAX_TIME ? Math.round(t) : undefined;
}

/** `epochOf` before its range check: seconds or milliseconds since the epoch, or a parsed date string. */
function rawEpochOf(v: unknown): number | undefined {
  if (typeof v === "number" || (typeof v === "string" && /^\d{9,13}(\.\d+)?$/.test(v))) {
    const n = Number(v);
    return n > 1e11 ? n : n * 1000;
  }
  if (typeof v === "string" && /\d{4}/.test(v) && /[a-z]{3}|\d{4}-\d{2}-\d{2}/i.test(v)) return Date.parse(v);
  return undefined;
}

/** When the row was last changed (or, failing that, written), from its own timestamp keys (D2352). */
export function timeOf(row: Row): number | undefined {
  let written: number | undefined;
  for (const [k, v] of Object.entries(row)) {
    if (!TIME_KEY.test(k) || NOT_WRITTEN.test(k)) continue;
    const t = epochOf(v);
    if (t === undefined) continue;
    if (CHANGED_KEY.test(k)) return t;
    written ??= t;
  }
  return written;
}

/** Fields naming who takes part in a row: attendees, sender, recipients, owners. */
const PEOPLE_KEYS = [
  "attendees",
  "participants",
  "organizer",
  "creator",
  "from",
  "sender",
  "to",
  "toRecipients",
  "cc",
  "ccRecipients",
  "author",
  "assignee",
  "owner",
  "members",
  // D2352: the writer and assignees under the names trackers, forums and chats use.
  "user",
  "reporter",
  "poster",
  "submitter",
  "created_by",
  "createdBy",
  "posted_by",
  "assignees",
];
/** Fields holding when a row starts (an event), as an ISO string or Google Calendar's `{ dateTime | date }`. */
const START_KEYS = ["start", "startTime", "start_time", "startDate", "dtstart", "begin"];

/**
 * Row keys by the addressing role they name (D2336): who wrote it, whom it reaches, whom it copies. The
 * undifferentiated `people` list can name a row's counterparties but never its writer — attribution, the
 * outbound lane and the thread key all read the role, so a mail-shaped row keeps it structured. Only the
 * positions that write or receive a message: an assignee or owner is a participant, not an addressing.
 */
const ROLE_KEYS: Record<string, string[]> = {
  // The writer under the names trackers, forums and chats give it (D2352): GitHub's `user`, Jira's `reporter`,
  // a `created_by`/`posted_by`. An owner, creator or assignee stays a participant (D2336).
  from: ["from", "sender", "author", "user", "reporter", "poster", "submitter", "created_by", "createdBy", "posted_by"],
  to: ["to", "toRecipients"],
  cc: ["cc", "ccRecipients"],
};

/**
 * People entries of a value, appended: strings as given, objects as "Display Name <email>". The user's own entry
 * (`self: true`) is left out of a counterparty list but kept in a role: attribution and the outbound lane read
 * who wrote the thing, and a sent mail's writer is the user (D2336).
 */
function collectPerson(v: unknown, into: string[], keepSelf = false): void {
  if (into.length >= 30) return;
  if (typeof v === "string" && v.trim()) collectPeopleString(v, into);
  else if (Array.isArray(v)) v.forEach((x) => collectPerson(x, into, keepSelf));
  else if (v && typeof v === "object" && (keepSelf || !(v as Row).self)) {
    const entry = personEntry(v as Row);
    if (entry) into.push(entry.slice(0, 200));
  }
}

/**
 * A many-in-one string ("a@x, b@x") is entries, not one entry: capped whole it would drop every recipient past 200
 * characters, and the thread key reads them all. A delimiter inside quotes is the name's own ("Lee, Dana" <d@x>
 * splits at nothing), and the quotes are syntax, not the name — stripped here so a full name matches downstream.
 */
function collectPeopleString(v: string, into: string[]): void {
  for (const part of v.split(/[;,](?=(?:[^"]*"[^"]*")*[^"]*$)/)) {
    if (into.length >= 30) return;
    const entry = part.trim().replace(/"/g, "");
    // An opaque platform id ("U012AB3CD", a numeric user id) names nobody a question or a reader can use.
    if (entry && !/^(?:[A-Z][A-Z0-9]{7,}|\d+)$/.test(entry)) into.push(entry.slice(0, 200));
  }
}

/**
 * A person object's entry: its name under the keys APIs use (D2352: Stack Exchange's `display_name`, GitHub's
 * `login`, a `username`, `handle` or `real_name`; a number, an id, is not a name), with its address when it has one.
 */
function personEntry(p: Row): string {
  const name = [p.displayName, p.display_name, p.name, p.real_name, p.login, p.username, p.handle].find(
    (x): x is string => typeof x === "string" && x.trim() !== "",
  );
  const email = str(p.email) ?? str(p.address) ?? str(p.email_address) ?? "";
  if (!email) return name ?? "";
  return name ? `${name} <${email}>` : email;
}

/** The row's writer and recipients by role, in the same entry form as `people` — only the keys it carries. */
function rolesOf(row: Row): Record<string, string> {
  const roles: Record<string, string> = {};
  for (const [role, keys] of Object.entries(ROLE_KEYS)) {
    const entries: string[] = [];
    for (const k of keys) collectPerson(row[k], entries, true);
    if (entries.length > 0) roles[role] = entries.join("; ");
  }
  // A row that names no writer was written by whoever made it (D2352): Stack Exchange's `owner` is the post's
  // author, an event's organizer wrote the invitation. Only as a fallback, so mail's sender is never displaced.
  if (!roles.from && !roles.to && !roles.cc) {
    const entries: string[] = [];
    for (const k of MADE_BY_KEYS) if (entries.length === 0) collectPerson(row[k], entries, true);
    if (entries.length > 0) roles.from = entries[0]!;
  }
  return roles;
}
const MADE_BY_KEYS = ["creator", "owner", "organizer"];

/**
 * Who takes part in a row and when it starts, kept as structure (D44): `meta.people` as "Display Name <email>"
 * entries joined by "; " (the user's own entry, `self: true`, left out), `meta.start` as the server's own timestamp,
 * offset kept. A row whose keys name the writer or the recipients keeps those roles too, in the same entry form
 * (D2336). Undefined when the row has none of them.
 */
export function structureOf(row: Row): Record<string, string> | undefined {
  const people: string[] = [];
  for (const k of PEOPLE_KEYS) collectPerson(row[k], people);
  const roles = rolesOf(row);
  let start: string | undefined;
  for (const k of START_KEYS) {
    const v = row[k];
    const s = v && typeof v === "object" ? (str((v as Row).dateTime) ?? str((v as Row).date)) : str(v);
    if (s && /^\d{4}-\d{2}-\d{2}/.test(s) && !Number.isNaN(Date.parse(s))) {
      start = s;
      break;
    }
  }
  if (people.length === 0 && !start && Object.keys(roles).length === 0) return undefined;
  return { ...(people.length ? { people: people.join("; ") } : {}), ...(start ? { start } : {}), ...roles };
}

/** The first key of `keys` whose value is a non-empty string or number (or a list of strings, joined by lines). */
function first(row: Row, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = row[k];
    const s = Array.isArray(v) && v.every((x) => typeof x === "string") ? v.join("\n") : str(v);
    if (s) return s;
  }
  return undefined;
}

/**
 * What identifies a row with no id: every field except the volatile ones, so the same row returned by two queries
 * (another score, another excerpt) keeps one ref, while two rows that differ anywhere else (two contacts named Dana
 * Lee with different emails, two "Standup" events on different days) never share one.
 */
function identity(row: Row): string {
  // Key order decides the hash, so entries are sorted: a server that fields a row differently across queries would
  // otherwise mint a second ref for the same record.
  const byKey = ([a]: [string, unknown], [b]: [string, unknown]) => {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  };
  const entries = Object.entries(row);
  const stable = entries.filter(([k]) => !VOLATILE.test(k)).sort(byKey);
  // A row told apart only by a volatile field (a title and a snippet, nothing else) keeps that field: two such rows
  // must not share a ref, and a row with nothing stable has no better identity.
  const distinct = stable.some(([k]) => !TITLE_KEYS.includes(k));
  return JSON.stringify(Object.fromEntries(distinct ? stable : entries.sort(byKey)));
}

/**
 * A ref from content: stable across lookups for the same content, different for different content. The prefix marks
 * it as Eden's. The hash is of unredacted text, like the cache's own hashed refs; the cache redacts the item itself.
 */
function contentRef(text: string): string {
  return `${CONTENT_REF}${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
}

/** Marks a ref as Eden's content hash rather than the server's own id. */
const CONTENT_REF = "eden-h-";

/** One prose line ending in a colon before JSON, as servers that describe their result put it. */
const PROSE_THEN_JSON = /^[^\n]{1,200}:[ \t]*\r?\n\s*(?=[[{])/;

/** JSON in a text block: the whole block, or what follows one prose line ending in a colon. */
function parseJson(text: string): unknown {
  const trimmed = text.trimStart();
  const prose = PROSE_THEN_JSON.exec(trimmed);
  const body = prose ? trimmed.slice(prose[0].length) : trimmed;
  if (!/^[[{]/.test(body)) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** Each text block's JSON (`parseJson`) by index, parsed at most once however many readers ask. */
export type BlockJson = (i: number) => unknown;
export function blockJson(content: unknown): BlockJson {
  const blocks = Array.isArray(content) ? (content as Block[]) : [];
  const memo = new Map<number, unknown>();
  return (i) => {
    if (memo.has(i)) return memo.get(i);
    const b = blocks[i];
    const v = b?.type === "text" && b.text ? parseJson(b.text) : undefined;
    memo.set(i, v);
    return v;
  };
}

const isObject = (x: unknown): x is Row => !!x && typeof x === "object" && !Array.isArray(x);

/**
 * The result rows in a parsed value, `[]` for an empty result, or null when there are none to find:
 * - an array is the result list (its objects);
 * - Chroma's columnar `{ids: [[…]], documents: [[…]]}`;
 * - a container key (`results`, `hits`, `entities`…) holding a list decides, even when the list is empty: other lists
 *   and fields beside it (facets, filters, the echoed query URL or folder, a request id) are not results; then rows
 *   found inside a container key holding an object;
 * - an object with its own id, title or text is one record, nested lists included (an issue's labels, an event's
 *   attendees);
 * - with none of those, a sole list of objects among its values is the result list.
 */
function rowsOf(v: unknown, depth: number): Row[] | null {
  if (depth > 3 || !v || typeof v !== "object") return null;
  if (Array.isArray(v)) return v.filter(isObject);
  const o = v as Row;
  const columnar = columns(o);
  if (columnar) return columnar;
  for (const k of CONTAINER_KEYS) if (Array.isArray(o[k])) return (o[k] as unknown[]).filter(isObject);
  // A wrapper object (`{data: {...}}`, `{result: {results: [...]}}`): what its container keys hold comes first, even
  // when the wrapper also echoes an id-like field (`{url, data: {results: [...]}}`).
  for (const k of CONTAINER_KEYS) {
    const rows = isObject(o[k]) ? rowsOf(o[k], depth + 1) : null;
    if (rows) return rows;
  }
  if (first(o, [...ID_KEYS, ...TITLE_KEYS, ...TEXT_KEYS])) return [o];
  const lists = Object.values(o).filter((x) => Array.isArray(x) && x.some(isObject));
  return lists.length === 1 ? (lists[0] as unknown[]).filter(isObject) : null;
}

/** Chroma-style results: parallel lists, one per query (`ids: [[a, b]]`, `documents: [[da, db]]`). */
function columns(o: Row): Row[] | null {
  const ids = Array.isArray(o.ids) && Array.isArray(o.ids[0]) ? (o.ids[0] as unknown[]) : null;
  if (!ids || !ids.every((x) => typeof x === "string")) return null;
  const col = (k: string) =>
    Array.isArray(o[k]) && Array.isArray((o[k] as unknown[])[0]) ? (o[k] as unknown[][])[0]! : [];
  const docs = col("documents");
  const metas = col("metadatas");
  return ids.map((id, i) => ({ ...(metas[i] as Row | undefined), id, text: docs[i] }));
}

const str = (v: unknown): string | undefined => {
  if (typeof v === "string" && v) return v;
  if (typeof v === "number") return `${v}`;
  return undefined;
};
