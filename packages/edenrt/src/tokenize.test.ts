/**
 * The TypeScript tokenisers against the Python code they port (spec_link.py, spec_time.py, spec_recall.py).
 *
 * Always: inline cases whose expected tokens were printed by the Python code (dates in several languages, ranges,
 * weekdays next to dates, years, amounts, mail addresses, names, emoji, full-width digits, ISO times), with TIME off
 * (t0) and on (t1); `crc` is zlib.crc32 of json.dumps of the id bags, so every hash id is pinned too.
 *
 * With EDENRT_TOKENS_JSONL (tools/dump_tokens.py's output): every line of it must match exactly. With
 * EDENRT_LINK_MODEL as well, the linker test pairs are scored from the TypeScript and from the Python inputs and
 * must score the same (EDENRT_LINK_TIME=0 for a model trained with TIME=0); likewise EDENRT_REC_MODEL (TIME=1) for
 * MaxSim of every test request against every test item.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { EdenModel, defaultLibPath, type LinkSeq, type RecToken } from "./index.ts";
import { cpBack, cpGapAtMost, cpSlice, pyInt, pyStrip } from "./pyre.ts";
import { dayOfMs, isoDateOrd, ymdToOrd } from "./time.ts";
import {
  crc32,
  h,
  ids,
  linkInput,
  linkInputs,
  linkTokens,
  recallInput,
  recallItemInput,
  recallItemText,
  REC_TYPES,
} from "./tokenize.ts";
import { parity } from "./tokenize.parity.ts";

/** Tuesday 27 October 2026, 09:30 UTC. */
const NOW = 1793093400000;

interface LinkCase {
  req: string;
  item: { title: string; text: string; at?: number; meta?: unknown };
  t0: { r: string; b: string; crc: number };
  t1: { r: string; b: string; crc: number };
}
interface RecCase {
  text: string;
  req: boolean;
  t0: { keys: string; crc: number };
  t1: { keys: string; crc: number };
}

const LINK_CASES: LinkCase[] = [
  {
    req: "Book a table for me and Jamie on Thursday evening",
    item: {
      title: "Re: dinner",
      text: "Jamie Fox is allergic to shellfish. Away 4-9 Nov, back on Monday.",
      at: 1792920600000,
    },
    t0: {
      r: "book a table for me and @1 on #wd2 evening",
      b: "re : dinner @1 @x is allergic to shellfish . @x 4 - #d13 , back on #wd6 .",
      crc: 3728722502,
    },
    t1: {
      r: "book a table for me and @1 on #d2 #eqt evening",
      b: "#age1 re : dinner @1 @x is allergic to shellfish . @x #from #d8 #gtt #to #d13 #gtt #span-out , back on #until #d6 #gtt #span-in .",
      crc: 3350317011,
    },
  },
  {
    req: "Pay the €47,000 Aperture Labs invoice by Friday",
    item: {
      title: "Aperture Labs — invoice",
      text: "Due 30 Oct 2026: $1,250.50 (120 EUR). Contact <ana.silva@aperture-labs.co.uk>, cc jamie.fox@gmail.com",
      at: 1789637400000,
      meta: { start: "2026-11-06T09:00:00.000Z" },
    },
    t0: {
      r: "pay the $amt @1 @2 invoice by #wd3",
      b: "@1 @2 — invoice @x #d3 2026 : $amt ( $amt ) . @x @mail @1 @2 cc @mail",
      crc: 607133426,
    },
    t1: {
      r: "pay the $amt @1 @2 invoice by #d3 #eqt",
      b: "#ageold #event #d10 #gtt @1 @2 — invoice @x #by #d3 #eqt #span-in : $amt ( $amt ) . @x @mail @1 @2 cc @mail",
      crc: 3650458017,
    },
  },
  {
    req: "Bitte buche für Freitag einen Tisch für Ruth",
    item: {
      title: "Urlaub",
      text: "Ich bin bis 30. Oktober im Urlaub. Ruth kommt am Montag, 2. November.",
      at: 1793266200000,
    },
    t0: {
      r: "@x buche für @x einen @x für @1",
      b: "@x @x bin bis 30 . @x im @x . @1 kommt am @x , 2 . november .",
      crc: 620208610,
    },
    t1: {
      r: "@x buche für #d3 #eqt einen @x für @1",
      b: "#agefuture @x @x bin bis #until #d3 #eqt #span-in im @x . @1 kommt am @x , #d6 #gtt .",
      crc: 43419363,
    },
  },
  {
    req: "Réserve pour demain soir avec Zoë 🎉",
    item: {
      title: "Absence",
      text: "Zoë est absente jusqu’au 2 novembre. Del 3 al 5 de noviembre en Madrid.",
      at: 1792229400000,
    },
    t0: {
      r: "@x pour demain soir avec @1 🎉",
      b: "@x @1 est absente jusqu ’ au #d6 . @x 3 al 5 de noviembre en @x .",
      crc: 1310692637,
    },
    t1: {
      r: "@x pour demain soir avec @1 🎉",
      b: "#age30 @x @1 est absente jusqu ’ au #until #d6 #gtt #span-in . @x #from #d7 #gtt #to #d9 #gtt #span-out en @x .",
      crc: 758772526,
    },
  },
  {
    req: "Book flights for 4-9 Nov and the 28th",
    item: {
      title: "Freeze",
      text: "The freeze runs from 2 Nov to 6 Nov. I'm on leave until 9 November. Release not before 24 Nov.",
      at: 1793093400000,
    },
    t0: {
      r: "book flights for 4 - #d13 and the 28th",
      b: "@x the freeze runs from #d6 to #d10 . @x on leave until #d13 . @x not before #d28 .",
      crc: 3797496336,
    },
    t1: {
      r: "book flights for #from #d8 #eqt #to #d13 #eqt #span-in and the 28th",
      b: "#age0 @x the freeze runs from #from #d6 #gtt #to #d10 #eqt #span-in . @x on leave until #until #d13 #eqt #span-in . @x not before #after #d28 #gtt #span-out .",
      crc: 2068062368,
    },
  },
  {
    req: "11月6日の会議を予約して",
    item: { title: "休み", text: "11月6日は休みです。2027年1月4日から出社。", meta: { start: "2026-11-05" } },
    t0: {
      r: "11月6日の会議を予約して",
      b: "休み 11月6日は休みです 。 2027年1月4日から出社 。",
      crc: 1994581414,
    },
    t1: {
      r: "#d10 #eqt の会議を予約して",
      b: "#event #d9 #ltt 休み #d10 #eqt は休みです 。 #later #gtt から出社 。",
      crc: 1848321544,
    },
  },
  {
    req: "Schedule the review next week with Ethan Brooks",
    item: {
      title: "Date: Wed, 21 Oct 2026 09:00",
      text: "Reminder that Friday 13 November is an inset day; passport expires 6 November 2029. Ethan Brooks returns 2026-11-03.",
      at: 1792575000000,
    },
    t0: {
      r: "schedule the review next week with @2 @1",
      b: "date : wed , #past 2026 09 : 00 @x that #wd3 #d17 is an inset day ; passport expires #d10 2029 . @2 @1 returns #d7 .",
      crc: 3312572729,
    },
    t1: {
      r: "schedule the review next week with @2 @1",
      b: "#age7 date : wed , #past #ltt 09 : 00 @x that #wd3 #d17 #gtt is an inset day ; passport expires #later #gtt . @2 @1 returns #until #d7 #eqt #span-in .",
      crc: 2297053872,
    },
  },
];
const REC_CASES: RecCase[] = [
  {
    text: "Give Aiko Tanaka the first draft and ask for it back by Friday",
    req: true,
    t0: {
      keys: "cls name:give name:aiko name:tanaka word word word word word word word word word day:739919",
      crc: 3361115823,
    },
    t1: {
      keys: "cls name:give name:aiko name:tanaka word word word word word word word word word day:739919",
      crc: 3361115823,
    },
  },
  {
    text: "Book flights for next weekend, or tomorrow morning",
    req: true,
    t0: { keys: "cls word word word word word word word word word", crc: 2887297208 },
    t1: { keys: "cls day:739917 day:739927 day:739928 word word word word word word word word word", crc: 499344920 },
  },
  {
    text: "Bitte buche für Freitag 13. November einen Tisch",
    req: true,
    t0: { keys: "cls name:bitte word word name:freitag word word word word name:tisch", crc: 2224362399 },
    t1: { keys: "cls name:bitte word word name:freitag day:739933 word name:tisch", crc: 790237595 },
  },
  {
    text: "Away 4-9 Nov, back on Monday. Mail aiko.tanaka@aperture-labs.co.uk or Aiko about £30 and €47,000.",
    req: false,
    t0: {
      keys: "cls name:away word word day:739929 word word word day:739922 word name:mail name:aiko name:tanaka name:aperture word name:aiko word amt word amt",
      crc: 710165765,
    },
    t1: {
      keys: "cls name:away day:739924 day:739925 day:739926 day:739927 day:739928 day:739929 word word word day:739916 day:739917 day:739918 day:739919 day:739920 day:739921 day:739922 word name:mail name:aiko name:tanaka name:aperture word name:aiko word amt word amt",
      crc: 3363949680,
    },
  },
  {
    text: "ポスター １１月６日 ✅ Zoë 😊 owes $5 until FRIDAY",
    req: false,
    t0: { keys: "cls word word word name:zoë word word amt word day:739919", crc: 4018402764 },
    t1: {
      keys: "cls word day:739926 word name:zoë word word amt word day:739916 day:739917 day:739918 day:739919",
      crc: 867197742,
    },
  },
];

/** crc32 of Python's json.dumps of a list of lists of ints. */
const pyCrc = (x: unknown) => crc32(JSON.stringify(x).replaceAll(",", ", "));
const TYPE_NAME = Object.fromEntries(Object.entries(REC_TYPES).map(([k, v]) => [v, k]));

describe("tokenize: inline cases from the Python code", () => {
  test("hashing: crc32 on UTF-8, buckets, trigrams by code point", () => {
    expect([h("[cls]"), h("[sep]")]).toEqual([21643, 57428]);
    expect(ids("table")).toEqual([29179, 51553, 53420, 47159, 43503, 53047]);
    expect(ids("zoë")).toEqual([33179, 20741, 2937, 5458]);
    expect(ids("🎉")).toEqual([37194, 64952]);
    expect(ids("#d3")).toEqual([50451]);
    expect([crc32("day:739919"), crc32("name:zoë")]).toEqual([263011057, 3522875230]);
  });

  for (const time of [false, true]) {
    const t = time ? "t1" : "t0";
    test(`linker pairs, TIME=${time ? 1 : 0}`, () => {
      for (const c of LINK_CASES) {
        const [r, b] = linkTokens(c.req, c.item, NOW, { time });
        expect({ r: r.join(" "), b: b.join(" ") }).toEqual({ r: c[t].r, b: c[t].b });
        const seq = linkInput(c.req, c.item, NOW, { time });
        expect(pyCrc(seq.bags)).toBe(c[t].crc);
        expect(seq.segs).toEqual([...Array(r.length + 2).fill(0), ...Array(b.length).fill(1)]);
      }
    });
    test(`recall requests and items, TIME=${time ? 1 : 0}`, () => {
      for (const c of REC_CASES) {
        const toks = recallInput(c.text, NOW, c.req, { time });
        expect(toks.map((k) => k.key ?? TYPE_NAME[k.type]).join(" ")).toBe(c[t].keys);
        expect(pyCrc(toks.map((k) => k.ids))).toBe(c[t].crc);
        for (const k of toks) expect(k.ident).toBe(k.key === null ? null : crc32(k.key));
      }
    });
  }

  test("one request, many items: the same as pair by pair", () => {
    const items = LINK_CASES.map((c) => c.item);
    const req = LINK_CASES[0]!.req;
    expect(linkInputs(req, items, NOW)).toEqual(items.map((it) => linkInput(req, it, NOW)));
  });

  test("sequences are cut: the request at 48 tokens, the pair at maxlen", () => {
    const long = Array(100).fill("word").join(" ");
    const seq = linkInput(long, { title: "t", text: long + long }, NOW);
    expect(seq.bags.length).toBe(192);
    expect(seq.segs.indexOf(1)).toBe(50);
    expect(recallInput(long + long, NOW, false).length).toBe(160);
    // Python returns 162 tokens here (the address's three come in after 159), more than the model's 160 positions.
    const mail = `${Array(158).fill("w").join(" ")} ana.silva@aperture-labs.co.uk`;
    expect(
      recallInput(mail, NOW, false)
        .map((k) => k.key ?? "")
        .slice(158),
    ).toEqual(["", "name:ana"]);
  });

  test("an item's text: age token, title and text, 900 code points", () => {
    const it = { title: "😊".repeat(600), text: "x".repeat(600), at: NOW - 86_400_000 * 2 };
    const text = recallItemText(it, NOW);
    expect(text.startsWith("#age1 😊")).toBe(true);
    expect([...text].length).toBe(900);
    expect(recallItemText(it, NOW, { time: false }).startsWith("😊")).toBe(true);
    const toks = recallItemInput(it, NOW);
    expect(toks.slice(1, 3).map((k) => k.ids)).toEqual([ids("#"), ids("age1")]);
  });
});

describe("tokenize: Python semantics underneath", () => {
  test("calendar: ordinals, UTC days, weekdays", () => {
    expect(ymdToOrd(1, 1, 1)).toBe(1);
    expect(ymdToOrd(2026, 10, 27)).toBe(739916);
    expect(ymdToOrd(2026, 2, 29)).toBeNull();
    expect(ymdToOrd(2024, 2, 29)).toBe(738945);
    expect(dayOfMs(NOW)).toEqual({ ord: 739916, year: 2026, month: 10, day: 27, wd: 1 });
    expect(dayOfMs(Date.UTC(2026, 11, 31, 23, 59, 59, 999)).day).toBe(31);
    expect(dayOfMs(-1)).toMatchObject({ year: 1969, month: 12, day: 31 });
  });

  test("datetime.fromisoformat (CPython 3.13) as far as a calendar event's day needs it", () => {
    const o = ymdToOrd(2026, 11, 6);
    const ok = ["2026-11-06T09:00:00.000+00:00", "2026-11-06", "2026-11-06 09:00", "2026-11-06 09:00", "20261106T0900"];
    for (const s of ok) expect(isoDateOrd(s)).toBe(o);
    expect(isoDateOrd("2026-W45-5")).toBe(o);
    expect(isoDateOrd("2026-11-06T09:00:00.5+01:00")).toBe(o);
    const bad = [
      "2026-11-06T24:00",
      "2026-11-06T09:00:00.+01:00",
      "2026-11-06T09:00+24:00",
      "2026-02-30",
      "06/11/2026",
    ];
    for (const s of bad) expect(isoDateOrd(s)).toBeNull();
  });

  test("strings: code points, Unicode digits, Python whitespace", () => {
    expect(cpSlice("a😊b", 2)).toBe("a😊");
    expect(cpBack("😊😊x", 5, 2)).toBe(2);
    expect(cpGapAtMost("a😊😊😊b", 1, 7, 3)).toBe(true);
    expect(cpGapAtMost("a😊😊😊😊b", 1, 9, 3)).toBe(false);
    expect(pyInt("１１")).toBe(11);
    expect(pyInt("٣")).toBe(3);
    expect(pyStrip("\x1cnext\x85")).toBe("next");
  });
});

// ---------------------------------------------------------------- against a dump_tokens.py file

const JSONL = process.env.EDENRT_TOKENS_JSONL;
const haveLib = existsSync(defaultLibPath());

describe.skipIf(!JSONL)("tokenize: parity with tools/dump_tokens.py", () => {
  test("every line identical", () => {
    const rep = parity(JSONL!);
    console.log(JSON.stringify(rep.counts));
    expect(rep.mismatches).toEqual([]);
  }, 600_000);
});

interface DumpLine {
  k: string;
  set: string;
  now: number;
  req?: string | boolean;
  text?: string;
  item?: LinkCase["item"];
  t0: { bags: number[][]; segs: number[] } | [number[], keyof typeof REC_TYPES, string | null][];
  t1: DumpLine["t0"];
}

function testLines(): DumpLine[] {
  return readFileSync(JSONL!, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as DumpLine)
    .filter((l) => l.set === "test");
}

describe.skipIf(!JSONL || !haveLib || !process.env.EDENRT_LINK_MODEL)(
  "tokenize: linker scores, TS vs Python inputs",
  () => {
    test("every test pair scores the same", () => {
      const time = process.env.EDENRT_LINK_TIME !== "0";
      const lines = testLines().filter((l) => l.k === "link");
      const model = EdenModel.load(process.env.EDENRT_LINK_MODEL!);
      const ts = model.linkScores(lines.map((l) => linkInput(l.req as string, l.item!, l.now, { time })));
      const py = model.linkScores(lines.map((l) => (time ? l.t1 : l.t0) as LinkSeq));
      model.close();
      console.log(`${lines.length} pairs`);
      expect(Array.from(ts)).toEqual(Array.from(py));
    }, 600_000);
  },
);

describe.skipIf(!JSONL || !haveLib || !process.env.EDENRT_REC_MODEL)(
  "tokenize: recall MaxSim, TS vs Python inputs",
  () => {
    test("every test request against every test item scores the same", () => {
      const lines = testLines().filter((l) => l.k === "rec");
      const model = EdenModel.load(process.env.EDENRT_REC_MODEL!);
      const fromPy = (l: DumpLine): RecToken[] =>
        (l.t1 as [number[], keyof typeof REC_TYPES, string | null][]).map(([b, ty, key]) => ({
          ids: b,
          type: REC_TYPES[ty],
          ident: key === null ? null : crc32(key),
        }));
      const fromTs = (l: DumpLine): RecToken[] =>
        l.req ? recallInput(l.text!, l.now, true) : recallItemInput(l.item!, l.now);
      const scores = (tok: (l: DumpLine) => RecToken[]) => {
        const store = model.encodeItems(lines.filter((l) => !l.req).map(tok), 2);
        return lines
          .filter((l) => l.req)
          .map((l) => Array.from(model.maxsimAll(model.encodeRequest(tok(l)), store, 2)));
      };
      const ts = scores(fromTs);
      const py = scores(fromPy);
      model.close();
      console.log(`${ts.length} requests x ${ts[0]?.length} items`);
      expect(ts).toEqual(py);
    }, 600_000);
  },
);
