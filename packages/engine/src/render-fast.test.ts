import { describe, expect, test } from "bun:test";
import type { ContextItem } from "@eden/protocol";
import * as fast from "./render";
import * as ref from "./render.reference";
import { rng } from "./rng.fixture";
import { scenarioItems } from "./scenario-items.fixture";

/*
 * D1881: the packet's compaction runs its whole-text passes only where the text holds what they match, reads words by
 * a code-unit scan (`wordsIn`), and reads a part's words once for the known test and `pick`. `render.reference.ts` is
 * render.ts before it; every output here must be the reference's, on the eval's items and on fuzzed messages built
 * from the shapes each pass and precheck reads (quotes, sign-offs, URLs, tabs and runs of spaces, years, the user's
 * name, tables, attendees, characters past Latin-1 and past the BMP).
 */

const SELF = "Robin Carter";
const FRAGMENTS = [
  "Hi Sam,",
  "Hello Dana, ",
  "Morning Robin, Thanks for this.",
  "The supplier freeze holds until 6 Nov 2026.",
  "Can we move the call to Sat, 24 Oct 2026 12:00?",
  "Robin Carter will join; Robin Carter's deck is attached.",
  "On Mon, 2 Nov 2026 at 09:14 Dana Lee <dana@acme.com> wrote:",
  "> The budget is capped at £40,000 for Q3.",
  ">> No new hires until January.",
  " > quoted after a space",
  "Best regards,",
  "Best regards, Robin Carter",
  "— Dana",
  "--",
  "Sent from my iPhone",
  "See https://example.com/a?b=1 for details.",
  "Link:http://x.y/z",
  "Join with Google Meet: https://meet.google.com/abc",
  "You are receiving this because you were mentioned.",
  "From: Owen Price <owen@x.com>",
  "To: Robin Carter <robin@x.com>, Ana Ruiz",
  "Cc: legal@x.com",
  "Subject: Re: 2025/26 return",
  "Attendees: Robin Carter, Nadia Petrova, Ben Okafor <ben@x.com>",
  "| Ana | yes | | Ben | no |",
  "|---|---|",
  "Booked St. John for Tuesday. Dr. Okafor confirms.",
  "Lunch with Nadia Petrova Wednesday 4 Nov ⋅ 10:30 Padella",
  "Zoë and Tomás meet in Malmö; Łukasz joins from Kraków.",
  "会议改到星期五。",
  "Party 🎉 at 8pm, bring 🍕.",
  "Thanks so much!",
  "Let me know if that works.",
  "ok",
  "Invoice INV-5842 is overdue by 14 days.",
  "\t\tindented\twith tabs",
  "two  spaces   here",
  "line\r\nbreak",
  "\u000bvertical\fform",
  "price 20%; 3rd party vendor",
  "Sorry for the slow reply.",
];
const SEPARATORS = [" ", "  ", "\n", "\n\n", " \n ", "\t", ". ", "\r\n"];

function message(r: () => number): string {
  const n = 1 + Math.floor(r() * 9);
  let out = "";
  for (let i = 0; i < n; i++) {
    out += FRAGMENTS[Math.floor(r() * FRAGMENTS.length)]!;
    out += SEPARATORS[Math.floor(r() * SEPARATORS.length)]!;
  }
  return out;
}

/** A random string over the code units every word scan must classify: ASCII, Latin-1, the BMP, surrogates. */
function units(r: () => number): string {
  const n = Math.floor(r() * 40);
  let s = "";
  for (let i = 0; i < n; i++) {
    const x = r();
    let c: number;
    if (x < 0.5) c = 32 + Math.floor(r() * 95);
    else if (x < 0.7) c = 0x80 + Math.floor(r() * 0x180);
    else if (x < 0.9) c = Math.floor(r() * 0xd800);
    else if (x < 0.95) c = 0xd800 + Math.floor(r() * 0x800);
    else c = 0xe000 + Math.floor(r() * 0x2000);
    s += String.fromCharCode(c);
  }
  return s;
}

const FOCI = [
  new Set<string>(),
  new Set(["freeze", "budget", "nov", "dana"]),
  new Set(["robin", "invoice", "20"]),
  new Set(["zoë", "o'brien", "🎉", "kraków", "会议改到星期五", "2026", "deck", "s"]),
];

function corpus(): ContextItem[] {
  const r = rng(1881);
  const out = scenarioItems();
  for (let i = 0; i < 1_200; i++) {
    out.push({ id: `f${i}`, sourceId: "mail", ref: String(i), title: message(r).slice(0, 80), text: message(r) });
  }
  return out;
}

describe("render's fast reading (D1881) against the reference", () => {
  const items = corpus();

  test("wordsIn is the regex's match on every kind of code unit", () => {
    const WORDS = /[\p{L}\p{N}]+/gu;
    const r = rng(7);
    for (let i = 0; i < 20_000; i++) {
      const s = units(r);
      expect(fast.wordsIn(s)).toEqual(s.match(WORDS) ?? []);
    }
    for (const it of items)
      expect(fast.wordsIn(it.text.toLowerCase())).toEqual(it.text.toLowerCase().match(WORDS) ?? []);
  });

  test("indented numeric hard-wraps give the reference's output", () => {
    for (const continuation of ["    january through may", "    January through may", "january through may"]) {
      const text = ["Available capacity across the first five months: 12 21 7 -11 -11", continuation].join("\n");
      expect(fast.messageParts(text)).toEqual(ref.messageParts(text));
    }
  });

  test("open hard-wrap continuations give the reference's output", () => {
    const numeric = [
      "Kim - we really need to get Lee Farrell locked down for either 11/3 or",
      "11/17, so I can release Jane and Barry the other weekend.",
    ].join("\n");
    expect(fast.messageParts(numeric)).toEqual(ref.messageParts(numeric));
    const dashed = ["Hattie came up here to play with her grandchildren --", "Christina and Reid."].join("\n");
    expect(fast.messageParts(dashed)).toEqual(ref.messageParts(dashed));
  });

  test("counted-list coverage gives the reference's output", () => {
    const text = [
      "Subject: Transportation variance",
      "From: Casey Sender",
      "",
      "The 2026 transportation invoiced total is $180.9m.",
      "The amount of transportation revenues recorded in the general ledger is $165.9m.",
      "This difference is mainly due to the following:",
      "$10.0m - negotiated rates reserve for several customers - collected",
      "$2.7m - regional rate issue - not collected",
      "$1.8m - additional month of prepayment invoicing beginning in 2026 - collected",
    ].join("\n");
    const focus = new Set(["three", "reasons", "difference", "transportation", "invoiced", "revenues"]);
    expect(fast.compactText(text, focus, 260, undefined, undefined, undefined, undefined, true)).toBe(
      ref.compactText(text, focus, 260, undefined, undefined, undefined, undefined, true),
    );
  });

  test("parallel-label coverage gives the reference's output", () => {
    const text = [
      "Subject: Migration plan",
      "From: Casey Sender",
      "",
      "The migration migration migration migration migration plan needs a careful cutover with validation, rollback notes, and enough surrounding detail that it competes strongly for the available bytes.",
      "",
      "Option-1: migration moves the archive first, then moves mailboxes in two validated waves.",
      "Option-2: migration moves mailboxes first, then moves the archive after validation.",
      "",
      "More migration migration migration detail fills the message so the whole item is too large.",
    ].join("\n");
    const focus = new Set(["options", "migration"]);
    expect(fast.compactText(text, focus, 180, undefined, undefined, undefined, undefined, true)).toBe(
      ref.compactText(text, focus, 180, undefined, undefined, undefined, undefined, true),
    );
  });

  test("signature contact evidence gives the reference's output", () => {
    const text = [
      "Subject: Board meeting",
      "From: Jennifer Jordan",
      "",
      "Please RSVP to Jennifer Jordan by returning an email or by phone.",
      "",
      "Thank you,",
      "",
      "Jennifer D. Jordan",
      "(713) 853-7554",
    ].join("\n");
    for (const focus of [new Set(["phone", "rsvp"]), new Set(["meeting", "board"])])
      expect(fast.compactText(text, focus, 180, undefined, undefined, undefined, undefined, true)).toBe(
        ref.compactText(text, focus, 180, undefined, undefined, undefined, undefined, true),
      );
  });

  test("count-ask evidence gives the reference's output", () => {
    const text = [
      "Subject: FW: Tie in",
      "From: Alex Reed",
      "",
      "Can you follow up with the marketing contact?",
      "",
      "Alex.",
      "",
      "From: Morgan Lee",
      "Sent: Tuesday, January 2, 2026 2:30 PM",
      "Subject: Tie in",
      "",
      "Volume = 200 mcfd",
      "line = TG385",
      "Three well at first",
      "location = WCRR BLK 1 SEC 30",
      "",
      "Regards,",
      "",
      "Morgan Lee",
      "020 5555 0104 office",
    ].join("\n");
    const focus = new Set(["number", "wells", "volume", "200", "mcfd", "line", "tg385", "count-ask"]);
    expect(fast.compactText(text, focus, 180, undefined, undefined, undefined, undefined, true)).toBe(
      ref.compactText(text, focus, 180, undefined, undefined, undefined, undefined, true),
    );
  });

  test("contact-channel coverage gives the reference's output", () => {
    const text = [
      "Subject: Contact details",
      "From: Alex Reed",
      "",
      "This looks fine.",
      "",
      "Alex.",
      "",
      "From: Morgan Lee",
      "Sent: Tuesday, January 2, 2026 2:30 PM",
      "Subject: Contact details",
      "",
      "The 2026 operations review remains on schedule, and the $200 variance is confirmed for the committee packet.",
      "Please review the attachment before the 14:30 meeting and send any corrections by noon.",
      "The regional team can answer operational questions after the review is complete.",
      "",
      "Best regards,",
      "",
      "Morgan",
      "Morgan Lee",
      "020 5555 0101 office",
      "020 5555 0102 cell",
      "020 5555 0103 fax",
    ].join("\n");
    const focus = new Set(["office", "cell", "fax", "phone", "morgan"]);
    expect(fast.compactText(text, focus, 160, undefined, undefined, undefined, undefined, true)).toBe(
      ref.compactText(text, focus, 160, undefined, undefined, undefined, undefined, true),
    );
  });

  test("messageParts and compactText give the reference's output", () => {
    const r = rng(11);
    let compared = 0;
    for (const it of items) {
      const knownWords = new Set(
        it.text
          .toLowerCase()
          .match(/[a-z]+/g)
          ?.filter(() => r() < 0.4) ?? [],
      );
      const known = (w: string) => knownWords.has(w);
      for (const year of [undefined, 2026]) {
        for (const self of [undefined, null, SELF]) {
          for (const split of [false, true, undefined]) {
            const dense = r() < 0.5 ? { title: it.title } : undefined;
            expect(fast.messageParts(it.text, known, year, self, dense, split)).toEqual(
              ref.messageParts(it.text, known, year, self, dense, split),
            );
            const focus = FOCI[Math.floor(r() * FOCI.length)]!;
            const bytes = 40 + Math.floor(r() * 400);
            expect(fast.compactText(it.text, focus, bytes, known, year, self, dense, split)).toBe(
              ref.compactText(it.text, focus, bytes, known, year, self, dense, split),
            );
            compared++;
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(15_000);
    // The fuzz compares both implementations over the corpus's every variant; on a slow machine the scan alone
    // nears a small timeout.
  }, 20_000);

  test("renderPacket gives the reference's packet", () => {
    const r = rng(13);
    for (let i = 0; i < 3_000; i++) {
      const pack = Array.from({ length: 1 + Math.floor(r() * 5) }, () => items[Math.floor(r() * items.length)]!);
      const shownWords = new Set(["freeze", "budget", "robin", "the"]);
      const options = {
        maxBytes: 200 + Math.floor(r() * 3_000),
        ...(r() < 0.8 ? { focus: FOCI[Math.floor(r() * FOCI.length)]! } : {}),
        itemBytes: 60 + Math.floor(r() * 400),
        ...(r() < 0.5 ? { year: 2026 } : {}),
        ...(r() < 0.5 ? { self: SELF } : {}),
        ...(r() < 0.5 ? { userIs: SELF } : {}),
        ...(r() < 0.5 ? { userAddresses: ["robin@x.com"] } : {}),
        ...(r() < 0.3 ? { roster: true } : {}),
        dense: r() < 0.5,
        split: r() < 0.5,
        ...(r() < 0.4 ? { shownBefore: (x: ContextItem) => (x.id.endsWith("1") ? shownWords : undefined) } : {}),
        ...(r() < 0.3 ? { note: (x: ContextItem) => (x.id.endsWith("2") ? "blocks: the freeze | x" : undefined) } : {}),
        ...(r() < 0.3 ? { lead: fast.CANDIDATES_LEAD } : {}),
      };
      expect(fast.renderPacket(pack, options)).toBe(ref.renderPacket(pack, options));
    }
  });

  test("the parts memo (D1882): reused across packets and settings, read again when an item changes in place", () => {
    const r = rng(1882);
    fast.clearParts();
    const pool = items.slice(0, 40).map((x) => ({ ...x }));
    for (let i = 0; i < 2_000; i++) {
      const it = pool[Math.floor(r() * pool.length)]!;
      // An item edited in place: its text or title changes under the same object.
      if (r() < 0.05) it.text = message(r);
      if (r() < 0.03) it.title = message(r).slice(0, 60);
      const pack = [it, pool[Math.floor(r() * pool.length)]!];
      const seen = new Set(message(r).toLowerCase().split(/\W+/));
      const options = {
        maxBytes: 2_000,
        focus: FOCI[Math.floor(r() * FOCI.length)]!,
        itemBytes: 80 + Math.floor(r() * 300),
        ...(r() < 0.5 ? { year: 2026 } : {}),
        ...(r() < 0.5 ? { self: SELF } : {}),
        dense: r() < 0.5,
        split: r() < 0.5,
        ...(r() < 0.5 ? { shownBefore: () => seen } : {}),
      };
      expect(fast.renderPacket(pack, options)).toBe(ref.renderPacket(pack, options));
    }
    expect(fast.partsMemoCount()).toBeGreaterThan(0);
    expect(fast.partsMemoCount()).toBeLessThanOrEqual(pool.length);
    fast.clearParts();
    expect(fast.partsMemoCount()).toBe(0);
  });

  test("the parts memo holds at most 256 items, oldest out first", () => {
    fast.clearParts();
    const many = items.slice(0, 300);
    for (const it of many) fast.renderPacket([it], { maxBytes: 1_000, focus: FOCI[1]! });
    expect(fast.partsMemoCount()).toBe(256);
    fast.clearParts();
  });

  test("the parts memo holds at most 1,200,000 characters of text, counted exactly", () => {
    fast.clearParts();
    const r = rng(18820);
    const big = Array.from({ length: 200 }, (_, i) => ({
      id: `b${i}`,
      sourceId: "mail",
      ref: String(i),
      title: `Big ${i}`,
      text: Array.from({ length: 200 }, () => message(r))
        .join(" ")
        .slice(0, 8_000),
    }));
    for (let i = 0; i < 1_000; i++) {
      const it = big[Math.floor(r() * big.length)]!;
      if (r() < 0.1) it.text = message(r).repeat(60).slice(0, 8_000);
      fast.renderPacket([it], { maxBytes: 1_000, focus: FOCI[1]!, ...(r() < 0.5 ? { year: 2026 } : {}) });
      expect(fast.partsMemoChars()).toBeLessThanOrEqual(1_200_000);
    }
    // The count is the held readings' texts, summed: what a clear gives back.
    expect(fast.partsMemoChars()).toBeGreaterThan(1_000_000);
    fast.clearParts();
    expect(fast.partsMemoChars()).toBe(0);
  });
});
