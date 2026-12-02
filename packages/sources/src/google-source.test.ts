import { expect, test } from "bun:test";
import type { Scope } from "@eden/protocol";
import { CalendarSource, GmailSource, type GoogleFetch } from "./google-source";

const scope: Scope = { tenantId: "t", userId: "u" };
const signal = AbortSignal.timeout(5000);

/** A fake Google endpoint: routes by URL substring, answers the canned body, records the calls. */
function fakeGoogle(routes: Record<string, unknown>): { fetcher: GoogleFetch; calls: string[] } {
  const calls: string[] = [];
  const fetcher: GoogleFetch = async (url) => {
    calls.push(url);
    for (const [match, body] of Object.entries(routes)) {
      if (url.includes(match)) return new Response(JSON.stringify(body), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetcher, calls };
}

const message = (id: string, subject: string, body: string, date = "1733000000000") => ({
  id,
  internalDate: date,
  snippet: body.slice(0, 40),
  payload: {
    headers: [
      { name: "Subject", value: subject },
      { name: "From", value: "priya@example.com" },
    ],
    body: { data: Buffer.from(body).toString("base64").replace(/\+/g, "-").replace(/\//g, "_") },
  },
});

test("gmail: list hydrates messages newest-first, search passes a window, fetch finds by ref", async () => {
  const { fetcher } = fakeGoogle({
    "messages?maxResults": { messages: [{ id: "m1" }, { id: "m2" }] },
    "messages/m1": message("m1", "Dinner Friday", "Shall we do the Italian place at 8?"),
    "messages/m2": message("m2", "Flight", "Your boarding pass"),
  });
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  const page = await s.list(scope, undefined, 10, signal);
  expect(page.items.length).toBe(2);
  expect(page.items[0]!.title).toBe("Dinner Friday");
  expect(page.items[0]!.text).toContain("Italian place at 8");
  expect(page.items[0]!.text).toContain("priya@example.com");
  expect(page.next).toBeNull();

  const found = await s.search(
    { scope, text: "boarding pass", entities: [], limit: 3, window: { start: "2026-12-01", end: "2026-12-03" } },
    signal,
  );
  expect(found.length).toBeGreaterThan(0);
  const one = await s.fetch!("m1", scope, signal);
  expect(one!.title).toBe("Dinner Friday");
  expect(await s.fetch!("missing", scope, signal)).toBeNull();
});

test("gmail: search encodes after:/before: in gmail date format", async () => {
  const { fetcher, calls } = fakeGoogle({ messages: { messages: [] } });
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  await s.search(
    { scope, text: "x", entities: [], limit: 1, window: { start: "2026-12-01", end: "2026-12-03" } },
    signal,
  );
  const q = decodeURIComponent(calls.find((c) => c.includes("messages?"))!).replace(/\+/g, " ");
  expect(q).toContain("after:2026/12/01");
  expect(q).toContain("before:2026/12/03");
});

test("calendar: lists windowed events, honours listsByTime, fetch reports cancelled as gone", async () => {
  const event = {
    id: "e1",
    summary: "Lunch with Priya",
    description: "The new place",
    start: { dateTime: "2026-12-02T12:30:00Z" },
    updated: "2026-11-30T09:00:00Z",
    attendees: [{ email: "priya@example.com" }],
  };
  const { fetcher, calls } = fakeGoogle({
    "events?": { items: [event] },
    "events/e1": event,
    "events/gone": { id: "gone", status: "cancelled" },
  });
  const s = new CalendarSource("cal", "calendar", { tokens: { accessToken: "tok" }, fetcher });
  expect(s.listsByTime).toBe(true);
  expect(s.callPriced).toBe(false);
  const page = await s.list(scope, undefined, 10, signal);
  expect(page.items.length).toBe(1);
  expect(page.items[0]!.title).toBe("Lunch with Priya");
  expect(page.items[0]!.text).toContain("The new place");
  expect(page.items[0]!.text).toContain("priya@example.com");
  const listed = await s.search(
    { scope, text: "", entities: [], limit: 5, window: { start: "2026-12-01", end: "2026-12-03" } },
    signal,
  );
  expect(listed.length).toBe(1);
  expect(calls.some((c) => c.includes("timeMin=2026-12-01"))).toBe(true);
  expect(await s.fetch!("gone", scope, signal)).toBeNull();
  expect((await s.fetch!("e1", scope, signal))!.title).toBe("Lunch with Priya");
});

test("an expired token is renewed once, with the refresh credentials the host minted it under", async () => {
  let tokenCalls = 0;
  const authed: string[] = [];
  const fetcher: GoogleFetch = async (url, init) => {
    if (url.includes("oauth2.googleapis.com/token")) {
      tokenCalls++;
      const body = init?.body as URLSearchParams;
      expect(body.get("grant_type")).toBe("refresh_token");
      expect(body.get("refresh_token")).toBe("rt");
      expect(body.get("client_id")).toBe("cid");
      return new Response(JSON.stringify({ access_token: "fresh", expires_in: 3600 }), { status: 200 });
    }
    authed.push((init?.headers as Record<string, string>)?.authorization ?? "");
    return new Response(JSON.stringify({ messages: [] }), { status: 200 });
  };
  const s = new GmailSource("gmail", "mail", {
    tokens: {
      accessToken: "stale",
      refreshToken: "rt",
      clientId: "cid",
      clientSecret: "cs",
      expiresAt: Date.now() - 1000,
    },
    fetcher,
  });
  await s.search({ scope, text: "x", entities: [], limit: 1 }, signal);
  await s.search({ scope, text: "y", entities: [], limit: 1 }, signal);
  expect(tokenCalls).toBe(1);
  expect(authed).toEqual(["Bearer fresh", "Bearer fresh"]);
});
