import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReaderInput } from "@eden/engine";
import { PRESETS } from "./presets";
import { allMissedHint, cacheModels, DEFAULT_READER_MODEL } from "./reader-disk";
import {
  beforeModelLine,
  CountingReader,
  INTENT_INERT,
  intentMismatch,
  intentOfRun,
  intentState,
  OracleReaderMaker,
  type StubLogLine,
} from "./reader-stub";

const lab = import.meta.dir;
const cards = join(lab, "..", "..", "lab", "cards", "cards-train.jsonl");
// Every scratch directory this file makes, removed when it is done (each run used to leave its own in /tmp).
const scratchDirs: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "funnel-flags-"));
  scratchDirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});
const noKey = { ...process.env, OPENROUTER_API_KEY: "" };
// Every run below has the preset's sync capped at 100 items a user (3,000 by default): it still backfills, polls and
// counts, but storing 3,000 items was 0.8 s of each run's 2.5 s CPU (bun --cpu-prof), and no check here needs them.
// The reader's push (`pushCandidates` 0): these runs check the reader's outputs and its replay, which the default's
// candidates push (D237) does not call.
// A small sync keeps the runs quick. At a cap of 100 every world source's copy is cut, and `syncLocalComplete` (D264)
// would search them live: at `--time 0.05` a lookup's deadline is 75 ms, which a loaded machine's searches race, so a
// task's finds would depend on timing. These tests check the sharding, not that, so cut copies answer locally here.
const smallSync = { syncMaxItems: 100, pushCandidates: 0, syncLocalComplete: false };
// The timed runs below also take every synced copy as current (a chance of 1 is never reached), so no lookup makes an
// on-demand poll: whether a poll beat the lookup's deadline depends on the machine's load, and a source polled late
// is searched live, which changes a task's calls and finds between two runs (D842: once the sim's calendar stopped
// changing in the future, its poll came due and raced the deadline in about half the pairs under the cold gate).
const timedSync = { ...smallSync, syncStaleChance: 1 };
// The pairs below that compare two runs also lift the card drain's 250 ms wall-clock gather cut (`gatherMs`,
// `CardEnricher.gather`): under load the cut fell at another store, and a run's card calls and items carded moved
// (the neutral block's `use.cards` read 25 calls and 74 carded against 24 and 57, in 3 of 8 runs on a loaded machine).
// Without the cut a batch holds what the stores bring, as on an idle machine, so the counts are the items', not the
// load's, and the comparison stays exact.
const noGatherCut = ["--card-limits", JSON.stringify({ gatherMs: null })];

type Run = { status: number | null; stdout: string; stderr: string; out: string };
/** `bun args…` in a child process without blocking this one, so the runs below can go out together. */
const spawn = async (args: string[], out: string): Promise<Run> => {
  const p = Bun.spawn(["bun", ...args], { env: noKey, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { status, stdout, stderr, out };
};

/** hidden-funnel.ts on train1 seed 41, the first `limit` tasks of each variant, no model. */
const funnel = (config: Record<string, unknown>, extra: string[], limit = 2) => {
  const out = join(scratch(), "f.json");
  return spawn(
    [
      join(lab, "hidden-funnel.ts"),
      ...["--suite", "train1", "--seeds", "41", "--limit", String(limit), "--ask", "--no-record"],
      ...["--config", JSON.stringify(config), "--cards", cards, "--json", out, ...extra],
    ],
    out,
  );
};

/** The per-task output files a funnel.ts run writes (they shard with `--jobs`, audit 2026-11-06). */
const OUTPUT_FLAGS = ["ask-diag", "packets", "card-log", "reader-log", "candidates"];
/**
 * funnel.ts on train1 seeds 41 and 42 (two seeds make two shards, so `--jobs 2` really runs two at a time), with every
 * per-task output file, into its own directory. One pair of runs serves both the `--time` shard check and the output
 * files' (D819): the files used to come from a second pair at `--time 0`, about 6.5 s of CPU for the same merge code
 * (`partFiles`, `partArgs` and `mergeOutputs` do not read `--time`). The `--time 0` grouping (`groupShards`) still runs
 * end to end in the SIGTERM run below, and its blocks are unit-tested in funnel-merge.test.ts.
 */
const funnelTimed = async (jobs: string) => {
  const dir = scratch();
  const run = await spawn(
    [
      join(lab, "funnel.ts"),
      ...["--suite", "train1", "--seeds", "41,42", "--jobs", jobs, "--set", JSON.stringify(timedSync)],
      ...["--json", join(dir, "f.json")],
      // One task per variant and seed. Not a smaller --time: at 0.005 the sleeps are as short as a loaded machine's
      // scheduling jitter, and a task's call counts then changed between the two runs (seen once in three runs).
      ...["--", "--time", "0.05", "--limit", "1", ...noGatherCut],
      ...OUTPUT_FLAGS.flatMap((f) => [`--${f}`, join(dir, `${f}.jsonl`)]),
    ],
    join(dir, "f.json"),
  );
  return { ...run, dir };
};

/**
 * funnel.ts sharding `--ask-diag` over 2 processes, sent `signal` once a part file exists. Returns its exit status,
 * how many parts were seen, and the part files left a second after it exited (a late child write would show there).
 */
/** funnel.ts with `--neutral` at `--time 0` (the default's process blocks, `groupShards`), into its own directory. */
const funnelNeutral = (jobs: string) => {
  const out = join(scratch(), "f.json");
  return spawn(
    [
      join(lab, "funnel.ts"),
      ...["--suite", "train1", "--seeds", "41,42", "--jobs", jobs, "--set", JSON.stringify(smallSync)],
      ...["--json", out, "--", "--limit", "2", "--neutral", ...noGatherCut],
    ],
    out,
  );
};

const funnelSignalled = async (signal: "SIGTERM" | "SIGINT") => {
  const dir = scratch();
  const p = Bun.spawn(
    [
      "bun",
      join(lab, "funnel.ts"),
      ...["--suite", "train1", "--seeds", "41,42", "--jobs", "2", "--set", JSON.stringify(smallSync)],
      ...["--json", join(dir, "f.json"), "--", "--ask-diag", join(dir, "diag.jsonl")],
    ],
    { env: noKey, stdout: "ignore", stderr: "ignore" },
  );
  const parts = () => readdirSync(dir).filter((n) => n.includes(".part-"));
  const deadline = Date.now() + 30_000;
  while (parts().length === 0 && p.exitCode === null && Date.now() < deadline) await Bun.sleep(50);
  const partsSeen = parts().length;
  p.kill(signal);
  const status = await p.exited;
  await Bun.sleep(1000);
  return { status, partsSeen, partsLeft: parts() };
};
// The end-to-end runs are single-threaded child processes (mostly sleeps, for the shards). They start together
// here, before any test, and each test awaits its own: one after another they cost the sum of their wall times.
// The default's stub run assertions are in reader-stub.test.ts, on the stub run that file makes anyway.
let runs: {
  overlap: Promise<Run>;
  solo: Promise<Run & { dir: string }>;
  sharded: Promise<Run & { dir: string }>;
  neutralSolo: Promise<Run>;
  neutralSharded: Promise<Run>;
  missNoModel: Promise<Run>;
  missModel: Promise<Run>;
  soloWhy: Promise<Run>;
  signalled: Promise<{ status: number | null; partsSeen: number; partsLeft: string[] }>;
};
// A reader cache with one line recorded under a model that is not the default: every prompt of a run misses it.
let otherCache = "";
beforeAll(() => {
  otherCache = join(scratch(), "rc.jsonl");
  const line = { k: "0".repeat(40), text: "{}", usage: {}, costUsd: 0, latencyMs: 0, model: "claude-haiku-5-5" };
  writeFileSync(otherCache, `${JSON.stringify(line)}\n`);
  const replay = (extra: string[]) =>
    funnel(smallSync, ["--reader", "replay", "--reader-cache", otherCache, ...extra], 1);
  runs = {
    overlap: funnel({ ...PRESETS["minus-reader"], ...PRESETS["minus-intent"], ...smallSync }, ["--overlap"], 3),
    solo: funnelTimed("1"),
    sharded: funnelTimed("2"),
    neutralSolo: funnelNeutral("1"),
    neutralSharded: funnelNeutral("2"),
    missNoModel: replay([]),
    missModel: replay(["--reader-model", "claude-haiku-5-5"]),
    signalled: funnelSignalled("SIGTERM"),
    // `--record` and `--reader live` keep one process and say why. The flag after them is unknown, so hidden-funnel.ts
    // exits 2 before anything runs: nothing is recorded or read, and no key is in the env either way.
    soloWhy: (async () => {
      const env = { ...noKey, HAIKU_API_KEY: "", ANTHROPIC_API_KEY: "" };
      const p = Bun.spawn(
        [
          "bun",
          join(lab, "funnel.ts"),
          ...["--suite", "train1", "--seeds", "41,42", "--jobs", "2", "--record"],
          ...["--", "--reader", "live", "--no-such-flag"],
        ],
        { env, stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, status] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited,
      ]);
      return { status, stdout, stderr, out: "" };
    })(),
  };
});

describe("intent state (inert without a replay)", () => {
  test("off without intent; inert with intent and nothing replayed; live once any request replayed", () => {
    expect(intentState({}, { asked: 10, found: 3 })).toBe("off");
    expect(intentState({ intent: true }, undefined)).toBe("inert");
    expect(intentState({ intent: true }, { asked: 10, found: 0 })).toBe("inert");
    expect(intentState({ intent: true }, { asked: 10, found: 1 })).toBe("live");
  });

  test("a run's file gives its state; an older file with intent configured is unknown", () => {
    expect(intentOfRun({ config: { intent: true }, intent: { state: "live" } })).toBe("live");
    expect(intentOfRun({ config: { intent: false } })).toBe("off");
    expect(intentOfRun({ config: {} })).toBe("off");
    expect(intentOfRun({ config: { intent: true } })).toBe("unknown");
  });

  test("a no-model screen compares only like intent states", () => {
    expect(intentMismatch("inert", "inert")).toBeNull();
    expect(intentMismatch("inert", "off")).toContain("baseline's intent is off");
    expect(intentMismatch("live", "unknown")).toContain("unknown");
  });
});

describe("no-model readers write --reader-log lines", () => {
  const input: ReaderInput = {
    request: "Book the room for Friday",
    items: [{ id: "p1", source: "mail", title: "t", date: "2026-11-01", from: "", text: "x", hash: "h" }],
    today: "2026-11-03",
  };
  test("the stub logs the prompt a model would read and its empty verdict", async () => {
    const lines: StubLogLine[] = [];
    const r = new CountingReader();
    r.log = (l) => lines.push(l);
    await r.read(input);
    expect(lines.length).toBe(1);
    expect(lines[0]!.prompt).toContain("Book the room for Friday");
    expect(lines[0]!.reply).toEqual({ bears: [], rejected: [], costUsd: 0 });
  });
  test("the oracle logs its verdict, and still counts the call", async () => {
    const lines: StubLogLine[] = [];
    const o = new OracleReaderMaker();
    o.planted = new Map([["p1", "hidden"]]);
    o.log = (l) => lines.push(l);
    const got = await o.read(input);
    expect(got.bears?.map((b) => b.i)).toEqual([0]);
    expect(lines[0]!.reply).toEqual(got);
    expect(o.calls).toBe(1);
  });
});

describe("all reader prompts missed and no --reader-model (devloop-paid-reader-replay-exists)", () => {
  const all = { replayed: 0, sent: 0, missed: 1250 };
  test("names --reader-model and the models the cache was recorded as", () => {
    const hint = allMissedHint(all, false, ["claude-haiku-5-5"]);
    expect(hint).toContain("all 1250 reader prompts missed");
    expect(hint).toContain("--reader-model");
    expect(hint).toContain("recorded as claude-haiku-5-5");
    expect(hint).toContain(DEFAULT_READER_MODEL);
    // A cache made under the default model names no other model (its full miss is a stale cache).
    expect(allMissedHint(all, false, [DEFAULT_READER_MODEL])).not.toContain("recorded as");
    expect(allMissedHint(all, false)).not.toContain("recorded as");
  });
  test("silent when the model was named, nothing missed, or anything replayed, sent or subset-answered", () => {
    expect(allMissedHint(all, true, ["claude-haiku-5-5"])).toBeNull();
    expect(allMissedHint({ replayed: 0, sent: 0, missed: 0 }, false)).toBeNull();
    expect(allMissedHint({ replayed: 648, sent: 0, missed: 5 }, false)).toBeNull();
    expect(allMissedHint({ replayed: 0, sent: 1, missed: 5 }, false)).toBeNull();
    expect(allMissedHint({ replayed: 0, sent: 0, missed: 5, subset: 3 }, false)).toBeNull();
  });
  test("cacheModels: distinct and sorted; empty for no file, a .gz or torn lines", () => {
    const f = join(scratch(), "models.jsonl");
    writeFileSync(
      f,
      `${JSON.stringify({ model: "b" })}\n{"model": "a"}\n{"model":\n\n${JSON.stringify({ model: "b" })}\n`,
    );
    expect(cacheModels(f)).toEqual(["a", "b"]);
    expect(cacheModels("")).toEqual([]);
    expect(cacheModels(join(scratch(), "none.jsonl"))).toEqual([]);
    expect(cacheModels(`${f}.gz`)).toEqual([]);
  });
  test("end to end: hidden-funnel prints the hint without --reader-model, and not with it", async () => {
    const [bare, named] = await Promise.all([runs.missNoModel, runs.missModel]);
    // Both runs missed every prompt, so both exit 3 at the miss gate (no --allow-misses).
    expect(bare.status).toBe(3);
    expect(bare.stdout).toContain("READER MISSES");
    expect(bare.stdout).toContain("READER HINT");
    expect(bare.stdout).toContain("recorded as claude-haiku-5-5");
    expect(named.status).toBe(3);
    expect(named.stdout).toContain("READER MISSES");
    expect(named.stdout).not.toContain("READER HINT");
  }, 60_000);
  test("a gzipped --reader-cache is refused with the gunzip step", () => {
    const r = spawnSync(
      "bun",
      [
        join(lab, "hidden-funnel.ts"),
        "--suite",
        "train1",
        "--seeds",
        "41",
        "--limit",
        "1",
        "--ask",
        "--no-record",
      ].concat(["--reader", "replay", "--reader-cache", "x.jsonl.gz"]),
      { encoding: "utf8", env: noKey },
    );
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("is compressed: gunzip -c it into .local/");
  });
});

describe("delivered before the first model call", () => {
  test("counts delivered tasks the reply or the first drain carried", () => {
    const rows = [
      { variant: "hidden" as const, delivered: true, beforeModel: true },
      { variant: "hidden" as const, delivered: true, beforeModel: false },
      { variant: "hidden" as const, delivered: false },
      { variant: "control" as const, delivered: true, beforeModel: true },
    ];
    expect(beforeModelLine(rows, 1500)).toBe(
      "delivered before first model call (observe wait 1500 ms): hidden 1 of 2 delivered (3 tasks), " +
        "decoys 1 of 1 delivered (1 tasks)",
    );
  });
});

describe("hidden-funnel flags (end to end, small, no model)", () => {
  test("--overlap: a request arrives while the slow path is busy, and the busy count is reported", async () => {
    const r = await runs.overlap;
    expect(r.stderr).not.toContain("error:");
    expect(r.status).toBe(0);
    const stdout = r.stdout;
    const json = JSON.parse(readFileSync(r.out, "utf8")) as Record<string, unknown>;
    const m = /overlap: slow path busy (\d+) times;/.exec(stdout);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBeGreaterThanOrEqual(1);
    // ALL3 has no intent: no stamp.
    expect(stdout).not.toContain(INTENT_INERT);
    expect((json.intent as { state: string }).state).toBe("off");
  }, 60_000);
});

describe("funnel.ts flags", () => {
  test("a stub screen refuses a baseline whose intent differs, before running anything", () => {
    const base = join(scratch(), "base.json");
    writeFileSync(base, JSON.stringify({ config: { intent: false }, perTask: [] }));
    const r = spawnSync(
      "bun",
      [
        join(lab, "funnel.ts"),
        "--preset",
        "default",
        "--coverage",
        "full",
        "--baseline",
        base,
        "--",
        "--reader",
        "stub",
      ],
      { encoding: "utf8", env: noKey },
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("refused");
    // At full coverage the funnel replays the checked-in intent requests on train 41-42 (D158), so this run is live.
    expect(r.stderr).toContain("baseline's intent is off and this run's is live");
    // `--intent none` keeps the pre-D158 inert screen, refused against the same baseline.
    const none = spawnSync(
      "bun",
      [join(lab, "funnel.ts"), "--preset", "default", "--intent", "none", "--baseline", base, "--", "--reader", "stub"],
      { encoding: "utf8", env: noKey },
    );
    expect(none.status).toBe(2);
    expect(none.stderr).toContain("baseline's intent is off and this run's is inert");
  });

  test("an intent-inert baseline is refused by the default's intent-replayed screen, before running anything", () => {
    const base = join(scratch(), "inert.json");
    writeFileSync(base, JSON.stringify({ config: {}, intent: { state: "inert" }, perTask: [] }));
    const r = spawnSync(
      "bun",
      [
        join(lab, "funnel.ts"),
        "--preset",
        "default",
        "--coverage",
        "full",
        "--baseline",
        base,
        "--",
        "--reader",
        "stub",
      ],
      { encoding: "utf8", env: noKey },
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("intent-v2.jsonl.gz by default");
    expect(r.stderr).toContain("baseline's intent is inert and this run's is live");
    // The default (shipped coverage, D877) is live too, and refused against it before running.
    const shipped = spawnSync(
      "bun",
      [join(lab, "funnel.ts"), "--preset", "default", "--baseline", base, "--", "--reader", "stub"],
      { encoding: "utf8", env: noKey },
    );
    expect(shipped.status).toBe(2);
    expect(shipped.stderr).toContain("baseline's intent is inert and this run's is live");
  });

  test("a baseline recorded at the other coverage is refused before running (D877)", () => {
    const base = join(scratch(), "full.json");
    const at = { config: {}, intent: { state: "live" }, coverage: "full (intent-v2)", perTask: [] };
    writeFileSync(base, JSON.stringify(at));
    const r = spawnSync(
      "bun",
      [join(lab, "funnel.ts"), "--preset", "default", "--baseline", base, "--", "--reader", "stub"],
      { encoding: "utf8", env: noKey },
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("its coverage is full and this run's is shipped (pass --coverage full)");
  });

  test("a run the checked-in intent requests do not cover stays inert and says why", () => {
    const base = join(scratch(), "live.json");
    writeFileSync(base, JSON.stringify({ config: {}, intent: { state: "live" }, perTask: [] }));
    const r = spawnSync(
      "bun",
      [join(lab, "funnel.ts"), "--suite", "train1", "--seeds", "45", "--baseline", base, "--", "--reader", "stub"],
      { encoding: "utf8", env: noKey },
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("do not cover train1 seed 45");
    expect(r.stderr).toContain("baseline's intent is live and this run's is inert");
  });

  test("--time shards: --jobs is honoured, and rows match one process's without their timing fields", async () => {
    // Both runs went out together in beforeAll, each in its own scratch directory.
    const rowsOf = async (run: Promise<Run>) => {
      const r = await run;
      expect(r.status).toBe(0);
      return { stderr: r.stderr, rows: (JSON.parse(readFileSync(r.out, "utf8")) as { perTask: object[] }).perTask };
    };
    // Timing fields (the reader's wait, now that the default reads, D112), and `beforeModel` (whether a delivery beat
    // the observe's wait is a matter of timing too).
    const timing = new Set(["ms", "askMs", "deliveryMs", "beforeModel", "readerWaitMs"]);
    const strip = (rows: object[]) =>
      rows.map((t) => Object.fromEntries(Object.entries(t).filter(([k]) => !timing.has(k))));
    const [solo, sharded] = await Promise.all([rowsOf(runs.solo), rowsOf(runs.sharded)]);
    expect(sharded.stderr).not.toContain("running one job");
    expect(sharded.stderr).toContain("2 at a time");
    expect(strip(sharded.rows)).toEqual(strip(solo.rows));
  }, 120_000);

  test("--neutral under --jobs: the merged neutral block equals one process's (F8, D1100's misread)", async () => {
    // Each process prints its own NEUTRAL lines for its shards; only the `merged NEUTRAL` lines and the JSON's
    // `neutral` block cover the run. Timing (any `…Ms` key, `ms`, `beforeModel`) is left out of the comparison.
    // So is `use.cards.calls`: how the extraction drain batches the same items is process scheduling even with the
    // gather cut lifted, and `--jobs` changes that scheduling. The items sent and carded stay in the comparison.
    const untimed = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(untimed);
      if (v && typeof v === "object")
        return Object.fromEntries(
          Object.entries(v)
            .filter(([k]) => k !== "ms" && k !== "beforeModel" && !k.endsWith("Ms"))
            .map(([k, x]) => [k, untimed(x)]),
        );
      return v;
    };
    const unbatched = (v: unknown): unknown => {
      const n = untimed(v) as { use?: Record<string, unknown> };
      const cards = n.use?.cards;
      if (!cards || typeof cards !== "object" || Array.isArray(cards)) return n;
      const withoutCalls = { ...(cards as Record<string, unknown>) };
      delete withoutCalls.calls;
      return { ...n, use: { ...n.use!, cards: withoutCalls } };
    };
    const neutralOf = async (run: Promise<Run>) => {
      const r = await run;
      expect(r.status).toBe(0);
      const n = (JSON.parse(readFileSync(r.out, "utf8")) as { neutral: { total: { n: number } } }).neutral;
      return { stdout: r.stdout, total: n.total.n, n: unbatched(n) };
    };
    const [solo, sharded] = await Promise.all([neutralOf(runs.neutralSolo), neutralOf(runs.neutralSharded)]);
    expect(solo.total).toBe(4);
    expect(sharded.n).toEqual(solo.n);
    expect(sharded.stdout).toContain("merged NEUTRAL train1: any packet 0/4");
  }, 120_000);

  test("--ask-diag and the other output files shard: same files as one process, no part left", async () => {
    // The `--time` pair wrote them (one pair of runs for both checks, D819).
    const [solo, sharded] = await Promise.all([runs.solo, runs.sharded]);
    expect(solo.status).toBe(0);
    expect(sharded.status).toBe(0);
    expect(sharded.stderr).not.toContain("running one job");
    expect(sharded.stderr).toContain("in 2 processes");
    for (const f of OUTPUT_FLAGS) {
      const file = `${f}.jsonl`;
      const one = readFileSync(join(solo.dir, file), "utf8");
      const two = readFileSync(join(sharded.dir, file), "utf8");
      expect(one.length).toBeGreaterThan(0);
      // Card-log lines carry no task, so they keep each process's order; every other file is byte for byte the same.
      if (f === "card-log") expect(two.split("\n").sort()).toEqual(one.split("\n").sort());
      else expect(two).toBe(one);
    }
    // One ask-diag line per task (one task per variant and seed), in the canonical order.
    const diag = readFileSync(join(sharded.dir, "ask-diag.jsonl"), "utf8").trim().split("\n");
    const order = diag.map((l) => JSON.parse(l) as { seed: number; variant: string });
    expect(order.map((d) => `${d.seed} ${d.variant}`)).toEqual(["41 hidden", "41 control", "42 hidden", "42 control"]);
    for (const dir of [solo.dir, sharded.dir]) {
      expect(readdirSync(dir).filter((n) => n.includes(".part-"))).toEqual([]);
    }
    // The bucket summary is printed once over the merged rows, the same in both runs.
    const summary = (out: string) => out.split("\n").filter((l) => l.startsWith("  ask-diag: "));
    // A hidden and a decoy line (the replay-coverage line only when a replay is loaded).
    expect(summary(sharded.stdout).length).toBeGreaterThanOrEqual(2);
    expect(summary(sharded.stdout)).toEqual(summary(solo.stdout));
  }, 120_000);

  test("a SIGTERM stops the run's processes and leaves no part file", async () => {
    const r = await runs.signalled;
    // The parts existed when the signal went out, and the launcher exited as a SIGTERM would (128 + 15).
    expect(r.partsSeen).toBeGreaterThan(0);
    expect(r.status).toBe(143);
    expect(r.partsLeft).toEqual([]);
  }, 60_000);

  test("--record and --reader live keep one process and print why", async () => {
    const r = await runs.soloWhy;
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("--jobs 2 ignored, running one job");
    expect(r.stderr).toContain("--record (books one ledger entry per suite");
    expect(r.stderr).toContain("--reader live (one append-only reader cache file and one spend stream per run");
  }, 60_000);
});
