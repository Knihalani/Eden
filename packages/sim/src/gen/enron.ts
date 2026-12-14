/**
 * Enron maildirs as mail corpora (plans/generalisation.md): each person's folders, deduplicated by Message-ID, as the
 * items the gmail connector hands the engine (`google-source.ts`'s `mailItem`): the subject as title, the body with a
 * From/To/Cc/Date tail, and the addressing in `meta`. Enron is public (CMU's 2015-05-07 release); the maildirs are read
 * from a directory outside the repository.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ContextItem } from "@eden/protocol";
import { itemId } from "@eden/protocol";
import { refOf, type Corpus } from "./corpus";

const SOURCE = "gmail";

interface Parsed {
  headers: Map<string, string>;
  body: string;
}

/** Quoted-printable bodies decoded, as the gmail connector hands decoded text: soft breaks joined, =XX as bytes. */
export function decodeQuotedPrintable(body: string): string {
  return body
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** RFC 822 headers (with folded continuation lines) and the body after the first blank line. */
export function parseMessage(raw: string): Parsed {
  const cut = raw.search(/\r?\n\r?\n/);
  const head = cut < 0 ? raw : raw.slice(0, cut);
  const body = cut < 0 ? "" : raw.slice(cut).replace(/^\r?\n\r?\n/, "");
  const headers = new Map<string, string>();
  let last = "";
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && last) {
      headers.set(last, `${headers.get(last)} ${line.trim()}`);
      continue;
    }
    const at = line.indexOf(":");
    if (at <= 0) continue;
    last = line.slice(0, at).trim().toLowerCase();
    headers.set(last, line.slice(at + 1).trim());
  }
  return { headers, body };
}

/**
 * "Kaminski, Vince J </O=ENRON/OU=NA/CN=RECIPIENTS/CN=VKAMINS>" → "Vince J Kaminski"; quotes and LDAP tails dropped.
 */
export function displayName(x: string): string {
  let s = x
    .replace(/<\/?O=[^>]*>/gi, "")
    .replace(/<[^<>@]*@[^<>]*>/g, "")
    .replace(/["']/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (s.includes("@")) return "";
  const comma = s.match(/^([^,]+),\s*(.+)$/);
  if (comma) s = `${comma[2]} ${comma[1]}`;
  return s.trim();
}

const ADDRESS = /[\w.+'-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,4}/g;

/** "Name <addr>, addr2" from a header's addresses and, where the counts agree, the X- header's display names. */
export function addressed(addresses: string, names: string | undefined): string {
  const addrs = addresses.match(ADDRESS) ?? [];
  if (addrs.length === 0) return "";
  // X-To separates entries by commas, but a "Last, First" name holds one too: entries end at an LDAP tail or an
  // address, so split there; any other shape keeps the bare addresses.
  const entries = (names ?? "")
    .split(/(?<=>)\s*,\s*/)
    .map((e) => displayName(e))
    .filter((e) => e !== "");
  const named = entries.length === addrs.length;
  return addrs.map((a, i) => (named ? `${entries[i]} <${a.toLowerCase()}>` : a.toLowerCase())).join(", ");
}

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) yield* files(path);
    else if (st.isFile()) yield path;
  }
}

/** The body as the gmail connector hands it: quoted-printable decoded when the header or its soft breaks say so. */
function decodedBody(parsed: Parsed): string {
  const qp =
    /quoted-printable/i.test(parsed.headers.get("content-transfer-encoding") ?? "") || /=20\r?\n|=09/.test(parsed.body);
  return qp ? decodeQuotedPrintable(parsed.body) : parsed.body;
}

/** "Name <addr>" for the sender, the bare address when X-From has no name, or "" when From has no address. */
function senderOf(headers: Map<string, string>): string {
  const fromAddr = (headers.get("from") ?? "").match(ADDRESS)?.[0]?.toLowerCase() ?? "";
  if (!fromAddr) return "";
  const fromName = displayName(headers.get("x-from") ?? "");
  return fromName ? `${fromName} <${fromAddr}>` : fromAddr;
}

/** The From/To/Cc/Date tail the gmail connector appends to a message's text. */
function tailOf(from: string, to: string, cc: string, date: string): string {
  return [
    `\nFrom: ${from.slice(0, 200)}`,
    to ? `To: ${to.slice(0, 200)}` : "",
    cc ? `Cc: ${cc.slice(0, 200)}` : "",
    `Date: ${date.slice(0, 60)}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** The addressing in `meta`: to, cc and from, each where present. */
function metaOf(to: string, cc: string, from: string): Record<string, string> {
  const meta: Record<string, string> = {};
  if (to) meta.to = to.slice(0, 500);
  if (cc) meta.cc = cc.slice(0, 500);
  if (from) meta.from = from.slice(0, 500);
  return meta;
}

/** One Enron message as the gmail connector's item, or null when it has no Message-ID or date. */
export function mailItem(raw: string): ContextItem | null {
  const parsed = parseMessage(raw);
  const { headers } = parsed;
  const body = decodedBody(parsed);
  const id = headers.get("message-id");
  const date = Date.parse((headers.get("date") ?? "").replace(/\s*\([A-Z]+\)\s*$/, ""));
  if (!id || !Number.isFinite(date)) return null;
  const ref = refOf(id);
  const from = senderOf(headers);
  const to = addressed(headers.get("to") ?? "", headers.get("x-to"));
  const cc = addressed(headers.get("cc") ?? "", headers.get("x-cc"));
  const tail = tailOf(from, to, cc, headers.get("date") ?? "");
  const meta = metaOf(to, cc, from);
  return {
    id: itemId(SOURCE, ref),
    sourceId: SOURCE,
    ref,
    title: headers.get("subject") || "(no subject)",
    text: `${body.trim().slice(0, Math.max(0, 8000 - tail.length))}${tail}`,
    updatedAt: date,
    ...(Object.keys(meta).length ? { meta } : {}),
  };
}

/** The address a person's own sent folders send from most, and the name on it. */
function ownerOf(items: ContextItem[], sentRefs: Set<string>): { name: string; addresses: string[] } {
  const counts = new Map<string, { n: number; name: string }>();
  for (const it of items) if (sentRefs.has(it.ref)) countSender(counts, it.meta?.from ?? "");
  const ranked = [...counts.entries()].sort((a, b) => b[1].n - a[1].n);
  return { name: ranked[0]?.[1].name ?? "", addresses: ranked.slice(0, 3).map(([a]) => a) };
}

/** One sent message's From counted against its address, keeping the first name seen on it. */
function countSender(counts: Map<string, { n: number; name: string }>, from: string): void {
  const addr = from.match(ADDRESS)?.[0];
  if (!addr) return;
  const c = counts.get(addr) ?? { n: 0, name: "" };
  c.n++;
  c.name ||= from.replace(/<[^>]*>/, "").trim();
  counts.set(addr, c);
}

/** A person's maildir as a corpus: every folder, deduplicated by Message-ID, newest first. */
export function enronCorpus(maildir: string, person: string): Corpus {
  const root = join(maildir, person);
  const byRef = new Map<string, ContextItem>();
  const sent = new Set<string>();
  for (const path of files(root)) {
    const item = mailItem(readFileSync(path, "latin1"));
    if (!item) continue;
    byRef.set(item.ref, item);
    if (/sent/i.test(path.slice(root.length))) sent.add(item.ref);
  }
  const items = [...byRef.values()].sort((a, b) => b.updatedAt! - a.updatedAt!);
  // Enron's dates hold a few outliers decades off; the corpus's now is the newest item at or before its 99.9th
  // percentile, so a stray 2044 date does not put every real message years in the past.
  const times = items.map((i) => i.updatedAt!).sort((a, b) => a - b);
  const now = times[Math.floor((times.length - 1) * 0.999)]! + 3_600_000;
  return {
    id: `enron:${person}`,
    origin: "enron",
    user: ownerOf(items, sent),
    now,
    sources: [{ id: SOURCE, kind: "mail", description: "The user's email (Gmail).", items }],
  };
}
