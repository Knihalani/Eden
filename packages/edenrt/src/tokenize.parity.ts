/**
 * Compares the TypeScript tokenisers with the Python reference written by tools/dump_tokens.py.
 *
 *   bun packages/edenrt/src/tokenize.parity.ts TOKENS.jsonl     (also run by tokenize.test.ts when
 *                                                                 EDENRT_TOKENS_JSONL names the file)
 */
import { readFileSync } from "node:fs";
import {
  crc32,
  linkInput,
  linkTokens,
  recallInput,
  recallItemInput,
  REC_MAXLEN,
  REC_TYPES,
  type Item,
} from "./tokenize";

type PyRecToken = [number[], keyof typeof REC_TYPES, string | null];
interface LinkSide {
  r: string[];
  b: string[];
  bags: number[][];
  segs: number[];
}
interface Line {
  k: "link" | "rec";
  set: string;
  now: number;
  req?: string | boolean;
  text?: string;
  item?: Item;
  t0: LinkSide | PyRecToken[];
  t1: LinkSide | PyRecToken[];
}

export interface ParityReport {
  /** `${kind}:${set}:t${time}` -> [lines, identical]. */
  counts: Record<string, [number, number]>;
  /** Recall lines whose Python sequence is longer than 160 tokens (compared with its first 160), per key. */
  cut: Record<string, number>;
  mismatches: { where: string; detail: string }[];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function firstDiff(a: readonly unknown[], b: readonly unknown[]): string {
  const i = a.findIndex((x, j) => !same(x, b[j]));
  const at = i < 0 ? Math.min(a.length, b.length) : i;
  return `at ${at}: ts ${JSON.stringify(a.slice(at, at + 4))} py ${JSON.stringify(b.slice(at, at + 4))} (len ${a.length} / ${b.length})`;
}

function checkLink(l: Line, time: boolean, py: LinkSide): string | null {
  const opts = { time };
  const [r, b] = linkTokens(l.req as string, l.item!, l.now, opts);
  if (!same(r, py.r)) return `request tokens ${firstDiff(r, py.r)}`;
  if (!same(b, py.b)) return `item tokens ${firstDiff(b, py.b)}`;
  const seq = linkInput(l.req as string, l.item!, l.now, opts);
  if (!same(seq.bags, py.bags)) return `bags ${firstDiff(seq.bags, py.bags)}`;
  if (!same(seq.segs, py.segs)) return `segs ${firstDiff(seq.segs, py.segs)}`;
  return null;
}

function checkRec(l: Line, time: boolean, py: PyRecToken[]): string | null {
  const opts = { time };
  const got = l.req ? recallInput(l.text!, l.now, true, opts) : recallItemInput(l.item!, l.now, opts);
  // Python leaves some sequences longer than the model's 160 positions; the port cuts them (recallInput).
  const want = py
    .slice(0, REC_MAXLEN)
    .map(([ids, ty, key]) => ({ ids, type: REC_TYPES[ty], ident: key === null ? null : crc32(key), key }));
  const norm = got.map((t) => ({ ids: t.ids, type: t.type, ident: t.ident, key: t.key }));
  return same(norm, want) ? null : `tokens ${firstDiff(norm, want)}`;
}

/** Checks every line of a dump_tokens.py file; `max` caps the mismatches kept. */
export function parity(path: string, max = 20): ParityReport {
  const rep: ParityReport = { counts: {}, cut: {}, mismatches: [] };
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    if (raw) checkLine(JSON.parse(raw) as Line, rep, max);
  }
  return rep;
}

function checkLine(l: Line, rep: ParityReport, max: number) {
  for (const time of [false, true]) {
    const key = `${l.k}:${l.set}:t${time ? 1 : 0}`;
    const py = time ? l.t1 : l.t0;
    const err = l.k === "link" ? checkLink(l, time, py as LinkSide) : checkRec(l, time, py as PyRecToken[]);
    countCut(rep, key, py);
    const c = (rep.counts[key] ??= [0, 0]);
    c[0]++;
    if (!err) c[1]++;
    else if (rep.mismatches.length < max) rep.mismatches.push({ where: `${key} ${describe(l)}`, detail: err });
  }
}

function countCut(rep: ParityReport, key: string, py: Line["t0"]) {
  if (Array.isArray(py) && py.length > REC_MAXLEN) rep.cut[key] = (rep.cut[key] ?? 0) + 1;
}

const describe = (l: Line) =>
  l.k === "link"
    ? `req ${JSON.stringify(l.req)} item ${JSON.stringify(l.item!.title)}`
    : JSON.stringify(l.text ?? l.item!.title);

if (import.meta.main) {
  const rep = parity(process.argv[2]!);
  console.log(JSON.stringify(rep.counts, null, 1));
  console.log("cut to 160:", JSON.stringify(rep.cut));
  for (const m of rep.mismatches) console.log(`${m.where}\n  ${m.detail}`);
}
