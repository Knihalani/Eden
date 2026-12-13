import { CLASS, classOf, tokenizeInto, Vocab, WORD_PART } from "@eden/primitives";
import { stemWord } from "./intent";
import { isStopword } from "./text";

/** The contact verbs in their surface shapes; the lane reads every form through `stemWord`, so "wrote" is
 * `wrot` here exactly as it is in the cue. */
const CONTACT_VERB_SURFACE = [
  "reach",
  "contact",
  "email",
  "speak",
  "spoke",
  "spoken",
  "talk",
  "message",
  "write",
  "wrote",
  "written",
  "send",
  "sent",
  "ping",
  "touch",
];

/** The contact verbs' stem shapes, as the lane's topic test reads them. */
const CONTACT_VERB_STEMS = new Set(CONTACT_VERB_SURFACE.map(stemWord));

/** Modal, modifier and interrogative words of the contact clause itself: they mark how, whether or whom
 * contact happened, never what it was about. `able` is not here: it is modal only in its "able to" shape,
 * while a capitalised or lowercase name can be exactly the contact. */
const CONTACT_FUNCTION_WORDS = new Set(["actually", "already", "whom", "whose"].map(stemWord));

/** The composite instruction's imperative verbs. They are noise only in verb position: "search the web" is
 * procedure, but "about the search" can be exactly the contact's topic. */
const CONTACT_COMMAND_STEMS = new Set(["cut", "drop", "exclude", "find", "remove", "search", "skip"].map(stemWord));
const COMMAND_LEADERS = new Set(["and", "or", "so", "then", "to", "before", "please", "can", "could", "would"]);
const COMMAND_OBJECTS = new Set(["any", "them", "those", "these"]);

/** Pronoun and negation contractions the shared tokenizer keeps as one term. */
const FUNCTION_CONTRACTION = /^(?:i|you|we|they|he|she|it)['’](?:m|ve|re|ll|d)$|n['’]t$/;

/** Abbreviations whose final full stop does not end the sentence; one-letter initials are read from the raw gap. */
const FINAL_PERIOD_ABBREVIATIONS = new Set(["dr", "mr", "mrs", "ms", "prof", "sr", "jr", "st", "vs", "inc", "ltd"]);

/** Whether `able` belongs to a nearby "able to" modal rather than naming a contact or company. */
const modalAbleAt = (stems: string[], i: number, breaks: boolean[]): boolean => {
  for (let j = i + 1; j <= Math.min(stems.length - 1, i + 3); j++) {
    if (breaks[j]) return false;
    if (stems[j] === "to" && stems[j - 1] !== "up") return true;
  }
  return false;
};

/** Whether a command stem is in verb position, with a sentence break enough to open a new imperative. */
const commandAt = (words: string[], i: number, breaks: boolean[]): boolean => {
  const object = COMMAND_OBJECTS.has(words[i + 1] ?? "") && !breaks[i + 1];
  return i === 0 || breaks[i]! || COMMAND_LEADERS.has(words[i - 1] ?? "") || object;
};

/** Whether the word is part of the instruction's machinery rather than its topic. */
const operationalAt = (words: string[], stems: string[], i: number, breaks: boolean[]): boolean => {
  const word = words[i]!;
  const stem = stems[i]!;
  if (CONTACT_FUNCTION_WORDS.has(stem) || FUNCTION_CONTRACTION.test(word)) return true;
  if (stem === "able") return modalAbleAt(stems, i, breaks);
  return CONTACT_COMMAND_STEMS.has(stem) && commandAt(words, i, breaks);
};

export interface ContactTopicScan {
  /** Topic evidence near a contact verb. Empty when the contact clause itself is bare or anaphoric. */
  topic: Set<string>;
  /** Words that are never topic evidence in this cue, including positional imperative use. */
  noise: Set<string>;
}

/**
 * The contact enumeration's own scan (D2323, amended by D2326): the content words within a few words of the
 * cue's contact verbs, with the cue's instruction machinery read apart. A composite instruction ("find X … cut any I've
 * reached out to") reads as one cue, and the main intent's procedural vocabulary — the search, the web, the
 * startup — is no part of the contact topic: measured live, the composite seated org threads matching its
 * noise where the plain ask seated every outreach thread. The topic attaches to the contact verb wherever
 * the verb appears — "angel investors I should reach out to" carries it as much as the cross-off clause —
 * so the window needs no anaphora resolution. Empty, the lane falls back to the cue's remaining content
 * words: an anaphoric bare clause has no worse answer.
 */
const scanNoiseAt = (words: string[], stems: string[], i: number, breaks: boolean[]): boolean =>
  isStopword(words[i]!) ||
  stems[i] === "out" ||
  CONTACT_VERB_STEMS.has(stems[i]!) ||
  operationalAt(words, stems, i, breaks);

/** The token's end in the raw cue, because folding can change its string's length. */
const rawTokenEnd = (raw: string, start: number): number => {
  let end = start;
  while (end < raw.length) {
    const c = raw.charCodeAt(end);
    if (((c < 128 ? CLASS[c]! : classOf(c)) & WORD_PART) === 0) break;
    end++;
  }
  return end;
};

/** Whether a sentence boundary lies between the previous token and token `i`; the tokenizer itself drops it. */
const sentenceBreakBefore = (raw: string, words: string[], starts: number[], i: number): boolean => {
  const gap = raw.slice(rawTokenEnd(raw, starts[i - 1]!), starts[i]!);
  if (!/[.!?…\n]/.test(gap)) return false;
  return !FINAL_PERIOD_ABBREVIATIONS.has(words[i - 1]!) && !/(?:^|\s)\p{L}\.\s*$/u.test(gap);
};

interface ScanTerms {
  words: string[];
  stems: string[];
  breaks: boolean[];
}

const scanTerms = (raw: string): ScanTerms => {
  const vocab = new Vocab();
  const ids = new Uint32Array(raw.length);
  const startIds = new Uint32Array(raw.length);
  const count = tokenizeInto(raw, vocab, true, ids, startIds);
  const words: string[] = new Array(count);
  const starts: number[] = new Array(count);
  for (let i = 0; i < count; i++) {
    words[i] = vocab.term(ids[i]!);
    starts[i] = startIds[i]!;
  }
  const breaks = new Array(count).fill(false);
  for (let i = 1; i < count; i++) breaks[i] = sentenceBreakBefore(raw, words, starts, i);
  return { words, stems: words.map((w) => stemWord(w)), breaks };
};

const scanNoise = ({ words, stems, breaks }: ScanTerms): Set<string> => {
  const noise = new Set<string>();
  const content = new Set<string>();
  for (let i = 0; i < words.length; i++) {
    const stem = stems[i]!;
    if (scanNoiseAt(words, stems, i, breaks)) {
      if (!content.has(stem)) noise.add(stem);
    } else {
      content.add(stem);
      noise.delete(stem);
    }
  }
  return noise;
};

const clauseAround = (breaks: boolean[], count: number, i: number): [number, number] => {
  let start = i;
  while (start > 0 && !breaks[start]) start--;
  let end = i;
  while (end + 1 < count && !breaks[end + 1]) end++;
  return [start, end];
};

const scanTopic = ({ words, stems, breaks }: ScanTerms): Set<string> => {
  const topic = new Set<string>();
  for (let i = 0; i < words.length; i++) {
    if (!CONTACT_VERB_STEMS.has(stems[i]!)) continue;
    const [clauseStart, clauseEnd] = clauseAround(breaks, words.length, i);
    for (let j = Math.max(clauseStart, i - 6); j <= Math.min(clauseEnd, i + 6); j++) {
      if (j !== i && !scanNoiseAt(words, stems, j, breaks)) topic.add(stems[j]!);
    }
  }
  return topic;
};

export function scanContactTopic(raw: string): ContactTopicScan {
  const terms = scanTerms(raw);
  return { topic: scanTopic(terms), noise: scanNoise(terms) };
}

/** The contact clause's scoped topic, for tests and callers that do not need the fallback noise scan. */
export function contactTopicWords(raw: string): Set<string> {
  return scanContactTopic(raw).topic;
}
