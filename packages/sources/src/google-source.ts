/**
 * Google sources (gmail, calendar) the host product's own OAuth feeds: the user already granted the product
 * Gmail/Calendar access, so Eden never runs an OAuth flow of its own — the host injects the tokens it holds into
 * the user's source spec, as it does an MCP server's headers (D108). An access token alone works for as long as it
 * lives; with the refresh token and the client credentials the host minted it with, the source renews it itself.
 *
 * No client library: the servers ship without production npm dependencies (D1705), and the read surface here is
 * three endpoints. Quota is the platform's own, not a billed connector plan, so `callPriced` is false.
 */
import { type ContextItem, itemId, type Scope } from "@eden/protocol";
import type { ListPage, SearchQuery, Source } from "./source";

export interface GoogleTokens {
  accessToken: string;
  /** With `clientId`/`clientSecret`: the source renews the access token itself when it expires. */
  refreshToken?: string;
  clientId?: string;
  clientSecret?: string;
  /** Epoch ms the access token dies; absent, it is used until a 401 says otherwise. */
  expiresAt?: number;
}

/** Tests inject their own; production uses the global fetch. */
export type GoogleFetch = (url: string, init?: RequestInit) => Promise<Response>;

interface GoogleApiOptions {
  tokens: GoogleTokens;
  fetcher?: GoogleFetch;
}

/** Renews the access token when it can, once at a time; a source without refresh credentials uses what it was given. */
class TokenProvider {
  private current: string;
  private expiresAt: number;
  private renewing: Promise<string> | null = null;
  constructor(
    private readonly tokens: GoogleTokens,
    private readonly fetcher: GoogleFetch,
  ) {
    this.current = tokens.accessToken;
    this.expiresAt = tokens.expiresAt ?? Number.POSITIVE_INFINITY;
  }

  get renewable(): boolean {
    return !!(this.tokens.refreshToken && this.tokens.clientId && this.tokens.clientSecret);
  }

  /** Forces a renewal now, whatever the expiry says — the answer to a 401 on a token whose expiry was unknown. */
  async renew(): Promise<void> {
    if (!this.renewable) return;
    this.expiresAt = 0;
    await this.token();
  }

  async token(): Promise<string> {
    // A minute's margin: a call in flight when the token dies fails either way, and renewing early costs nothing.
    if (Date.now() < this.expiresAt - 60_000) return this.current;
    if (!this.renewable) return this.current;
    this.renewing ??= (async () => {
      try {
        const r = await this.fetcher("https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: this.tokens.refreshToken!,
            client_id: this.tokens.clientId!,
            client_secret: this.tokens.clientSecret!,
          }),
        });
        if (!r.ok) throw new Error(`google token refresh: ${r.status}`);
        const body = (await r.json()) as { access_token: string; expires_in?: number };
        this.current = body.access_token;
        this.expiresAt = Date.now() + (body.expires_in ?? 3600) * 1000;
        return this.current;
      } finally {
        this.renewing = null;
      }
    })();
    return this.renewing;
  }
}

async function googleGet(
  provider: TokenProvider,
  fetcher: GoogleFetch,
  url: string,
  signal: AbortSignal,
): Promise<unknown> {
  // The status rides the error as a property: ids are opaque base64url and can contain "404" as digits, so
  // matching the message text would read any failure on such an id as a deletion.
  const fail = (r: Response) =>
    Object.assign(new Error(`google: ${r.status} for ${url.split("?")[0]}`), { status: r.status });
  const send = async (token: string) => fetcher(url, { headers: { authorization: `Bearer ${token}` }, signal });
  let r = await send(await provider.token());
  // A token without a known expiry is used until Google rejects it; with refresh credentials that is the cue to
  // renew and try once more, rather than every read failing until the host pushes a fresh spec.
  if (r.status === 401 && provider.renewable) {
    await provider.renew();
    r = await send(await provider.token());
  }
  if (!r.ok) throw fail(r);
  return r.json();
}

export const googleStatus = (e: unknown): number | undefined =>
  e instanceof Error ? (e as Error & { status?: number }).status : undefined;

/**
 * Gmail's quota is costed per call against the per-minute per-user budget the sync's per-call pacing cannot see
 * inside `list` — 6,000 units a minute in the published table, where a `messages.get` at `format=full` (what the
 * index reads) is 60 units, not the five the first costing assumed (D2308). At that cost the original 4-units-a-
 * second bucket read four messages a minute while believing it read forty-eight, and every 403's retry re-burned
 * the same units — the death spiral a fresh user's first sync measured as hours. The bucket now mirrors the real
 * budget: 95 units a second (5,700 a minute, a small margin under the table's 6,000 for the project's other
 * readers) to a 570-unit ceiling, so sustained reading settles at a hundred messages a minute — the thirty-day
 * horizon of a real 16k mailbox in a quarter of an hour, not never. It is module-shared because the budget is per
 * user, not per source instance.
 */
class QuotaBucket {
  private units = 570;
  private at = Date.now();
  private chain: Promise<void> = Promise.resolve();

  private refill(): void {
    const now = Date.now();
    this.units = Math.min(570, this.units + ((now - this.at) / 1_000) * 95);
    this.at = now;
  }

  /** Waits until `cost` units are in the bucket and takes them; waits serialize so parallel batches each pay. */
  take(cost: number): Promise<void> {
    this.chain = this.chain.then(
      () =>
        new Promise<void>((resolve) => {
          const check = () => {
            this.refill();
            if (this.units >= cost) {
              this.units -= cost;
              resolve();
            } else {
              setTimeout(check, Math.max(100, ((cost - this.units) / 95) * 1_000));
            }
          };
          check();
        }),
    );
    return this.chain;
  }

  /** Google said quota anyway (the burst model is approximate): empty the bucket so the next reads wait longest. */
  quota(): void {
    this.units = 0;
  }
}

const gmailQuota = new QuotaBucket();

interface GmailMessage {
  id: string;
  internalDate?: string;
  snippet?: string;
  labelIds?: string[];
  payload?: {
    headers?: { name: string; value: string }[];
    body?: { data?: string };
    parts?: GmailPart[];
  };
}
interface GmailPart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPart[];
}

function base64url(data: string): string {
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

function htmlEntities(text: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  const point = (n: number) =>
    n >= 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "�";
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => point(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => point(Number(dec)))
    .replace(/&([a-z]+);/gi, (all, name) => named[name.toLowerCase()] ?? all);
}

/** Readable text from one HTML part: no layout, no markup, and no script/style contents. */
function htmlText(html: string): string {
  return htmlEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li|tr|table|blockquote|h[1-6])>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, 8000);
}

function gmailPartText(part: GmailPart | undefined, html: boolean): string {
  if (!part) return "";
  const wanted = html ? "text/html" : "text/plain";
  if ((!part.mimeType && !html && part.body?.data) || part.mimeType === wanted) {
    const text = part.body?.data ? base64url(part.body.data) : "";
    if (text) return html ? htmlText(text) : text;
  }
  for (const p of part.parts ?? []) {
    const found = gmailPartText(p, html);
    if (found) return found;
  }
  return "";
}

function gmailBody(part: GmailPart | undefined): string {
  // Plain text is canonical when both exist; many real mailers send HTML-only, and dropping that body leaves
  // retrieval with a generated snippet rather than what the sender actually wrote.
  return gmailPartText(part, false) || gmailPartText(part, true);
}

function gmailItem(m: GmailMessage, sourceId: string): ContextItem {
  const headers = m.payload?.headers ?? [];
  const headerAll = (name: string) =>
    headers
      .filter((h) => h.name.toLowerCase() === name)
      .map((h) => h.value ?? "")
      .filter(Boolean)
      .join(", ");
  const header = (name: string) => headers.find((h) => h.name.toLowerCase() === name)?.value ?? "";
  const body = gmailBody(m.payload);
  // The recipients ride the text exactly as the sender does (D2343): the index reads only title and text, so
  // the one-sided header made the answer to "what do I know about X" unfindable in every thread the user
  // started — measured live on a real mailbox, the recipient's exact surname returned nothing though the
  // thread sat in the copy, while first-name noise seated instead. A term saturating every mail (the user's
  // own address on inbound) is idf noise by construction; the cap keeps a mass recipient list from crowding
  // the body.
  // The cap ends at a recipient boundary: a partial last entry indexes a fragment of a name or address —
  // matching the wrong recipient and missing the actual one — for no recipient gained.
  const capList = (v: string, max: number) => {
    if (v.length <= max) return v;
    const cut = v.slice(0, max);
    const last = cut.lastIndexOf(",");
    return last > 0 ? cut.slice(0, last) : cut;
  };
  const toLine = capList(headerAll("to"), 200);
  const ccLine = capList(headerAll("cc"), 200);
  // A cap must not cut the address away: the domain is the header's most searched-for term (review of D2343),
  // so an over-long value keeps its angle address and yields the bytes to it.
  const capAddressed = (v: string, max: number) => {
    if (v.length <= max) return v;
    const addr = v.match(/<([^<>\s]+)>\s*$/)?.[1];
    if (addr !== undefined && addr.length + 3 < max) return `${v.slice(0, max - addr.length - 3)} <${addr}>`;
    return v.slice(0, max);
  };
  // The header block's bytes are reserved before the body's: a long body must not truncate the tail away —
  // the sender, the recipients and the date are the text's whole indexing of who and when (review of D2343).
  const tail = [
    `\nFrom: ${capAddressed(header("from"), 200)}`,
    toLine ? `To: ${toLine}` : "",
    ccLine ? `Cc: ${ccLine}` : "",
    header("date") ? `Date: ${header("date").slice(0, 60)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const text = `${(body || m.snippet || "").slice(0, Math.max(0, 8000 - tail.length))}${tail}`;
  // Addressing is the one signal that separates a broadcast the user's life is governed by (their own
  // travel policy, sent to them) from same-genre noise (another team's, a forwarded look-alike): content
  // cannot tell them apart, but who the item was addressed to can. It rides in meta as well as text so
  // retrieval wording reaches it and the discrimination layers can read it structurally.
  const meta: Record<string, string> = {};
  for (const [key, name] of [
    ["to", "to"],
    ["cc", "cc"],
    ["delivered-to", "delivered-to"],
    // `from`: the sender position rides structured so retrieval reads it without reparsing — the body-first
    // text carries the same line at its tail, outside the header block a text parse can trust (D2225).
    ["from", "from"],
  ] as const) {
    // All of them, not the first: a forwarded item carries one Delivered-To per hop, and the delivery
    // that reached the user can sit in any of them.
    const value = headerAll(name);
    // Recipient lists cap at their boundary exactly as the text's do: a fragment in meta is not a recipient.
    if (value) meta[key] = key === "to" || key === "cc" ? capList(value, 500) : value.slice(0, 500);
  }
  // The mailbox's own tab classification (D2342): Gmail labels every message CATEGORY_PROMOTIONS, _SOCIAL,
  // _UPDATES or _FORUMS — the bulk verdict its classifier already computed, free inside the full fetch. The
  // engine's bulk hygiene (D34) reads exactly this key, and unlabelled connectors never populate it.
  const category = (m.labelIds ?? []).find((l) => l.startsWith("CATEGORY_"));
  if (category) meta.category = category.slice("CATEGORY_".length).toLowerCase();
  return {
    id: itemId(sourceId, m.id),
    sourceId,
    ref: m.id,
    title: header("subject") || "(no subject)",
    text,
    url: `https://mail.google.com/mail/u/0/#all/${m.id}`,
    updatedAt: m.internalDate ? Number(m.internalDate) : undefined,
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  };
}

/** The credential and fetch plumbing every Google API source uses. */
abstract class GoogleApiSource {
  readonly callPriced = false;
  readonly fetchReportsGone = true;
  readonly fetchesById = true;
  protected readonly provider: TokenProvider;
  protected readonly fetcher: GoogleFetch;

  constructor(
    readonly id: string,
    readonly description: string,
    options: GoogleApiOptions,
  ) {
    this.provider = new TokenProvider(options.tokens, options.fetcher ?? ((u, i) => fetch(u, i)));
    this.fetcher = options.fetcher ?? ((u, i) => fetch(u, i));
  }
}

/** Gmail read-only. `list` pages newest-first as the sync expects; `search` maps the cue to Gmail's own query. */
function gmailListPage(cursor: string | undefined, limit: number): { params: URLSearchParams; phase: "sent" | "all" } {
  const phased = cursor?.match(/^(s|a):(.*)$/s);
  const phase = !cursor || phased?.[1] === "s" ? "sent" : "all";
  const token = phased ? phased[2] || undefined : cursor;
  // Fifty a page, not the caller's hundred: the page's hydration is quota-paced (D2271, D2308), so a
  // hundred-message page is minutes of pacing against the backfill's 180 s deadline — pages timed out at the
  // margin and the retry re-billed every unit already spent. Fifty is ~30 s of budget, comfortably inside the
  // deadline; the extra list call is 5 units against hundreds for the hydration.
  const params = new URLSearchParams({ maxResults: String(Math.min(limit, 50)) });
  if (phase === "sent") params.set("labelIds", "SENT");
  else params.set("q", "-in:sent");
  if (token) params.set("pageToken", token);
  return { params, phase };
}

function gmailListNext(phase: "sent" | "all", nextPageToken: string | undefined): string | null {
  if (phase === "sent") return nextPageToken ? `s:${nextPageToken}` : "a:";
  return nextPageToken ? `a:${nextPageToken}` : null;
}

export class GmailSource extends GoogleApiSource implements Source {
  readonly kind = "gmail";

  private async message(id: string, signal: AbortSignal): Promise<GmailMessage | null> {
    try {
      return (await googleGet(
        this.provider,
        this.fetcher,
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=full`,
        signal,
      )) as GmailMessage;
    } catch (e) {
      if (googleStatus(e) === 404) return null;
      throw e;
    }
  }

  private async hydrate(ids: string[], signal: AbortSignal): Promise<ContextItem[]> {
    const out: ContextItem[] = [];
    // Eight at a time, paced: the batch's units come out of a per-minute budget the caller cannot see (D2271). A
    // batch that hits the quota waits the pacer's backoff out and tries again — the items already read stay read;
    // only a batch that keeps failing after the retry takes the page down with it.
    for (let i = 0; i < ids.length; i += 8) {
      const slice = ids.slice(i, i + 8);
      let batch: (GmailMessage | null)[] | null = null;
      for (let attempt = 0; attempt < 3 && batch === null; attempt++) {
        await gmailQuota.take(slice.length * 60);
        try {
          batch = await Promise.all(slice.map((id) => this.message(id, signal)));
        } catch (e) {
          if (googleStatus(e) === 403 && attempt < 2) {
            gmailQuota.quota();
            continue;
          }
          throw e;
        }
      }
      for (const m of batch ?? []) if (m) out.push(gmailItem(m, this.id));
    }
    return out;
  }

  async list(_scope: Scope, cursor: string | undefined, limit: number, signal: AbortSignal): Promise<ListPage> {
    // Sent first, then the rest (D2302): who-I've-contacted questions dominate a fresh user's first run, and their
    // answers sit in the sent folder — measured on a real 16k mailbox, the plain newest-first walk's first hundred
    // items were only 40% sent, so the folder's coverage lagged the inbox's noise by half again. The cursor carries
    // the phase: `s:` pages the sent label, `a:` everything else (`-in:sent`, so the second phase never re-bills
    // hydration for what the first already read); a bare cursor is a pre-change pageToken and resumes the old
    // all-mail walk, so an in-flight sync's state survives the upgrade.
    let { params, phase } = gmailListPage(cursor, limit);
    let page = (await googleGet(
      this.provider,
      this.fetcher,
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?${params}`,
      signal,
    )) as { messages?: { id: string }[]; nextPageToken?: string };
    if (phase === "sent" && (page.messages ?? []).length === 0 && !page.nextPageToken) {
      // An empty sent folder cannot be returned as its own page: the sync reads an empty page as the listing's
      // end, synthetic `a:` cursor or not, and the mailbox's everything-else phase would never begin.
      ({ params, phase } = gmailListPage("a:", limit));
      page = (await googleGet(
        this.provider,
        this.fetcher,
        `https://gmail.googleapis.com/gmail/v1/users/me/messages?${params}`,
        signal,
      )) as { messages?: { id: string }[]; nextPageToken?: string };
    }
    const items = await this.hydrate(
      (page.messages ?? []).map((m) => m.id),
      signal,
    );
    // The coverage the page honestly establishes (D2339): the sent phase fills one sparse slice of the calendar,
    // so its deepest item is no depth at all for a question about the mail generally — the inbox's half of every
    // one of those days is still unread. Complete coverage begins only where the everything-else phase has
    // passed, so a sent page covers down to now (nothing yet) and a non-sent page derives from its items. The
    // depth line and the horizon both read the honest number: the backfill reads the sent folder whole before the
    // horizon can cut on a stray deep one, which is the sent-first design's cost honestly paid.
    const coveredTo = phase === "sent" ? Date.now() : undefined;
    return { items, next: gmailListNext(phase, page.nextPageToken), ...(coveredTo !== undefined ? { coveredTo } : {}) };
  }

  async search(query: SearchQuery, signal: AbortSignal): Promise<ContextItem[]> {
    // Gmail's own query syntax, but never one AND of every word (D2305): measured on a real mailbox, the AND of a
    // request's content words reaches nothing — question-frame words (`contacted`, `mentioning`) do not appear in
    // mail literally, and a paraphrase is not the mail's wording, so one absent word zeroes the whole search — and
    // the OR-group extreme floods the bounded window with recent noise, the old gold never hydrated. The recall is
    // in the source: single words reach everything. So the search fans out — the AND query first (when it hits, the
    // match is exact and ranks first), then the most distinctive words one query each, merging by how many queries
    // a message answered. Longer words are the rarer ones, and four word-queries bound the fan-out's list calls.
    const words = [...new Set(query.text.trim().split(/\s+/).filter(Boolean))].slice(0, 12);
    const windowParts: string[] = [];
    if (query.window) {
      windowParts.push(`after:${query.window.start.replaceAll("-", "/")}`);
      windowParts.push(`before:${query.window.end.replaceAll("-", "/")}`);
    }
    const windowSuffix = windowParts.length > 0 ? ` ${windowParts.join(" ")}` : "";
    const queries: { q: string; weight: number }[] = [];
    if (words.length > 0) queries.push({ q: words.join(" ") + windowSuffix, weight: words.length + 1 });
    const distinctive = words.length > 1 ? [...words].sort((a, b) => b.length - a.length).slice(0, 4) : [];
    for (const w of distinctive) queries.push({ q: `${w}${windowSuffix}`, weight: 1 });
    if (queries.length === 0) queries.push({ q: windowParts.join(" "), weight: 1 });
    // Every query lists at once: the calls are cheap beside the hydration, and the merge only needs their ids.
    const listings = await Promise.all(
      queries.map(async ({ q }) => {
        const params = new URLSearchParams({ maxResults: String(Math.min(query.limit * 4, 50)), q });
        const page = (await googleGet(
          this.provider,
          this.fetcher,
          `https://gmail.googleapis.com/gmail/v1/users/me/messages?${params}`,
          signal,
        )) as { messages?: { id: string }[] };
        return page.messages ?? [];
      }),
    );
    // Merge: a message scores the weights of every query it answered, ties broken by the earliest position it
    // holds in any listing — the exact match ahead of the word matches, the multi-word ahead of the single.
    const score = new Map<string, number>();
    const firstAt = new Map<string, number>();
    listings.forEach((messages, k) => {
      messages.forEach((m, at) => {
        score.set(m.id, (score.get(m.id) ?? 0) + queries[k]!.weight);
        const pos = firstAt.get(m.id);
        if (pos === undefined || at < pos) firstAt.set(m.id, at);
      });
    });
    const merged = [...score.keys()].sort((a, b) => score.get(b)! - score.get(a)! || firstAt.get(a)! - firstAt.get(b)!);
    const items = await this.hydrate(merged.slice(0, query.limit * 2), signal);
    return items.slice(0, query.limit * 2);
  }

  async fetch(ref: string, _scope: Scope, signal: AbortSignal): Promise<ContextItem | null> {
    const m = await this.message(ref, signal);
    return m ? gmailItem(m, this.id) : null;
  }
}

interface CalendarEvent {
  id: string;
  summary?: string;
  description?: string;
  location?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  updated?: string;
  status?: string;
  attendees?: { email: string; displayName?: string; self?: boolean; responseStatus?: string }[];
  htmlLink?: string;
}

function calendarItem(e: CalendarEvent, ref: string, sourceId: string): ContextItem {
  const when = e.start?.dateTime ?? e.start?.date ?? "";
  const text = [
    e.description ?? "",
    when ? `\nWhen: ${when}${e.end?.dateTime ? ` to ${e.end.dateTime}` : ""}` : "",
    e.location ? `Where: ${e.location}` : "",
    e.attendees?.length ? `With: ${e.attendees.map((a) => a.email).join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 8000);
  const start = e.start?.dateTime ?? e.start?.date;
  // Who the event gathers, as structure (D2337): the same "Display Name <email>" entries the MCP layer writes —
  // in text alone the contact enumeration reads only capitalised names, and a bare-address attendee list is no
  // names at all. The user's own chair stays in: the evidenced identity is read off this list, and a copy whose
  // events name only guests would learn a recurring guest as the owner. A decline is no participant.
  const people = (e.attendees ?? [])
    .filter((a) => a.email && a.responseStatus !== "declined")
    .map((a) => (a.displayName ? `${a.displayName} <${a.email}>` : a.email!))
    .slice(0, 30)
    .join("; ");
  const meta: Record<string, string> = {
    ...(start ? { start } : {}),
    ...(e.end?.dateTime || e.end?.date ? { end: (e.end?.dateTime ?? e.end?.date)! } : {}),
    ...(people ? { people } : {}),
  };
  return {
    id: itemId(sourceId, ref),
    sourceId,
    ref,
    title: e.summary ?? "(no title)",
    text,
    url: e.htmlLink,
    updatedAt: e.updated ? Date.parse(e.updated) : undefined,
    // The cache's day index seats events by meta.start; without it a synced calendar answers no agenda lookup.
    // meta.end keeps clash probes off the text scan, which misreads an ISO end's seconds as a clock time.
    meta: Object.keys(meta).length > 0 ? meta : undefined,
  };
}

/**
 * Calendar read-only, the primary calendar. `listsByTime`: a windowed query lists what starts in it even with no
 * matching words (D44 — "what's on today" is a listing, not a search). Events are read ±90 days around now for the
 * sync's listing and inside the query's window for a search: a personal calendar stays small either way.
 */
export class CalendarSource extends GoogleApiSource implements Source {
  readonly kind = "calendar";
  readonly listsByTime = true;

  private async events(params: URLSearchParams, signal: AbortSignal): Promise<CalendarEvent[]> {
    const out: CalendarEvent[] = [];
    for (let pages = 0; pages < 20; pages++) {
      const page = (await googleGet(
        this.provider,
        this.fetcher,
        `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`,
        signal,
      )) as { items?: CalendarEvent[]; nextPageToken?: string };
      out.push(...(page.items ?? []).filter((e) => e.status !== "cancelled"));
      if (!page.nextPageToken) return out;
      params.set("pageToken", page.nextPageToken);
    }
    return out;
  }

  private windowParams(start: string, end: string, offsetMinutes = 0): URLSearchParams {
    // The window's days are the user's local days: midnight local is midnight UTC minus their offset, and events
    // in the hours between the two belong to the day they experience, not the UTC date.
    const boundary = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - offsetMinutes * 60_000).toISOString();
    return new URLSearchParams({
      singleEvents: "true",
      orderBy: "startTime",
      timeMin: boundary(start),
      timeMax: boundary(end),
      maxResults: "250",
    });
  }

  async list(_scope: Scope, cursor: string | undefined, limit: number, signal: AbortSignal): Promise<ListPage> {
    // Ninety days each way, newest-updated first as the sync expects: the window is read whole and sorted in memory —
    // the API orders by start time only, and a personal calendar in six months is small next to an inbox.
    const now = new Date();
    const day = 24 * 3600_000;
    const iso = (d: Date) => d.toISOString().slice(0, 10);
    const events = await this.events(
      this.windowParams(iso(new Date(+now - 90 * day)), iso(new Date(+now + 90 * day))),
      signal,
    );
    events.sort((a, b) => Date.parse(b.updated ?? "") - Date.parse(a.updated ?? ""));
    const from = cursor ? Number(cursor) : 0;
    const items = events.slice(from, from + limit).map((e) => calendarItem(e, e.id, this.id));
    return { items, next: from + limit < events.length ? String(from + limit) : null };
  }

  async search(query: SearchQuery, signal: AbortSignal): Promise<ContextItem[]> {
    const params = query.window
      ? this.windowParams(query.window.start, query.window.end, query.window.offsetMinutes ?? 0)
      : this.windowParams(
          new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10),
          new Date(Date.now() + 90 * 86400_000).toISOString().slice(0, 10),
        );
    if (query.text.trim()) params.set("q", query.text.trim().split(/\s+/).slice(0, 8).join(" "));
    const events = await this.events(params, signal);
    return events.slice(0, query.limit * 2).map((e) => calendarItem(e, e.id, this.id));
  }

  async fetch(ref: string, _scope: Scope, signal: AbortSignal): Promise<ContextItem | null> {
    try {
      const e = (await googleGet(
        this.provider,
        this.fetcher,
        `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(ref)}`,
        signal,
      )) as CalendarEvent;
      return e.status === "cancelled" ? null : calendarItem(e, e.id, this.id);
    } catch (err) {
      // Google answers 410 Gone for an event deleted after the client first saw it; that is as much a deletion
      // as 404, and treating it as transient would keep the stale cached event deliverable.
      if (googleStatus(err) === 404 || googleStatus(err) === 410) return null;
      throw err;
    }
  }
}
