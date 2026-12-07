/** One macrotask turn: every promise continuation already queued has run. */
export const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Turns until `cond` holds; throws rather than hang when it never does. */
export const until = async (cond: () => boolean, turns = 1_000) => {
  for (let n = 0; !cond(); n++) {
    if (n >= turns) throw new Error("condition never held");
    await tick();
  }
};
