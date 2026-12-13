/** Mailbox-ownership evidence: conservative because a wrong user is worse than no user at all. */
import type { ContextItem } from "@eden/protocol";

/** An address on a mail's To or Cc line (header block only; bounded). */
export const MAIL_TO = /^(?:to|cc):[^\n]*$/gim;
export const MAIL_ADDRESS = /[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,126}/g;

/** A strict mailbox shape: what inference extracted already, revalidated before it reaches any prompt. */
export const MAIL_ADDRESS_STRICT = /^[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,126}$/;

/**
 * RFC 2606 reserved documentation namespaces — example.com/net/org and the .example/.test/.invalid
 * TLDs — are never a real mailbox, but real corpora carry them by the hundred in scrubbed exports and
 * templated noise. Measured live: user@example.com outcounted the actual owner 32:21 in the validation
 * corpus, the inference crowned it, and every fact addressed to the real owner verdicted noise — a
 * wrong owner is measurably worse than none (the verdict treats unmarked addressing as foreign).
 * They are evidence of nothing and count for nothing.
 */
export const PLACEHOLDER_MAILBOX = /@(example\.(com|org|net)|([^@]+\.)?(example|test|invalid))$/i;

/** The lowercase mailbox addresses in one structured field; display-name text is never a mailbox. */
function addressesIn(value: string | undefined): string[] {
  if (!value) return [];
  return addressPairs(value).map(({ email }) => email.toLowerCase());
}

function realMailbox(address: string): boolean {
  return MAIL_ADDRESS_STRICT.test(address) && !PLACEHOLDER_MAILBOX.test(address);
}

/** The header-block recipients of a source without structured addressing. */
function textRecipients(text: string): string[] {
  const head = text.slice(0, 600);
  const blank = head.search(/\n[ \t]*\n/);
  const block = blank >= 0 ? head.slice(0, blank) : head;
  return (block.match(MAIL_TO) ?? []).flatMap((l) => addressPairs(l).map(({ email }) => email.toLowerCase()));
}

interface ItemAddressing {
  recipients: Set<string>;
  delivered: string | undefined;
}

/** One item's ownership evidence: structured recipient/delivery fields, text recipients only when unstructured. */
function itemAddressing(item: ContextItem, structuredOnly: boolean): ItemAddressing {
  // Structured addressing first — gmail rides it in meta and the text can carry only From after a blank
  // line, so header parsing alone misses every recipient. Text headers are the fallback for sources
  // without meta.
  const metaTo = ["to", "cc"].flatMap((k) => addressesIn(item.meta?.[k]));
  const recipients = metaTo.length > 0 || structuredOnly ? metaTo : textRecipients(item.text);
  // Delivered-To is the strongest owner evidence there is: it names the mailbox the mail was delivered
  // to, where a To line can be a list the user merely receives through it. Receiving servers prepend
  // each new delivery, so the FIRST hop in header order is the final destination; later entries are
  // forwarders, and counting them ties the forwarder with the owner on every forwarded item.
  const hops = addressesIn(item.meta?.["delivered-to"]);
  const first = hops[0] ?? "";
  return {
    recipients: new Set(recipients.filter(realMailbox).map(ownerAddressKey)),
    delivered: first && realMailbox(first) ? ownerAddressKey(first) : undefined,
  };
}

function increment(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/**
 * The mailbox owner, inferred recipients-only: the user is who their mail is TO. Counting senders would crown the
 * noisiest newsletter in a thin queue — a sender is never the owner by evidence of sending. Confident or silent.
 */
export function inferMailboxOwners(
  items: readonly ContextItem[],
  evidence: { structuredOnly?: boolean } = {},
): string[] {
  const perItem = items.map((item) => itemAddressing(item, evidence.structuredOnly === true));
  const evidenced = perItem.filter((s) => s.recipients.size > 0 || s.delivered !== undefined);
  // Confident or silent: fewer than four evidenced items is a thin queue, and no inference is always
  // safer than a wrong one — silence keeps the prompt byte-identical to its unassisted form.
  if (evidenced.length < 4) return [];
  // Delivery evidence outranks receipt evidence: a mailing list can tie the user's own address in To-line
  // frequency, but it is never the mailbox the mail was delivered to. Where any hop metadata exists the
  // owners are the confident destinations; the recipient fallback serves sources without it.
  const hopItems = evidenced.filter((s) => s.delivered !== undefined);
  if (hopItems.length >= 4) {
    const hops = new Map<string, number>();
    for (const s of hopItems) increment(hops, s.delivered!);
    const owners = confident(hops, hopItems.length);
    if (owners.length > 0) return owners;
  }
  const recItems = evidenced.filter((s) => s.recipients.size > 0);
  if (recItems.length < 4) return [];
  const counts = new Map<string, number>();
  for (const s of recItems) for (const a of s.recipients) increment(counts, a);
  return confident(counts, recItems.length);
}

/** Aliases are the user's several addresses, each heavily used: anything reaching two in five items is the user's. */
function confident(counts: Map<string, number>, total: number): string[] {
  return [...counts.entries()]
    .filter(([, n]) => n * 5 >= total * 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([a]) => a);
}

/**
 * The mailbox's confident delivery destinations. Recipient lines are never ownership evidence by themselves:
 * a sent item's recipient is the counterparty, and the owner inference cannot tell that item from inbound mail
 * without delivery metadata. Silence is correct there.
 */
function inferDeliveredOwners(items: readonly ContextItem[]): string[] {
  const perItem = items.map((item) => itemAddressing(item, true));
  const hopItems = perItem.filter((s) => s.delivered !== undefined);
  if (hopItems.length < 4) return [];
  const hops = new Map<string, number>();
  for (const s of hopItems) increment(hops, ownerAddressKey(s.delivered!));
  return confident(hops, hopItems.length);
}

/**
 * The mailbox key ownership evidence means. Gmail's own consumer mailboxes ignore dots in the local part and
 * discard every plus tag, so `robin.carter+list@gmail.com` is the same evidenced mailbox as
 * `robincarter@gmail.com`; other providers can treat both as distinct, so only the consumer Gmail domains fold.
 */
export function ownerAddressKey(address: string): string {
  const lower = address.toLowerCase();
  const at = lower.lastIndexOf("@");
  if (at < 0) return lower;
  const local = lower.slice(0, at);
  const domain = lower.slice(at + 1);
  if (domain !== "gmail.com" && domain !== "googlemail.com") return lower;
  const untagged = local.split("+", 1)[0]!;
  return `${untagged.replaceAll(".", "")}@gmail.com`;
}

const ANGLE_EMAIL = /<([^<>\s]+@[^<>\s]+)>/g;
const BARE_ADDRESS = /[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,126}/g;

type Span = { from: number; to: number };
type HeaderScanState = {
  chars: string[];
  quoted: boolean;
  escaped: boolean;
  depth: number;
  quoteStart?: number;
  quotes: Span[];
};

function blankCommentChar(state: HeaderScanState, char: string, index: number): void {
  state.chars[index] = " ";
  if (state.escaped) state.escaped = false;
  else if (char === "\\") state.escaped = true;
  else if (char === "(") state.depth += 1;
  else if (char === ")") state.depth -= 1;
}

function toggleQuote(state: HeaderScanState, index: number): void {
  state.quoted = !state.quoted;
  if (state.quoted) state.quoteStart = index;
  else if (state.quoteStart !== undefined) {
    state.quotes.push({ from: state.quoteStart, to: index + 1 });
    state.quoteStart = undefined;
  }
}

function readUnmaskedChar(state: HeaderScanState, char: string, index: number): void {
  if (state.escaped) state.escaped = false;
  else if (state.quoted && char === "\\") state.escaped = true;
  else if (char === '"') toggleQuote(state, index);
  else if (!state.quoted && char === "(") {
    state.depth = 1;
    state.chars[index] = " ";
  }
}

/** A header scanned once: comments blanked in place, and every quoted string's span recorded for the bare scan. */
function scanAddressHeader(value: string): { visible: string; quotes: Span[] } {
  const state: HeaderScanState = { chars: [...value], quoted: false, escaped: false, depth: 0, quotes: [] };
  for (const [index, char] of state.chars.entries()) {
    if (state.depth > 0) blankCommentChar(state, char, index);
    else readUnmaskedChar(state, char, index);
  }
  if (state.quoteStart !== undefined) state.quotes.push({ from: state.quoteStart, to: state.chars.length });
  return { visible: state.chars.join(""), quotes: state.quotes };
}

function whitespaceBefore(value: string, index: number): number {
  let end = index;
  while (end > 0 && /\s/.test(value[end - 1]!)) end--;
  return end;
}

function openingQuoteBefore(value: string, end: number): number {
  for (let i = end - 1; i >= 0; i--) {
    if (value[i] !== '"') continue;
    let slashes = 0;
    for (let j = i - 1; j >= 0 && value[j] === "\\"; j--) slashes++;
    if (slashes % 2 === 0) return i;
  }
  return -1;
}

function separatorBefore(value: string, end: number): number {
  for (let i = end - 1; i >= 0; i--) {
    if (value[i] === "," || value[i] === ";" || value[i] === ":") return i;
  }
  return -1;
}

/** The display immediately before an angle address, and where the whole address's match begins. */
function displayBefore(value: string, angleAt: number): { display: string; from: number } {
  const end = whitespaceBefore(value, angleAt);
  if (end > 0 && value[end - 1] === '"') {
    const open = openingQuoteBefore(value, end - 1);
    if (open >= 0) return { display: value.slice(open + 1, end - 1), from: open };
  }
  let from = separatorBefore(value, end) + 1;
  while (from < end && /\s/.test(value[from]!)) from++;
  return { display: value.slice(from, end), from };
}

function inSpans(spans: readonly Span[], index: number): boolean {
  return spans.some((span) => span.from <= index && index < span.to);
}

/** An address header's (display, email) pairs: angles carry their display; bare addresses outside them count too. */
export function addressPairs(value: string): { display: string; email: string }[] {
  const { visible, quotes } = scanAddressHeader(value);
  const angled: { display: string; email: string; from: number; to: number }[] = [];
  for (const m of visible.matchAll(ANGLE_EMAIL)) {
    if (inSpans(quotes, m.index)) continue;
    const before = displayBefore(visible, m.index);
    angled.push({ display: before.display, email: m[1]!, from: before.from, to: m.index + m[0].length });
  }
  const pairs: { display: string; email: string; at: number }[] = angled.map(({ display, email, from }) => ({
    display,
    email,
    at: from,
  }));
  for (const m of visible.matchAll(BARE_ADDRESS)) {
    if (inSpans(angled, m.index) || inSpans(quotes, m.index)) continue;
    pairs.push({ display: "", email: m[0], at: m.index });
  }
  return pairs.sort((a, b) => a.at - b.at).map(({ display, email }) => ({ display, email }));
}

/** A display name shaped as a person's full name; anything else is silence, never a guess. */
const PERSON_DISPLAY = /^(?:\p{Lu}[\p{L}'-]*|\p{Lu}\.)(?: (?:\p{Lu}[\p{L}'-]*|\p{Lu}\.)){1,3}$/u;

const ADDRESSING_KEYS = ["from", "to", "cc", "delivered-to"] as const;
type AddressingKey = (typeof ADDRESSING_KEYS)[number];

function personDisplay(display: string): string {
  const name = display.replace(/\s+/g, " ").trim();
  return !name.includes("@") && PERSON_DISPLAY.test(name) ? name : "";
}

/** The one strictly most frequent name, or null on a tie: a guess is worse than no anchor. */
function bestName(counts: ReadonlyMap<string, number>): string | null {
  let best: string | null = null;
  let most = 0;
  let tied = false;
  for (const [name, n] of counts) {
    if (n > most) {
      best = name;
      most = n;
      tied = false;
    } else if (n === most) tied = true;
  }
  return best !== null && !tied ? best : null;
}

/** The user's evidenced mailbox identity: their addresses always, their name only when the evidence writes it. */
export interface UserIdentity {
  name: string | null;
  addresses: string[];
}

/** Display-name counts beside the user's owned addresses, outgoing senders apart from recipient lines. */
function ownedNameCounts(
  items: readonly ContextItem[],
  owners: ReadonlySet<string>,
): {
  fromNames: Map<string, number>;
  recipientNames: Map<string, number>;
} {
  const fromNames = new Map<string, number>();
  const recipientNames = new Map<string, number>();
  const read = (value: string, key: AddressingKey, itemNames: { from: Set<string>; recipient: Set<string> }) => {
    for (const { display, email } of addressPairs(value)) {
      if (!owners.has(ownerAddressKey(email))) continue;
      const name = personDisplay(display);
      if (name) (key === "from" ? itemNames.from : itemNames.recipient).add(name);
    }
  };
  // Structured addressing only: a text line can be the sender's own body, never evidence the mailbox really
  // addressed the user there. A source that cannot structure its addressing leaves the anchor silent. One item
  // saying the same name in To and Cc is one piece of evidence, not two.
  for (const item of items) {
    const itemNames = { from: new Set<string>(), recipient: new Set<string>() };
    for (const key of ADDRESSING_KEYS) {
      const structured = item.meta?.[key];
      if (structured) read(structured, key, itemNames);
    }
    for (const name of itemNames.from) increment(fromNames, name);
    for (const name of itemNames.recipient) increment(recipientNames, name);
  }
  return { fromNames, recipientNames };
}

/**
 * The user's own identity only when ownership evidence ties it to their own address. Delivery metadata and the
 * authenticated user id say which addresses are the user's; a bare recipient line never does, because that line
 * names the counterparty on the user's own sent mail. The name comes only from display names written beside those
 * addresses in structured addressing. Outgoing `from` evidence outranks recipient evidence. No frequency-tally
 * fallback: a dominant correspondent is common exactly where that fallback is wrong, and no anchor is correct there.
 */
export function inferUserIdentity(items: readonly ContextItem[], userId?: string): UserIdentity {
  const owners = new Set(inferDeliveredOwners(items).map(ownerAddressKey));
  const id = userId?.toLowerCase() ?? "";
  if (MAIL_ADDRESS_STRICT.test(id) && !PLACEHOLDER_MAILBOX.test(id)) owners.add(ownerAddressKey(id));
  const addresses = [...owners];
  if (owners.size === 0) return { name: null, addresses };
  const { fromNames, recipientNames } = ownedNameCounts(items, owners);
  const name = fromNames.size > 0 ? bestName(fromNames) : bestName(recipientNames);
  return { name, addresses };
}
