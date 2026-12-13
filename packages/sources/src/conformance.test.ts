import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Scope } from "@eden/protocol";
import { measureConformance, formatConformance } from "./conformance";
import { FileSource } from "./file-source";
import { CalendarSource, GmailSource, type GoogleFetch } from "./google-source";
import { toItems } from "./mcp-source";
import { StaticSource } from "./static-source";

const scope: Scope = { tenantId: "t", userId: "u" };
const signal = AbortSignal.timeout(5000);

function fakeGoogle(routes: Record<string, unknown>): { fetcher: GoogleFetch } {
  const fetcher: GoogleFetch = async (url) => {
    for (const [match, body] of Object.entries(routes)) {
      if (url.includes(match)) return new Response(JSON.stringify(body), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetcher };
}

/** A gmail row as the API returns one, with the addressing a real thread carries. */
const mail = (id: string, subject: string, from: string, to: string) => ({
  id,
  internalDate: "1733000000000",
  snippet: "body",
  payload: {
    headers: [
      { name: "Subject", value: subject },
      { name: "From", value: from },
      { name: "To", value: to },
    ],
    body: { data: Buffer.from("the body").toString("base64").replace(/\+/g, "-").replace(/\//g, "_") },
  },
});

test("conformance: a healthy gmail page scores full marks on every capability (D2335)", async () => {
  const { fetcher } = fakeGoogle({
    "labelIds=SENT": { messages: [{ id: "m1" }, { id: "m2" }] },
    "messages/m1": mail("m1", "Intro to Freestyle", "kaiav@example.com", "usman@example.com"),
    "messages/m2": mail("m2", "Re: Intro to Freestyle", "usman@example.com", "kaiav@example.com"),
  });
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  const page = await s.list(scope, undefined, 10, signal);
  const c = measureConformance(page.items);
  expect(formatConformance(c)).toBe(
    `identified ${page.items.length}/${page.items.length}, timed ${page.items.length}/${page.items.length}, ` +
      `authored ${page.items.length}/${page.items.length}, addressed ${page.items.length}/${page.items.length}, ` +
      `threadable ${page.items.length}/${page.items.length}`,
  );
});

test("conformance: the historical gmail gap — items minted without addressing — is measured, not silent", async () => {
  // The shape the connector shipped before D2225/D2307: no addressing headers in meta at all.
  const bare = (id: string) => ({
    id,
    internalDate: "1733000000000",
    snippet: "body",
    payload: { headers: [{ name: "Subject", value: "a thread" }], body: { data: "" } },
  });
  const { fetcher } = fakeGoogle({
    "labelIds=SENT": { messages: [{ id: "b1" }] },
    "messages/b1": bare("b1"),
  });
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  const page = await s.list(scope, undefined, 10, signal);
  const c = measureConformance(page.items);
  expect(c.identified).toBe(1);
  expect(c.timed).toBe(1);
  expect(c.authored).toBe(0);
  expect(c.threadable).toBe(0);
});

test("conformance: a calendar page is timed and addressed through its own shape (start, people)", async () => {
  const { fetcher } = fakeGoogle({
    events: {
      items: [
        {
          id: "e1",
          summary: "Angel intro call",
          start: { dateTime: "2026-12-15T14:00:00Z" },
          end: { dateTime: "2026-12-15T14:30:00Z" },
          attendees: [{ email: "ellen@example.com" }],
          updated: "2026-12-10T09:00:00Z",
        },
      ],
    },
  });
  const s = new CalendarSource("cal", "calendar", { tokens: { accessToken: "tok" }, fetcher });
  const page = await s.list(scope, undefined, 10, signal);
  expect(page.items.length).toBe(1);
  const c = measureConformance(page.items);
  expect(c.identified).toBe(1);
  expect(c.timed).toBe(1);
  // The attendees ride in meta.people (D2337): an event's counterparties are structured, not text-only.
  expect(c.addressed).toBe(1);
});

test("conformance: an mcp mail-shaped row measures the undifferentiated-people gap honestly", () => {
  // What a generic MCP mail connector's row becomes: the people are there, but sender and recipients are
  // one undifferentiated `meta.people` — nothing can thread it or tell who wrote it (D2335's first catch).
  const items = toItems(
    "mcpmail",
    [
      {
        type: "text",
        text: JSON.stringify([
          {
            messageId: "row1",
            subject: "Re: partnership",
            from: "ellen@example.com",
            to: "kaiav@example.com",
            body: "the thread",
            date: "2026-12-01T10:00:00Z",
          },
        ]),
      },
    ],
    10,
  );
  expect(items.length).toBe(1);
  const c = measureConformance(items);
  expect(c.identified).toBe(1);
  expect(c.addressed).toBe(1); // The addresses ride in `people`…
  expect(c.authored).toBe(0); // …but who WROTE it is not told apart…
  expect(c.threadable).toBe(0); // …and a thread key cannot cluster it.
});

test("conformance: an mcp participant's display name counts as addressed structure", () => {
  const items = toItems(
    "mcpevents",
    [
      {
        type: "text",
        text: JSON.stringify([
          {
            summary: "Dana Lee intro",
            attendees: [{ displayName: "Dana Lee" }],
            start: "2026-12-01T10:00:00Z",
          },
        ]),
      },
    ],
    10,
  );
  expect(items.length).toBe(1);
  const c = measureConformance(items);
  expect(c.addressed).toBe(1);
  expect(c.authored).toBe(0);
  expect(c.threadable).toBe(0);
});

test("conformance: a content-hash ref is identity for dedup, with no fetch-readiness claim", () => {
  const items = toItems(
    "mcpnotes",
    [{ type: "text", text: JSON.stringify([{ title: "note without a server id", body: "the note" }]) }],
    10,
  );
  expect(items.length).toBe(1);
  expect(items[0]!.ref).toStartWith("eden-h-");
  expect(measureConformance(items).identified).toBe(1);
});

test("conformance: document-shaped items score exactly the metadata they carry", () => {
  const c = measureConformance([
    {
      id: "docs:a",
      sourceId: "docs",
      ref: "a",
      title: "plain note",
      text: "no metadata at all",
    },
    {
      id: "docs:b",
      sourceId: "docs",
      ref: "b",
      title: "timed note",
      text: "with a date",
      updatedAt: 1733000000000,
    },
  ]);
  expect(c.identified).toBe(1);
  expect(c.timed).toBe(0.5);
  expect(c.authored).toBe(0);
  expect(c.threadable).toBe(0);
});

test("conformance: duplicated ids or refs fail both copies — the dedup-breaking case is measured", () => {
  const c = measureConformance([
    { id: "s:x", sourceId: "s", ref: "x", title: "one", text: "a" },
    { id: "s:x", sourceId: "s", ref: "x", title: "one again", text: "b" },
    { id: "s:y", sourceId: "s", ref: "x", title: "same ref", text: "c" },
  ]);
  expect(c.identified).toBe(0);
});

test("conformance: a file connector's mail-shaped item carries the mail contract", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eden-conformance-"));
  try {
    writeFileSync(
      join(dir, "policy.eml"),
      "Subject: Updated travel policy\nFrom: Priya Raman <priya@company.example>\nTo: all-staff@company.example\n\nForwarding the policy.",
    );
    const s = new FileSource("files", "local files", { paths: [dir] });
    const page = await s.list(scope, undefined, 10, signal);
    expect(page.items.length).toBe(1);
    const c = measureConformance(page.items);
    expect(formatConformance(c)).toBe("identified 1/1, timed 1/1, authored 1/1, addressed 1/1, threadable 1/1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("conformance: a static source's document baseline is measured through the connector itself", async () => {
  const s = new StaticSource("docs", "reference docs", [
    { ref: "a", title: "plain note", text: "no metadata at all" },
    { ref: "b", title: "timed note", text: "with a date", updatedAt: 1733000000000 },
  ]);
  const items = await s.search({ scope, text: "note", entities: [], limit: 10 });
  expect(items.length).toBe(2);
  const c = measureConformance(items);
  expect(c.identified).toBe(1);
  expect(c.timed).toBe(0.5);
});

test("conformance: malformed timing metadata does not count as timed", () => {
  const c = measureConformance([
    { id: "s:a", sourceId: "s", ref: "a", title: "bad start", text: "x", meta: { start: "not a date" } },
    { id: "s:b", sourceId: "s", ref: "b", title: "nan", text: "x", updatedAt: Number.NaN },
  ]);
  expect(c.timed).toBe(0);
});
