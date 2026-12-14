import { describe, expect, spyOn, test } from "bun:test";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SourceFanout } from "./guarded";
import {
  ArgumentMappingError,
  epochOf,
  McpSource,
  ReadOnlyViolation,
  structureOf,
  timeOf,
  toItems,
} from "./mcp-source";
import { FetchErrorResult } from "./source";
import { StaticSource } from "./static-source";

const inMemoryTransport = (server: McpServer) => () => {
  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  void server.connect(serverSide);
  return client;
};

type FetchReply = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown> };

const mailFetchSource = (reply: () => FetchReply) => {
  const server = new McpServer({ name: "mail", version: "1" });
  const ro = { annotations: { readOnlyHint: true } };
  server.registerTool("search_threads", { inputSchema: { query: z.string() }, ...ro }, async () => ({ content: [] }));
  server.registerTool("get_thread", { inputSchema: { threadId: z.string() }, ...ro }, async () => reply());
  return new McpSource({
    id: "mail",
    description: "mail",
    transport: inMemoryTransport(server),
    searchTool: { name: "search_threads" },
    fetchTool: { name: "get_thread" },
  });
};

/** A connector-like MCP server: one read tool, one write tool. */
function connector() {
  const server = new McpServer({ name: "notes", version: "1" });
  const notes = [{ id: "n1", title: "Dana's preferences", text: "Dana prefers morning calls" }];
  server.registerTool(
    "search_notes",
    { inputSchema: { query: z.string() }, annotations: { readOnlyHint: true } },
    async ({ query }) => ({
      content: [{ type: "text", text: JSON.stringify(notes.filter((n) => n.text.toLowerCase().includes(query))) }],
    }),
  );
  server.registerTool("delete_note", { inputSchema: { id: z.string() } }, async () => ({ content: [] }));
  return server;
}

function source(tool: string, trusted: string[] = []) {
  const server = connector();
  return new McpSource({
    id: "notes",
    description: "the user's notes",
    transport: inMemoryTransport(server),
    searchTool: { name: tool, args: (q) => ({ query: q.text }) },
    trustedReadTools: trusted,
  });
}

const query = { scope: { tenantId: "t", userId: "u" }, text: "morning", entities: [], limit: 5 };

describe("McpSource", () => {
  test("searches through a read-only tool and maps the result to items", async () => {
    const s = source("search_notes");
    const items = await s.search(query, AbortSignal.timeout(2_000));
    expect(items).toEqual([
      expect.objectContaining({ id: "notes:n1", title: "Dana's preferences", text: "Dana prefers morning calls" }),
    ]);
    await s.close();
  });

  test("refuses a tool the server does not mark read-only, and does not reconnect on every lookup", async () => {
    let connects = 0;
    const server = connector();
    const s = new McpSource({
      id: "notes",
      description: "",
      transport: () => {
        connects++;
        const [client, serverSide] = InMemoryTransport.createLinkedPair();
        void server.connect(serverSide);
        return client;
      },
      searchTool: { name: "delete_note", args: () => ({ id: "x" }) },
    });
    await expect(s.search(query, AbortSignal.timeout(2_000))).rejects.toBeInstanceOf(ReadOnlyViolation);
    await expect(s.search(query, AbortSignal.timeout(2_000))).rejects.toBeInstanceOf(ReadOnlyViolation);
    expect(connects).toBe(1);
  });

  test("an operator can trust a tool the server did not annotate", async () => {
    const s = source("search_notes", ["search_notes"]);
    expect(await s.search(query, AbortSignal.timeout(2_000))).toHaveLength(1);
    await s.close();
  });

  test("without an args function, the call is built from the tool's schema and the operator's fixed values", async () => {
    const server = new McpServer({ name: "chroma-like", version: "1" });
    let seen: unknown = null;
    server.registerTool(
      "query_documents",
      {
        inputSchema: {
          collection_name: z.string(),
          query_texts: z.array(z.string()),
          n_results: z.number().optional(),
        },
        annotations: { readOnlyHint: true },
      },
      async (args) => {
        seen = args;
        return {
          content: [{ type: "text", text: JSON.stringify([{ id: "d1", text: "Dana prefers morning calls" }]) }],
        };
      },
    );
    const make = (fixed?: Record<string, unknown>) =>
      new McpSource({
        id: "docs",
        description: "",
        transport: inMemoryTransport(server),
        searchTool: { name: "query_documents", fixed },
      });
    // collection_name is required and nothing says which: refused, not guessed.
    await expect(make().search(query, AbortSignal.timeout(2_000))).rejects.toBeInstanceOf(ArgumentMappingError);
    const s = make({ collection_name: "notes" });
    expect(await s.search(query, AbortSignal.timeout(2_000))).toHaveLength(1);
    expect(seen).toEqual({ collection_name: "notes", query_texts: ["morning"], n_results: 5 });
    await s.close();
  });
});

describe("McpSource fetch", () => {
  /** A notes server with a read-one tool whose record can change between calls. */
  type Reply = {
    content: { type: "text"; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  function notesServer(readOnly = true, reply?: (id: string) => Reply) {
    const server = new McpServer({ name: "notes", version: "1" });
    const calls: unknown[] = [];
    const notes = new Map([["n1", { id: "n1", title: "Dana's preferences", text: "Dana prefers morning calls" }]]);
    server.registerTool(
      "search_notes",
      { inputSchema: { query: z.string() }, annotations: { readOnlyHint: true } },
      async () => ({ content: [{ type: "text", text: JSON.stringify([...notes.values()]) }] }),
    );
    server.registerTool(
      "get_note",
      { inputSchema: { note_id: z.string(), format: z.string().optional() }, annotations: { readOnlyHint: readOnly } },
      async (args) => {
        calls.push(args);
        if (reply) return reply(args.note_id);
        const note = notes.get(args.note_id);
        return note
          ? { content: [{ type: "text", text: JSON.stringify(note) }] }
          : { content: [{ type: "text", text: "not found" }], isError: true };
      },
    );
    return { server, notes, calls };
  }
  const make = (
    server: McpServer,
    fetchTool?: { name: string; args?: (ref: string) => Record<string, unknown> },
    trustedReadTools: string[] = [],
  ) =>
    new McpSource({
      id: "notes",
      description: "the user's notes",
      transport: inMemoryTransport(server),
      searchTool: { name: "search_notes" },
      fetchTool,
      trustedReadTools,
    });
  const scope = { tenantId: "t", userId: "u" };

  test("returns the record's current version under the ref it was asked for, arguments from the schema", async () => {
    const { server, notes, calls } = notesServer();
    const s = make(server, { name: "get_note" });
    const [cached] = await s.search(query, AbortSignal.timeout(2_000));
    notes.set("n1", { id: "n1", title: "Dana's preferences", text: "Dana now prefers afternoon calls" });
    const fresh = await s.fetch(cached!.ref, scope, AbortSignal.timeout(2_000));
    expect(fresh).toEqual(
      expect.objectContaining({ id: cached!.id, ref: "n1", text: "Dana now prefers afternoon calls" }),
    );
    expect(calls).toEqual([{ note_id: "n1" }]);
    await s.close();
  });

  test("parses a text-block rows reply once for the record and its rows", async () => {
    const body = '{"results":[{"id":"n1","title":"Dana","text":"body"}]}';
    const { server } = notesServer(true, () => text(body));
    const s = make(server, { name: "get_note" });
    const parse = spyOn(JSON, "parse");
    try {
      expect((await s.fetch("n1", scope, AbortSignal.timeout(2_000)))?.ref).toBe("n1");
      expect(parse.mock.calls.filter(([value]) => value === body)).toHaveLength(1);
    } finally {
      parse.mockRestore();
      await s.close();
    }
  });

  test("a record the server no longer has (an error result), an Eden content-hash ref, or no fetch tool", async () => {
    const { server, calls } = notesServer();
    const s = make(server, { name: "get_note" });
    // This server says "not found" with `isError`: thrown, so the engine never holds it as the item's state (D298).
    await expect(s.fetch("gone", scope, AbortSignal.timeout(2_000))).rejects.toBeInstanceOf(FetchErrorResult);
    expect(await s.fetch("eden-h-0123456789abcdef", scope, AbortSignal.timeout(2_000))).toBeNull();
    expect(calls).toEqual([{ note_id: "gone" }]); // The hash ref never reached the server.
    await s.close();
    const plain = make(notesServer().server);
    expect(await plain.fetch("n1", scope, AbortSignal.timeout(2_000))).toBeNull();
  });

  test("a fetch tool the server does not mark read-only fails the connect: neither tool is called", async () => {
    const { server, calls } = notesServer(false);
    const s = make(server, { name: "get_note" });
    await expect(s.search(query, AbortSignal.timeout(2_000))).rejects.toBeInstanceOf(ReadOnlyViolation);
    await expect(s.fetch("n1", scope, AbortSignal.timeout(2_000))).rejects.toBeInstanceOf(ReadOnlyViolation);
    expect(calls).toEqual([]);
  });

  test("a fetch tool whose id argument cannot be found fails the connect", async () => {
    const server = new McpServer({ name: "odd", version: "1" });
    server.registerTool(
      "search_notes",
      { inputSchema: { query: z.string() }, annotations: { readOnlyHint: true } },
      async () => ({ content: [] }),
    );
    server.registerTool(
      "get_note",
      { inputSchema: { a: z.string(), b: z.string() }, annotations: { readOnlyHint: true } },
      async () => ({ content: [] }),
    );
    const s = make(server, { name: "get_note" });
    await expect(s.search(query, AbortSignal.timeout(2_000))).rejects.toBeInstanceOf(ArgumentMappingError);
  });

  const text = (t: string): Reply => ({ content: [{ type: "text", text: t }] });
  test.each([
    ["prose, with no error flag", () => text("No note found with that id.")],
    ["another record", () => text(JSON.stringify({ id: "n2", title: "Other", text: "Someone else's note" }))],
    ["a row with no id", () => text(JSON.stringify({ title: "Dana's preferences", text: "Dana prefers calls" }))],
  ])("a reply that is not the asked-for record is null, never stored under its ref: %s", async (_, reply) => {
    const s = make(notesServer(true, reply).server, { name: "get_note" });
    expect(await s.fetch("n1", scope, AbortSignal.timeout(2_000))).toBeNull();
    await s.close();
  });

  test("an error result is thrown even when it carries the asked-for row, never taken as the record", async () => {
    const reply = (): Reply => ({
      ...text(JSON.stringify({ id: "n1", title: "Error", text: "quota exceeded" })),
      isError: true,
    });
    const s = make(notesServer(true, reply).server, { name: "get_note" });
    await expect(s.fetch("n1", scope, AbortSignal.timeout(2_000))).rejects.toBeInstanceOf(FetchErrorResult);
    await s.close();
  });

  test("through the fan-out an error result is answered, not a source failure, and says nothing: error-result", async () => {
    const reply = (): Reply => ({ ...text("quota exceeded"), isError: true });
    const s = make(notesServer(true, reply).server, { name: "get_note" });
    const fanout = new SourceFanout({ sanitize: (items) => items });
    const got = await fanout.fetchChecked(s, scope, "n1", { timeoutMs: 2_000 });
    expect(got).toEqual({ status: "failed", why: "error-result" });
    await s.close();
  });

  test("from a list, or from structured content, the row whose own id is the ref", async () => {
    const rows = [
      { id: "n9", title: "Other", text: "Not this one" },
      { id: "n1", title: "Dana's preferences", text: "Dana prefers afternoon calls" },
    ];
    for (const reply of [
      () => text(JSON.stringify(rows)),
      (): Reply => ({ content: [{ type: "text", text: "2 notes" }], structuredContent: { results: rows } }),
    ]) {
      const s = make(notesServer(true, reply).server, { name: "get_note" });
      const got = await s.fetch("n1", scope, AbortSignal.timeout(2_000));
      expect(got).toEqual(expect.objectContaining({ id: "notes:n1", ref: "n1", text: "Dana prefers afternoon calls" }));
      await s.close();
    }
  });

  test("an args function is used as given, and its tool is still checked read-only (or trusted)", async () => {
    const args = (ref: string) => ({ note_id: ref, format: "full" });
    const denied = notesServer(false);
    const s = make(denied.server, { name: "get_note", args });
    await expect(s.fetch("n1", scope, AbortSignal.timeout(2_000))).rejects.toBeInstanceOf(ReadOnlyViolation);
    expect(denied.calls).toEqual([]);
    const trusted = notesServer(false);
    const t = make(trusted.server, { name: "get_note", args }, ["get_note"]);
    expect(await t.fetch("n1", scope, AbortSignal.timeout(2_000))).toEqual(expect.objectContaining({ ref: "n1" }));
    expect(trusted.calls).toEqual([{ note_id: "n1", format: "full" }]);
    await t.close();
  });

  test("an aborted fetch rejects", async () => {
    const s = make(notesServer().server, { name: "get_note" });
    await s.search(query, AbortSignal.timeout(2_000)); // Connected first, so the abort reaches the call itself.
    const controller = new AbortController();
    controller.abort();
    await expect(s.fetch("n1", scope, controller.signal)).rejects.toThrow();
    await s.close();
  });
});

describe("people and start times kept as structure (D44)", () => {
  test("Google Calendar and Gmail rows: attendees, sender, recipients, the user left out; the start as given", () => {
    expect(
      structureOf({
        summary: "Robin / Dana",
        start: { dateTime: "2026-11-05T16:00:00+01:00" },
        attendees: [
          { email: "robin@example.com", self: true },
          { email: "dana@danalee.example", displayName: "Dana Lee" },
        ],
        organizer: { email: "dana@danalee.example" },
      }),
    ).toEqual({
      people: "Dana Lee <dana@danalee.example>; dana@danalee.example",
      start: "2026-11-05T16:00:00+01:00",
      // A row naming no writer was written by its organizer (D2352).
      from: "dana@danalee.example",
    });
    expect(
      structureOf({ subject: "Re: plans", sender: "sam@globex.example", toRecipients: ["robin@example.com"] }),
    ).toEqual({
      people: "sam@globex.example; robin@example.com",
      // The roles kept beside the union (D2336): who wrote it, whom it reaches.
      from: "sam@globex.example",
      to: "robin@example.com",
    });
    // The user's own mail: the writer stays out of the counterparty union but keeps the `from` role,
    // or attribution and the outbound lane could never read a sent row.
    expect(
      structureOf({
        subject: "Re: plans",
        sender: { email: "robin@example.com", self: true },
        toRecipients: ["sam@globex.example"],
      }),
    ).toEqual({
      people: "sam@globex.example",
      from: "robin@example.com",
      to: "sam@globex.example",
    });
    expect(structureOf({ title: "Notes", text: "no people, no time" })).toBeUndefined();
    expect(structureOf({ title: "x", start: "not a date" })).toBeUndefined();
    // A many-in-one recipient string keeps every address: capped whole at 200 characters the thread key
    // would read only the first few (review of D2336).
    const many = Array.from({ length: 12 }, (_, i) => `person${i}@example.com`).join(", ");
    const got = structureOf({ subject: "x", to: many });
    for (let i = 0; i < 12; i++) expect(got?.to).toContain(`person${i}@example.com`);
    // A quoted comma is the name's own, not a delimiter — and the quotes are syntax, stripped (review of D2336).
    const quoted = structureOf({ subject: "x", to: '"Lee, Dana" <dana@x.example>, sam@y.example' });
    expect(quoted?.to).toContain("Lee, Dana <dana@x.example>");
    expect(quoted?.to).toContain("sam@y.example");
    expect(quoted?.to).not.toContain('"');
  });

  test("a time listing (no words, a window) returns what starts in it; windows are cached apart", async () => {
    const cal = new StaticSource("calendar", "Calendar", [
      { ref: "a", title: "Standup", text: "daily", meta: { start: "2026-11-01T09:00:00Z" } },
      { ref: "b", title: "Standup", text: "daily", meta: { start: "2026-11-02T09:00:00Z" } },
    ]);
    const scope = { tenantId: "t", userId: "u" };
    const list = (start: string, end: string) => ({ scope, text: "", entities: [], limit: 5, window: { start, end } });
    expect((await cal.search(list("2026-11-01", "2026-11-02"))).map((i) => i.ref)).toEqual(["a"]);
    const f = new SourceFanout({ sanitize: (items) => items, cacheBytes: 1_000_000 });
    const [one] = await f.search([cal], list("2026-11-01", "2026-11-02"), { timeoutMs: 1_000 });
    const [two] = await f.search([cal], list("2026-11-02", "2026-11-03"), { timeoutMs: 1_000 });
    expect(one!.items.map((i) => i.ref)).toEqual(["a"]);
    expect(two!.status).toBe("ok"); // not the first window's cached answer
    expect(two!.items.map((i) => i.ref)).toEqual(["b"]);
  });
});

describe("McpSource list: server-paged pages are kept whole", () => {
  const scope = { tenantId: "t", userId: "u" };
  const rows = Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, subject: `Mail ${i}`, snippet: `body ${i}` }));

  /** A list tool with a page token and (optionally) a page-size argument; the server's own page is 4 rows. */
  function pagedMail(withLimit: boolean) {
    const server = new McpServer({ name: "mail", version: "1" });
    const calls: Record<string, unknown>[] = [];
    server.registerTool(
      "search_mail",
      { inputSchema: { query: z.string() }, annotations: { readOnlyHint: true } },
      async () => ({ content: [{ type: "text", text: "[]" }] }),
    );
    const input: z.ZodRawShape = withLimit
      ? { pageToken: z.string().optional(), limit: z.number().optional() }
      : { pageToken: z.string().optional() };
    server.registerTool("list_mail", { inputSchema: input, annotations: { readOnlyHint: true } }, async (args) => {
      const a = args as Record<string, unknown>;
      calls.push(a);
      const size = Number(a.limit ?? 4);
      const at = a.pageToken ? Number(String(a.pageToken).slice(1)) : 0;
      const next = at + size < rows.length ? `p${at + size}` : undefined;
      const body = { messages: rows.slice(at, at + size), ...(next ? { nextPageToken: next } : {}) };
      return { content: [{ type: "text", text: JSON.stringify(body) }] };
    });
    return { server, calls };
  }

  const make = (server: McpServer, listTool: ConstructorParameters<typeof McpSource>[0]["listTool"]) =>
    new McpSource({
      id: "mail",
      description: "mail",
      transport: inMemoryTransport(server),
      searchTool: { name: "search_mail" },
      listTool,
    });

  async function listAll(s: McpSource, limit: number) {
    const seen: string[] = [];
    const sizes: number[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const page = await s.list!(scope, cursor, limit, AbortSignal.timeout(2_000));
      seen.push(...page.items.map((it) => it.ref));
      sizes.push(page.items.length);
      if (page.next === null) break;
      cursor = page.next;
    }
    await s.close();
    return { seen, sizes };
  }

  test("a token-paged tool with no page-size argument, paged at limit 2, lists every row (m0..m9)", async () => {
    const { server, calls } = pagedMail(false);
    const { seen, sizes } = await listAll(make(server, { name: "list_mail" }), 2);
    expect(seen).toEqual(rows.map((r) => r.id));
    expect(sizes).toEqual([4, 4, 2]);
    expect(calls).toEqual([{}, { pageToken: "p4" }, { pageToken: "p8" }]);
  });

  test("an operator's args function that ignores limit: the server's page is still kept whole", async () => {
    const { server } = pagedMail(false);
    const s = make(server, { name: "list_mail", args: (cursor) => (cursor ? { pageToken: cursor } : {}) });
    expect((await listAll(s, 2)).seen).toEqual(rows.map((r) => r.id));
  });

  test("a schema with a page-size argument still gets limit-sized pages", async () => {
    const { server, calls } = pagedMail(true);
    const { seen, sizes } = await listAll(make(server, { name: "list_mail" }), 2);
    expect(seen).toEqual(rows.map((r) => r.id));
    expect(sizes).toEqual([2, 2, 2, 2, 2]);
    expect(calls[0]).toEqual({ limit: 2 });
  });
});

describe("McpSource.fetch: a record that wraps rows (D294)", () => {
  // Gmail's get_thread answers `{id, messages: [...]}`: the rows are messages with their own ids, so matching rows
  // alone never found the thread and every re-read came back null.
  const thread = (reply: unknown) =>
    mailFetchSource(() => ({ content: [{ type: "text", text: JSON.stringify(reply) }] }));
  const scope = { tenantId: "t", userId: "u" };

  test("the record whose own id is the ref is the item", async () => {
    const s = thread({ id: "t1", messages: [{ id: "m1", subject: "heads up", snippet: "ring me first" }] });
    const got = await s.fetch("t1", scope, AbortSignal.timeout(2_000));
    expect(got?.ref).toBe("t1");
    expect(got?.text).toContain("ring me first");
    await s.close();
  });

  test("another record's id is still no match, and a row inside it with the ref still is", async () => {
    const other = thread({ id: "t9", messages: [{ id: "m1", snippet: "x" }] });
    expect(await other.fetch("t1", scope, AbortSignal.timeout(2_000))).toBeNull();
    await other.close();
    const inner = thread({ id: "t9", messages: [{ id: "t1", snippet: "the row" }] });
    expect((await inner.fetch("t1", scope, AbortSignal.timeout(2_000)))?.text).toContain("the row");
    await inner.close();
  });
});

describe("McpSource.fetch: the record where the reply puts it (D294)", () => {
  // Rows were looked for in structuredContent and then the text blocks, the record only at the top of
  // structuredContent: a thread in a text block beside a structuredContent that is not it (FastMCP's
  // `{result: "<text>"}` for a tool typed `-> str`), or inside an envelope (`{data: {...}}`), came back null.
  const fetching = (reply: FetchReply) => mailFetchSource(() => reply);
  const scope = { tenantId: "t", userId: "u" };
  const record = { id: "t1", messages: [{ id: "m1", subject: "heads up", snippet: "ring me first" }] };

  test("a record in a text block beside a structuredContent that is not it", async () => {
    const text = JSON.stringify(record);
    const s = fetching({ content: [{ type: "text", text }], structuredContent: { result: text } });
    const got = await s.fetch("t1", scope, AbortSignal.timeout(2_000));
    expect(got?.ref).toBe("t1");
    expect(got?.text).toContain("ring me first");
    await s.close();
  });

  test("a record inside an envelope", async () => {
    const s = fetching({ content: [{ type: "text", text: JSON.stringify({ data: { result: record } }) }] });
    expect((await s.fetch("t1", scope, AbortSignal.timeout(2_000)))?.ref).toBe("t1");
    await s.close();
  });

  test("an envelope holding another record is still no match", async () => {
    const s = fetching({ content: [{ type: "text", text: JSON.stringify({ data: { ...record, id: "t9" } }) }] });
    expect(await s.fetch("t1", scope, AbortSignal.timeout(2_000))).toBeNull();
    await s.close();
  });
});

describe("a row's ref from its identifying content", () => {
  test("field order does not change it (D2077)", () => {
    const text = (o: Record<string, unknown>) => [{ type: "text", text: JSON.stringify(o) }];
    const a = toItems("s", text({ title: "Standup", body: "moved to 10", attendees: 3 }), 10);
    const b = toItems("s", text({ attendees: 3, body: "moved to 10", title: "Standup" }), 10);
    expect(a[0]!.id).toBe(b[0]!.id);
    expect(a[0]!.ref).toBe(b[0]!.ref);
    expect(a[0]!.ref).toStartWith("eden-h-");
    // And a different row still differs.
    const c = toItems("s", text({ title: "Standup", body: "moved to 11", attendees: 3 }), 10);
    expect(c[0]!.ref).not.toBe(a[0]!.ref);
  });
});

describe("an unfamiliar server's time and writer, by the shape APIs name them (D2352)", () => {
  test("a row's change time is read from any timestamp-shaped key, change before creation, never a start or due", () => {
    const iso = "2021-09-22T07:00:44Z";
    // GitHub: ISO strings, updated preferred over created.
    expect(timeOf({ created_at: "2021-01-01T00:00:00Z", updated_at: iso })).toBe(Date.parse(iso));
    // Stack Exchange: epoch seconds; the last activity is the change.
    expect(timeOf({ creation_date: 1_632_294_044, last_activity_date: 1_632_299_000 })).toBe(1_632_299_000_000);
    // Slack: a string of seconds with a fraction.
    expect(timeOf({ text: "hi", ts: "1632294044.000200" })).toBe(1_632_294_044_000);
    // Mail: an RFC 2822 date.
    expect(timeOf({ subject: "x", date: "Wed, 30 Jan 2002 14:26:13 -0800" })).toBe(Date.parse("2002-01-30T22:26:13Z"));
    // Epoch milliseconds, camelCase.
    expect(timeOf({ createdAt: 1_632_299_127_000 })).toBe(1_632_299_127_000);
    // Not when it was written: an event's start, a due date, a deadline.
    expect(timeOf({ start_time: iso, due_date: iso, deadline_at: iso })).toBeUndefined();
    // Not a time: a count, an id, a word.
    expect(timeOf({ comments_count: 12, id: 1_003_999_469, date: "tomorrow" })).toBeUndefined();
    expect(epochOf(42)).toBeUndefined();
    expect(epochOf("2150-01-01")).toBeUndefined();
  });

  test("person objects name their person under display_name, login or username, and trackers' writer keys are the writer", () => {
    // A forum post's owner is its writer when nothing else names one.
    expect(structureOf({ title: "q", owner: { display_name: "Robin Wood", user_id: 7 } })).toEqual({
      people: "Robin Wood",
      from: "Robin Wood",
    });
    expect(
      structureOf({ title: "Bug", user: { login: "albertvillanova", id: 8 }, assignees: [{ login: "lhoestq" }] }),
    ).toEqual({ people: "albertvillanova; lhoestq", from: "albertvillanova" });
    // An opaque platform id names nobody.
    expect(structureOf({ text: "hi", user: "U012AB3CD" })).toBeUndefined();
  });

  test("an unfamiliar server's rows reach the engine with their time and writer", () => {
    const items = toItems(
      "gh",
      [
        {
          type: "text",
          text: JSON.stringify([
            { id: 1, title: "Bug", body: "it breaks", user: { login: "dana" }, updated_at: "2021-09-22T07:00:44Z" },
          ]),
        },
      ],
      10,
    );
    expect(items[0]).toMatchObject({ updatedAt: Date.parse("2021-09-22T07:00:44Z"), meta: { from: "dana" } });
  });
});
