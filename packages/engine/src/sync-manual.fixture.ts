export const T0 = Date.UTC(2026, 10, 10, 9);

/** A clock and a timer that move only when told. */
export function manual() {
  let t = T0;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const live = () => timers.filter((x) => x.live).sort((a, b) => a.at - b.at);
  return {
    now: () => t,
    set t(v: number) {
      t = v;
    },
    after: (ms: number, fn: () => void) => {
      const timer = { at: t + ms, fn, live: true };
      timers.push(timer);
      return () => void (timer.live = false);
    },
    /** Timers set and not yet fired or cancelled: how long from now each is due. */
    waits: () => live().map((x) => x.at - t),
    /** Timers ever set. */
    set: () => timers.length,
    /** Moves the clock `ms` on, firing each timer due on the way at its own time; `settle` runs after each. */
    async advance(ms: number, settle: () => Promise<void>) {
      const end = t + ms;
      for (let next = live()[0]; next && next.at <= end; next = live()[0]) {
        t = next.at;
        next.live = false;
        next.fn();
        await settle();
      }
      t = end;
    },
  };
}
