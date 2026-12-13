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
  // The contract (`ContextItem`): the id is stable as `${sourceId}:${ref}` — the sync drops every item whose
  // sourceId is not the source's own, so a connector that ships them empty never indexes at all (D2307).
  expect(page.items[0]!.id).toBe("gmail:m1");
  expect(page.items[0]!.sourceId).toBe("gmail");
  expect(page.items[1]!.id).toBe("gmail:m2");
  expect(page.items[0]!.title).toBe("Dinner Friday");
  expect(page.items[0]!.text).toContain("Italian place at 8");
  expect(page.items[0]!.text).toContain("priya@example.com");
  expect(page.next).toBe("a:");

  const found = await s.search(
    { scope, text: "boarding pass", entities: [], limit: 3, window: { start: "2026-12-01", end: "2026-12-03" } },
    signal,
  );
  expect(found.length).toBeGreaterThan(0);
  const one = await s.fetch!("m1", scope, signal);
  expect(one!.id).toBe("gmail:m1");
  expect(one!.title).toBe("Dinner Friday");
  expect(await s.fetch!("missing", scope, signal)).toBeNull();
});

test("gmail: the search fans out and merges — multi-word matches ahead of single, the exact AND ahead of all (D2305)", async () => {
  const { fetcher } = fakeGoogle({
    // The AND query answers the exact match only; each word query answers its own.
    "q=sanjay+mehta+intro": { messages: [{ id: "exact" }] },
    "q=sanjay": { messages: [{ id: "noise1" }, { id: "multi" }, { id: "exact" }] },
    "q=mehta": { messages: [{ id: "multi" }, { id: "noise2" }] },
    "q=intro": { messages: [{ id: "multi" }, { id: "noise3" }] },
    "messages/exact": message("exact", "Intro reply", "the intro you asked about"),
    "messages/multi": message("multi", "Sanjay Mehta thread", "sanjay mehta on the intro"),
    "messages/noise1": message("noise1", "unrelated", "sanjay nowhere else"),
    "messages/noise2": message("noise2", "other", "mehta only"),
    "messages/noise3": message("noise3", "another", "intro only"),
  });
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  const items = await s.search({ text: "sanjay mehta intro", limit: 5 } as never, signal);
  // The exact AND hit first; the message three word-queries answered before the single-word noise.
  expect(items[0]!.title).toBe("Intro reply");
  expect(items[1]!.title).toBe("Sanjay Mehta thread");
  const noise = items.slice(2).map((it) => it.title);
  expect(noise).not.toContain("Intro reply");
  expect(items.length).toBeGreaterThan(2);
});

test("gmail: a one-word search is the single query it always was (no fan-out cost)", async () => {
  const { fetcher, calls } = fakeGoogle({
    "messages/m1": message("m1", "Poodle thread", "the model"),
    "q=poodle": { messages: [{ id: "m1" }] },
  });
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  const items = await s.search({ text: "poodle", limit: 5 } as never, signal);
  expect(items[0]!.title).toBe("Poodle thread");
  expect(calls.filter((c) => c.includes("messages?")).length).toBe(1);
});

test("gmail: the sync reads the sent folder first, then everything else once (D2302)", async () => {
  const { fetcher, calls } = fakeGoogle({
    "pageToken=sentmore": { messages: [{ id: "s2" }] },
    "labelIds=SENT": { messages: [{ id: "s1" }], nextPageToken: "sentmore" },
    "messages/m1": message("m1", "Inbox mail", "a newsletter"),
    "messages/s1": message("s1", "Sent one", "reaching out to an investor"),
    "messages/s2": message("s2", "Sent two", "following up"),
    [encodeURIComponent("-in:sent")]: { messages: [{ id: "m1" }] },
  });
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  const first = await s.list(scope, undefined, 10, signal);
  expect(first.items[0]!.title).toBe("Sent one");
  expect(calls.some((c) => c.includes("labelIds=SENT"))).toBe(true);
  expect(first.next).toBe("s:sentmore");
  const second = await s.list(scope, first.next ?? undefined, 10, signal);
  expect(second.items[0]!.title).toBe("Sent two");
  expect(second.next).toBe("a:");
  const third = await s.list(scope, second.next ?? undefined, 10, signal);
  expect(third.items[0]!.title).toBe("Inbox mail");
  expect(calls.some((c) => c.includes(encodeURIComponent("-in:sent")))).toBe(true);
  expect(third.next).toBeNull();
  // A pre-change cursor is a bare all-mail pageToken: an in-flight sync resumes where it was, never restarted.
  calls.length = 0;
  await s.list(scope, "legacytoken", 10, signal);
  expect(calls[0]).toContain("pageToken=legacytoken");
  expect(calls[0]).toContain(encodeURIComponent("-in:sent"));
});

test("gmail: an empty sent folder falls through to everything else in the same page (D2340)", async () => {
  // The sync reads an empty page as the listing's end, even one carrying the synthetic `a:` cursor, so the phase
  // change cannot ride an empty sent page: a user with no sent mail would never have their inbox read at all.
  const { fetcher, calls } = fakeGoogle({
    "labelIds=SENT": {},
    [encodeURIComponent("-in:sent")]: { messages: [{ id: "m1" }] },
    "messages/m1": message("m1", "Inbox mail", "a newsletter"),
  });
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  const page = await s.list(scope, undefined, 10, signal);
  expect(page.items[0]!.title).toBe("Inbox mail");
  expect(page.next).toBeNull();
  expect(page.coveredTo).toBeUndefined();
  expect(calls[0]).toContain("labelIds=SENT");
  expect(calls.some((c) => c.includes(encodeURIComponent("-in:sent")))).toBe(true);
});

test("gmail: the mailbox's tab classification reaches meta.category (D2342)", async () => {
  const promo = { ...message("m1", "Big sale", "deals inside"), labelIds: ["INBOX", "CATEGORY_PROMOTIONS"] };
  const personal = { ...message("m2", "Lunch?", "see you at one"), labelIds: ["INBOX", "CATEGORY_PERSONAL"] };
  const unlabelled = message("m3", "Plain", "no labels at all");
  const { fetcher } = fakeGoogle({
    "q=sale": { messages: [{ id: "m1" }] },
    "q=lunch": { messages: [{ id: "m2" }] },
    "q=plain": { messages: [{ id: "m3" }] },
    "messages/m1": promo,
    "messages/m2": personal,
    "messages/m3": unlabelled,
  });
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  const sale = await s.search({ text: "sale", limit: 5 } as never, signal);
  expect(sale[0]!.meta?.category).toBe("promotions");
  const lunch = await s.search({ text: "lunch", limit: 5 } as never, signal);
  expect(lunch[0]!.meta?.category).toBe("personal");
  const plain = await s.search({ text: "plain", limit: 5 } as never, signal);
  expect(plain[0]!.meta?.category).toBeUndefined();
});

test("gmail: recipients ride the item text so the index can find them (D2343)", async () => {
  const outbound = {
    ...message("m1", "reaching out", "hi, a fellow founder here"),
    labelIds: ["SENT"],
  };
  outbound.payload.headers.push({ name: "To", value: "Adam Rothenberg <adam@example.com>" });
  const massed = {
    ...message("m2", "broadcast", "hello all"),
    labelIds: ["INBOX"],
  };
  massed.payload.headers.push({ name: "To", value: "x@example.com, ".repeat(40) });
  const { fetcher } = fakeGoogle({
    "q=reaching": { messages: [{ id: "m1" }] },
    "q=broadcast": { messages: [{ id: "m2" }] },
    "messages/m1": outbound,
    "messages/m2": massed,
  });
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  const items = await s.search({ text: "reaching", limit: 5 } as never, signal);
  expect(items[0]!.text).toContain("To: Adam Rothenberg <adam@example.com>");
  const mass = await s.search({ text: "broadcast", limit: 5 } as never, signal);
  expect(mass[0]!.text).toContain("To: ");
  // The cap keeps a mass recipient list from crowding the body out of the text: 40 addresses in the
  // header, a bounded few in the text.
  const copies = mass[0]!.text.split("x@example.com").length - 1;
  expect(copies).toBeLessThan(20);
  expect(mass[0]!.text.length).toBeLessThan(8000);
  // The cap ends at a recipient boundary: no partial last address is indexed.
  const toLine = mass[0]!.text.split("\n").find((l) => l.startsWith("To: "))!;
  expect(toLine).toMatch(/x@example\.com$/);
  expect(mass[0]!.meta?.to).toMatch(/x@example\.com$/);
  expect(mass[0]!.meta?.to?.length).toBeLessThanOrEqual(500);
});

test("gmail: a body filling the text limit never truncates the header block away (review of D2343)", async () => {
  const long = message("m1", "Long read", "lorem ipsum dolor sit amet ".repeat(400));
  long.payload.headers.push({ name: "To", value: "Adam Rothenberg <adam@example.com>" });
  const { fetcher } = fakeGoogle({
    "q=long": { messages: [{ id: "m1" }] },
    "messages/m1": long,
  });
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  const items = await s.search({ text: "long", limit: 5 } as never, signal);
  expect(items[0]!.text.length).toBeLessThanOrEqual(8000);
  expect(items[0]!.text).toContain("To: Adam Rothenberg <adam@example.com>");
  expect(items[0]!.text).toContain("From: priya@example.com");
});

test("gmail: addressing stays in meta, with every delivered-to hop", async () => {
  const addressed = {
    id: "addressed",
    internalDate: "1733000000000",
    snippet: "Policy update",
    payload: {
      headers: [
        { name: "Subject", value: "Travel policy" },
        { name: "From", value: "ops@example.com" },
        { name: "To", value: "all@example.com" },
        { name: "Cc", value: "Priya <priya@example.com>" },
        { name: "Delivered-To", value: "forwarder@example.com" },
        { name: "Delivered-To", value: "kaiav@example.com" },
      ],
      body: { data: Buffer.from("The updated policy applies to every team.").toString("base64") },
    },
  };
  const { fetcher } = fakeGoogle({ "messages/addressed": addressed });
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  const item = await s.fetch!("addressed", scope, signal);
  expect(item!.meta).toEqual({
    to: "all@example.com",
    cc: "Priya <priya@example.com>",
    "delivered-to": "forwarder@example.com, kaiav@example.com",
    from: "ops@example.com",
  });
  expect(item!.meta!.deliveredTo).toBeUndefined();
  // The recipients ride the text for the index (D2343); the delivery hops — the user's own address noise —
  // stay out of it.
  expect(item!.text).toContain("all@example.com");
  expect(item!.text).toContain("priya@example.com");
  expect(item!.text).not.toContain("kaiav@example.com");
});

test("gmail: nested plain text wins, and html-only mail still carries its body", async () => {
  const encode = (text: string) => Buffer.from(text).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
  const nested = (id: string, parts: object[]) => ({
    id,
    internalDate: "1733000000000",
    snippet: "short snippet",
    payload: {
      mimeType: "multipart/alternative",
      headers: [{ name: "Subject", value: id }],
      parts,
    },
  });
  const { fetcher } = fakeGoogle({
    "messages/plain": nested("plain", [
      { mimeType: "text/plain", body: { data: encode("Plain decision: move launch to Tuesday.") } },
      { mimeType: "text/html", body: { data: encode("<p>HTML says the wrong day.</p>") } },
    ]),
    "messages/invalid": nested("invalid", [
      { mimeType: "text/html", body: { data: encode("<p>Still readable &#x110000; body.</p>") } },
    ]),
    "messages/html": nested("html", [
      {
        mimeType: "text/html",
        body: {
          data: encode(
            "<style>p{display:none}</style><p>Hi Priya,<br>Launch moves to <b>Tuesday</b> &amp; notes are attached.</p>",
          ),
        },
      },
    ]),
  });
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  const plain = await s.fetch!("plain", scope, signal);
  expect(plain!.text).toContain("Plain decision: move launch to Tuesday.");
  expect(plain!.text).not.toContain("wrong day");
  const html = await s.fetch!("html", scope, signal);
  expect(html!.text).toContain("Hi Priya,\nLaunch moves to Tuesday & notes are attached.");
  expect(html!.text).not.toContain("display:none");
  const invalid = await s.fetch!("invalid", scope, signal).catch(() => null);
  expect(invalid).not.toBeNull();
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
  expect(page.items[0]!.id).toBe("cal:e1");
  expect(page.items[0]!.sourceId).toBe("cal");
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

test("a 401 with refresh credentials renews the token and retries once", async () => {
  const calls: { url: string; auth?: string }[] = [];
  let expired = true;
  const fetcher: GoogleFetch = async (url, init) => {
    calls.push({ url, auth: (init?.headers as Record<string, string>)?.authorization });
    if (url.includes("oauth2.googleapis.com/token")) {
      expired = false;
      return new Response(JSON.stringify({ access_token: "fresh-tok", expires_in: 3600 }), { status: 200 });
    }
    if (expired) return new Response("unauthorized", { status: 401 });
    return new Response(JSON.stringify({ messages: [{ id: "m1" }] }), { status: 200 });
  };
  const s = new GmailSource("gmail", "mail", {
    tokens: { accessToken: "stale-tok", refreshToken: "r", clientId: "c", clientSecret: "sec" },
    fetcher,
  });
  const page = await s.list(scope, undefined, 5, signal);
  expect(page.items.length).toBe(1);
  expect(calls.filter((c) => c.url.includes("oauth2.googleapis.com/token")).length).toBe(1);
  expect(calls.at(-1)!.auth).toBe("Bearer fresh-tok");
});

test("a failed re-read of a message whose id contains 404 is not mistaken for deletion", async () => {
  const fetcher: GoogleFetch = async (url) => {
    if (url.includes("messages/nope404nope")) return new Response("quota", { status: 429 });
    return new Response("not found", { status: 404 });
  };
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  await expect(s.fetch!("nope404nope", scope, signal)).rejects.toThrow();
  expect(await s.fetch!("really-missing", scope, signal)).toBeNull();
});

test("calendar fetch treats Google's 410 as a deletion", async () => {
  const fetcher: GoogleFetch = async () => new Response("gone", { status: 410 });
  const s = new CalendarSource("cal", "calendar", { tokens: { accessToken: "tok" }, fetcher });
  expect(await s.fetch!("deleted-event", scope, signal)).toBeNull();
});

test("calendar items carry meta.start so the day index seats them", async () => {
  const { fetcher } = fakeGoogle({
    events: {
      items: [
        {
          id: "ev1",
          summary: "Dentist",
          start: { dateTime: "2026-12-02T09:00:00Z" },
          end: { dateTime: "2026-12-02T10:00:00Z" },
          updated: "2026-11-30T00:00:00Z",
        },
      ],
    },
  });
  const s = new CalendarSource("cal", "calendar", { tokens: { accessToken: "tok" }, fetcher });
  const page = await s.list(scope, undefined, 5, signal);
  expect(page.items[0]!.meta?.start).toBe("2026-12-02T09:00:00Z");
});

test("calendar attendees ride meta.people: the user's own chair kept, a decline left out (D2337)", async () => {
  const { fetcher } = fakeGoogle({
    events: {
      items: [
        {
          id: "ev2",
          summary: "Investor catchup",
          start: { dateTime: "2026-12-02T09:00:00Z" },
          updated: "2026-11-30T00:00:00Z",
          attendees: [
            { email: "kaiav@example.com", displayName: "Kaiav Nihalani", self: true },
            { email: "ellen@example.com", displayName: "Ellen Chisa" },
            { email: "noah@example.com", responseStatus: "declined" },
          ],
        },
      ],
    },
  });
  const s = new CalendarSource("cal", "calendar", { tokens: { accessToken: "tok" }, fetcher });
  const page = await s.list(scope, undefined, 5, signal);
  const people = page.items[0]!.meta?.people ?? "";
  // The user stays in: the evidenced identity is read off this list, and events naming only guests would
  // teach a recurring guest as the owner. A decline is no participant.
  expect(people).toContain("Kaiav Nihalani <kaiav@example.com>");
  expect(people).toContain("Ellen Chisa <ellen@example.com>");
  expect(people).not.toContain("noah@example.com");
});

test("a windowed search shifts the day boundaries by the user's offset", async () => {
  const calls: string[] = [];
  const fetcher: GoogleFetch = async (url) => {
    calls.push(url);
    return new Response(JSON.stringify({ items: [] }), { status: 200 });
  };
  const s = new CalendarSource("cal", "calendar", { tokens: { accessToken: "tok" }, fetcher });
  await s.search(
    { scope, text: "", entities: [], limit: 3, window: { start: "2026-12-02", end: "2026-12-03", offsetMinutes: 60 } },
    signal,
  );
  const url = decodeURIComponent(calls[0]!);
  // Midnight local in UTC+1 is 23:00 UTC the previous day.
  expect(url).toContain("timeMin=2026-12-01T23:00:00.000Z");
  expect(url).toContain("timeMax=2026-12-02T23:00:00.000Z");
});

test("gmail: a quota-refused batch is retried and the page completes", async () => {
  // D2271: the per-minute unit budget refuses bursts past it with a bare 403; the read must wait and retry,
  // not take the page down — before the retry the first refusal ended the backfill at the first cursor.
  let refusals = 0;
  const calls: string[] = [];
  const fetcher: GoogleFetch = async (url) => {
    calls.push(url);
    if (url.includes("messages/m1") && refusals === 0) {
      refusals++;
      return new Response(JSON.stringify({ error: { code: 403, message: "Quota exceeded" } }), { status: 403 });
    }
    if (url.includes("messages?maxResults"))
      return new Response(JSON.stringify({ messages: [{ id: "m1" }, { id: "m2" }] }), { status: 200 });
    if (url.includes("messages/m1"))
      return new Response(JSON.stringify(message("m1", "Dinner Friday", "Italian at 8?")), { status: 200 });
    if (url.includes("messages/m2"))
      return new Response(JSON.stringify(message("m2", "Flight", "Your boarding pass")), { status: 200 });
    return new Response("not found", { status: 404 });
  };
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  const page = await s.list(scope, undefined, 10, signal);
  expect(refusals).toBe(1);
  expect(page.items.length).toBe(2);
  expect(page.items.map((i) => i.title)).toContain("Dinner Friday");
});

test("gmail: list caps the page at fifty so a quota-paced page fits the backfill deadline", async () => {
  // D2271's margin: a hundred-message page is ~125 s of pacing at 4 units a second — past the 180 s deadline
  // once reads cost anything at all, and a timed-out page re-bills every unit. Fifty is ~60 s.
  const { fetcher, calls } = fakeGoogle({
    "messages?maxResults": { messages: [{ id: "m1" }] },
    "messages/m1": message("m1", "Hi", "body"),
  });
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  await s.list(scope, undefined, 100, signal);
  const list = calls.find((c) => c.includes("messages?maxResults"));
  expect(list).toContain("maxResults=50");
});

test("gmail: the sent phase reports the walk's honest coverage; the everything-else pages derive it from their items (D2339)", async () => {
  // The composite walk fills the sent slice of the calendar first, so a sent page's deepest item is no depth a
  // question may rely on — the coverage report says the walk has covered nothing completely yet (down to now).
  // Once the walk turns to everything else, the page IS the contiguous listing and no override is needed.
  const { fetcher } = fakeGoogle({
    "messages?maxResults": { messages: [{ id: "m1" }], nextPageToken: "tok2" },
    "messages/m1": message("m1", "Hi", "body"),
  });
  const s = new GmailSource("gmail", "mail", { tokens: { accessToken: "tok" }, fetcher });
  const before = Date.now();
  const sent = await s.list(scope, undefined, 10, signal);
  expect(sent.coveredTo).toBeGreaterThanOrEqual(before);
  expect(sent.next).toBe("s:tok2");

  const rest = await s.list(scope, "a:tok9", 10, signal);
  expect(rest.coveredTo).toBeUndefined();
});
