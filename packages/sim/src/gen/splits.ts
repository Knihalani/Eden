/**
 * The generalisation benchmark's splits (plans/generalisation.md, D2350), fixed before any question was written.
 * Enron people were drawn at random (seed 2350) among the 115 maildirs with more than 800 files; the first four of the
 * draw's shuffled order are development, the rest locked test. Issues are a source kind held out whole: no issue
 * corpus is in development. Question kinds are held out the same way: `list` appears only in test. (A "latest" kind
 * was dropped before writing: a writer reading a sample cannot know which item is newest in the whole corpus.)
 */
export type QuestionKind = "lookup" | "who" | "when" | "list";

export interface Split {
  name: "dev" | "test";
  kinds: QuestionKind[];
  corpora: { origin: "enron" | "stackexchange" | "github"; name: string }[];
}

export const SPLITS: Split[] = [
  {
    name: "dev",
    kinds: ["lookup", "who", "when"],
    corpora: [
      { origin: "enron", name: "hodge-j" },
      { origin: "enron", name: "steffes-j" },
      { origin: "enron", name: "donohoe-t" },
      { origin: "enron", name: "lewis-a" },
      { origin: "stackexchange", name: "freelancing" },
      // Added by D2358, after the first dev set was spent on D2351–D2357: six more Enron people drawn among the
      // same 115 maildirs, the ten above excluded (seed 2357), and two more forums.
      { origin: "enron", name: "scott-s" },
      { origin: "enron", name: "lokey-t" },
      { origin: "enron", name: "skilling-j" },
      { origin: "enron", name: "dean-c" },
      { origin: "enron", name: "presto-k" },
      { origin: "enron", name: "lenhart-m" },
      { origin: "stackexchange", name: "pm" },
      { origin: "stackexchange", name: "writers" },
    ],
  },
  {
    name: "test",
    kinds: ["lookup", "who", "when", "list"],
    corpora: [
      { origin: "enron", name: "williams-j" },
      { origin: "enron", name: "quigley-d" },
      { origin: "enron", name: "hyatt-k" },
      { origin: "enron", name: "linder-e" },
      { origin: "enron", name: "whalley-l" },
      { origin: "enron", name: "blair-l" },
      { origin: "stackexchange", name: "woodworking" },
      { origin: "stackexchange", name: "opensource" },
      { origin: "github", name: "huggingface/datasets" },
    ],
  },
];
