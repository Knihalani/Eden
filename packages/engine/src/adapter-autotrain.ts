/**
 * Self-supervised adapter training over a user's own embedded items — the production shape of the
 * measured arc in docs/research/realcorpus-adapter-1206.md. No labels and no benchmark knowledge:
 *
 *   positives — the user's own items that do not read as mass distribution; these are the personal
 *               facts retrieval must surface.
 *   queries   — written synthetically per positive by the deployment's small chat model ("what
 *               would the owner ask that this item answers"), so the training pairs cost one small
 *               generation each and no human input at all.
 *   negatives — items matching mass-distribution boilerplate signatures (no-reply senders,
 *               unsubscribe footers, confidentiality and distribution-list boilerplate), the pure
 *               noise class; measured to outperform query-relative hard-negative mining, because
 *               hard negatives are topically dense and training against them suppresses real signal.
 *
 * Cost shape: one embedding pass over a few hundred sampled items plus one small generation per
 * positive, then under a minute of CPU — all once per user, in the background, after the first
 * corpus embed. The result installs into the live SemanticIndex, whose entries then re-embed under
 * the trained geometry. Everything downstream (ask seating, push pools, proactive injection)
 * benefits without further change because the adaptation happens inside the dense lane itself.
 */
import type { ContextItem } from "@eden/protocol";
import type { Embedder } from "@eden/llm";
import { trainAdapter, MASS_DISTRIBUTION, type TrainingPair, type TrainedAdapter } from "./adapter-train";

export interface AutoTrainOptions {
  /** Most personal items trained as positives. Default 24. */
  maxPositives?: number;
  /** Most mass-distribution items trained as negatives. Default 120. */
  maxNegatives?: number;
  /** Item characters embedded, matching the dense lane's own window. Default 1600. */
  itemChars?: number;
  /** Training steps; default 1500 — measured ample at rank 32 in the torch reference runs. */
  steps?: number;
  /** Deterministic sampling seed. Default 0. */
  seed?: number;
  /** Personal-fact screen: candidates the model judges not to be about the user's own life drop out
   * before query generation. Measured necessary on real corpora — unscreened sampling trains on
   * business noise as positives and collapses geometry toward it (0 false positives, 75% recall
   * with a 4b local model on the real-corpus benchmark). */
  screenPositive?: (itemText: string) => Promise<boolean>;
  /** Within-class hard negatives per step — other positives the same query must outrank. Default 4:
   * measured on the real corpus to lift held-out correct-first ordering from 6/8 to 8/8 at triple the
   * margin, because personal-class compression is the adapter's dominant failure at scale. Zero disables. */
  hardPerStep?: number;
}

/** Write the question a personal item answers — the synthetic-query step. Implementations wrap
 * the deployment's small chat model; failure for one item drops that item rather than the run. */
export type QueryWriter = (itemText: string) => Promise<string | null>;

const QUERY_PROMPT = (text: string) =>
  "Read this personal item and write one short natural question its owner might ask whose answer " +
  "is in it. Output ONLY the question, no preamble.\n\nITEM:\n" +
  text +
  "\n\nQUESTION:";

export function syntheticQueryPrompt(text: string): string {
  return QUERY_PROMPT(text);
}

/** The personal-fact screen's prompt: binary, a handful of tokens out, temperature zero. The text
 * arrives already windowed (`itemChars`, the same window the trainer embeds) — truncating further here
 * once hid facts past the cut from the classifier and dropped items it never really read. */
export function positiveScreenPrompt(text: string): string {
  return (
    `Read this email or note:\n---\n${text}\n---\n` +
    "Does it contain a personal fact about the reader's own life — their home, money, insurance, " +
    "family, health, appointments, travel, or plans? Answer exactly yes or no."
  );
}

function seededShuffle<T>(arr: T[], seed: number): T[] {
  let a = seed >>> 0 || 1;
  const rand = () => {
    a ^= a << 13;
    a ^= a >>> 17;
    a ^= a << 5;
    a >>>= 0;
    return a / 4294967296;
  };
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function embedInBatches(embedder: Embedder, texts: readonly string[], batchSize = 16): Promise<number[][]> {
  const out: number[][] = [];
  return (async () => {
    for (let i = 0; i < texts.length; i += batchSize) {
      out.push(...(await embedder.embed(texts.slice(i, i + batchSize) as string[])));
    }
    return out;
  })();
}

/**
 * Train an adapter over the user's own items. Returns null when the corpus is too small or too
 * uniform to train against — a handful of items or no mass-distribution noise at all means base
 * geometry is the right answer, and the caller keeps it.
 *
 * Never throws for content reasons: one unreadable item or one failed generation degrades the
 * sample, not the run. Embedder endpoint failure propagates — the caller treats it as "not now".
 */
export async function autoTrainAdapter(
  items: readonly ContextItem[],
  embedder: Embedder,
  writeQuery: QueryWriter,
  options: AutoTrainOptions = {},
): Promise<TrainedAdapter | null> {
  const maxPositives = options.maxPositives ?? 24;
  const maxNegatives = options.maxNegatives ?? 120;
  const itemChars = options.itemChars ?? 1600;
  const seed = options.seed ?? 0;

  const textOf = (item: ContextItem) => `${item.title}\n${item.text}`.slice(0, itemChars);
  const isNoise = (item: ContextItem) => MASS_DISTRIBUTION.test(textOf(item));

  const shuffled = seededShuffle([...items], seed);
  const noiseItems = shuffled.filter(isNoise).slice(0, maxNegatives);
  // Oversample candidates when a screen runs: most corpora are mostly noise-shaped, so filling the
  // positive set asks the screen about several times as many items as will survive it.
  const candidates = shuffled
    .filter((it) => !isNoise(it))
    .slice(0, options.screenPositive ? maxPositives * 3 : maxPositives);
  // Eligibility before any model spend: a corpus too uniform to train against must not bill
  // screening calls on paid endpoints — the rejection is computable from the items alone.
  if (noiseItems.length < 8) return null;
  let personalItems = candidates;
  if (options.screenPositive) {
    const screen = options.screenPositive;
    const kept: ContextItem[] = [];
    for (const item of candidates) {
      if (kept.length >= maxPositives) break;
      const pass = await screen(textOf(item)).catch(() => false);
      if (pass) kept.push(item);
    }
    personalItems = kept;
  }
  if (personalItems.length < 4) return null;

  // Synthetic queries first: items whose generation fails drop out before embeddings are spent.
  const withQueries: { item: ContextItem; query: string }[] = [];
  for (const item of personalItems) {
    const query = await writeQuery(textOf(item)).catch(() => null);
    if (query && query.trim().length > 8) withQueries.push({ item, query: query.trim() });
  }
  if (withQueries.length < 4) return null;

  const itemVecs = await embedInBatches(
    embedder,
    withQueries.map((p) => textOf(p.item)),
  );
  const queryVecs = await embedInBatches(
    embedder,
    withQueries.map((p) => p.query),
  );
  const negVecs = await embedInBatches(
    embedder,
    noiseItems.map((it) => textOf(it)),
  );

  const pairs: TrainingPair[] = withQueries.map((p, i) => ({
    query: queryVecs[i]!,
    positive: itemVecs[i]!,
  }));
  return await trainAdapter(pairs, negVecs, {
    steps: options.steps ?? 1500,
    seed,
    hardPerStep: options.hardPerStep ?? 4,
  });
}
