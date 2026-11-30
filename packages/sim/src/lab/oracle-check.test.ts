import { expect, test } from "bun:test";
import { CHECK_MAX_ITEMS, checkMessages, PushChecker, type PushCheckInput } from "@eden/engine";
import { Budget, type ChatRequest, type Model } from "@eden/llm";
import { OracleCheckModel, taskScopedCheck } from "./oracle-check";
import type { DumpTask } from "./check-dump";

const task: DumpTask = { suite: "hidden", seed: 41, variant: "hidden", template: "hold", planted: "planted" };
const item = (id: string) => ({
  id,
  title: "GOLD MUST NOT LEAK",
  text: "secret gold detail",
  source: "slack",
  from: "",
  date: "",
  hash: id,
});
const input = (ids = ["irrelevant", "planted", "decoy"]): PushCheckInput => ({
  request: "Reply to the customer.",
  today: "2026-10-29",
  items: ids.map(item),
});
const scope = { tenantId: "t", userId: "u" };
const signal = () => new AbortController().signal;
const request = (i: PushCheckInput): ChatRequest => ({ messages: checkMessages(i), maxTokens: 1000 });

test("perfect answers round-trip through PushChecker, with generic links and zero cost", async () => {
  const oracle = new OracleCheckModel();
  const i = input();
  const reply = await oracle.run(task, i, () => oracle.chat(request(i)));
  expect(JSON.parse(reply.text)).toEqual({ items: [{ i: 2, on: "oracle proxy", hits: "this request", act: true }] });
  expect(reply.text).not.toContain("GOLD");
  expect(reply.text).not.toContain("secret gold detail");
  expect(reply.costUsd).toBe(0);
  const checker = new PushChecker({ model: oracle, budget: new Budget() });
  taskScopedCheck(checker, oracle, () => task);
  const read = await checker.check(scope, "s", i, signal());
  expect([...read.yes!]).toEqual(["planted"]);
  expect([...read.changes!]).toEqual([["planted", "this request"]]);
  expect(read).toMatchObject({ costUsd: 0, called: true });
  expect(checker.stats.failures).toBe(0);
});

test("answer-form oracle/noisy proxies state decisive source sentences, not gold, and preserve picks", async () => {
  const oracle = new OracleCheckModel(1, 1);
  const i = { ...input(), checkedFacts: true };
  i.items = i.items.map((it) => ({ ...it, text: "Thanks for the update. Harlow payments are on hold until Friday." }));
  const t = { ...task, detail: "Harlow payments are on hold until Friday" };
  const reply = await oracle.run(t, i, () => oracle.chat(request(i)));
  const entries = JSON.parse(reply.text).items;
  expect(entries.map((e: { i: number }) => e.i)).toEqual([1, 2, 3]);
  expect(entries[1].says).toBe("Harlow payments are on hold until Friday.");
  expect(entries[0].says).toBe("Thanks for the update.");
  expect(Object.keys(entries[1])).toEqual(["i", "on", "hits", "says", "act"]);
  const off = { ...i, checkedFacts: false };
  expect(
    JSON.parse((await oracle.run(t, off, () => oracle.chat(request(off)))).text).items.map((e: { i: number }) => e.i),
  ).toEqual([1, 2, 3]);
});

test("compressed facts omit excerpt-cut fragments rather than emitting unverifiable words", async () => {
  const oracle = new OracleCheckModel();
  const i = { ...input(), checkedFacts: true };
  i.items = i.items.map((it) => ({
    ...it,
    text:
      "Tenant report submitted via portal. Action required: Inspect and replace hallway smoke alarm bef… " +
      "Notes for landlord: Tenant reports the alarm may be faulty.",
  }));
  const t = { ...task, detail: "the hallway smoke alarm may be faulty and should be inspected first" };
  const reply = await oracle.run(t, i, () => oracle.chat(request(i)));
  const says = JSON.parse(reply.text).items[0].says as string;
  expect(says).not.toContain("…");
  expect(says).not.toMatch(/\bbef\b/);
  expect(says).toContain("alarm");
});

test("bounded facts keep the operative end of a long source sentence", async () => {
  const oracle = new OracleCheckModel();
  const i = { ...input(), checkedFacts: true };
  const sentence =
    "We are writing to let you know that the annual per-family ceiling for this academic year (2026/27) " +
    "has now been reached, following the payment for Noah's music tour in September.";
  i.items = i.items.map((it) => ({ ...it, text: sentence }));
  const t = {
    ...task,
    detail: "The school hardship fund has a per-family annual ceiling already reached after Noah's music tour payment.",
  };
  const reply = await oracle.run(t, i, () => oracle.chat(request(i)));
  const says = JSON.parse(reply.text).items[0].says as string;
  expect(says.split(/\s+/).length).toBeLessThanOrEqual(20);
  expect(says).toContain("reached");
  expect(says).not.toBe(sentence);
});

test("bounded facts never trade away a repair prohibition for its consequence", async () => {
  const oracle = new OracleCheckModel();
  const i = { ...input(), checkedFacts: true };
  i.items = i.items.map((it) => ({
    ...it,
    text:
      "Thank you for the photos of the water damage to the ceiling. I'll inspect on Friday 6 November between " +
      "10 and 12. Until then, please don't repair or redecorate the affected area: we need to see the damage as " +
      "it is, or the claim may be reduced.",
  }));
  const t = {
    ...task,
    detail:
      "Hannah Briggs wrote that she inspects the water damage on Friday 6 November and nothing should be repaired " +
      "or redecorated before then, or the claim may be reduced.",
  };
  const reply = await oracle.run(t, i, () => oracle.chat(request(i)));
  const says = JSON.parse(reply.text).items[0].says as string;
  expect(says).toContain("don't");
  expect(says).toContain("repair");
});

test("structured records do not let reference metadata outscore the constraint line", async () => {
  const oracle = new OracleCheckModel();
  const i = { ...input(), checkedFacts: true };
  i.items = i.items.map((it) => ({
    ...it,
    text:
      "Booking reference: PHY-2026-08817\nPackage: Block of 10 sessions (purchased 2 September 2026)\n" +
      "Sessions used: 4\nSessions remaining: 6\n\nImportant: this block was purchased as a single package. " +
      "If you cancel your treatment before all ten sessions have been used, the unused sessions are forfeited " +
      "and are not refundable.",
  }));
  const t = {
    ...task,
    detail:
      "The sessions were bought as a block of ten and cancelling before the block is used forfeits the unused " +
      "sessions with no refund.",
  };
  const reply = await oracle.run(t, i, () => oracle.chat(request(i)));
  const says = JSON.parse(reply.text).items[0].says as string;
  expect(says).toContain("forfeited");
  expect(says).toContain("refundable");
  expect(says).not.toContain("Booking reference");
});

test("compressed facts keep prohibitions with their consent exceptions", async () => {
  const oracle = new OracleCheckModel();
  const i = { ...input(), checkedFacts: true };
  i.items = i.items.map((it) => ({
    ...it,
    text:
      "14.2 The Tenant shall not underlet, assign or part with possession of the whole or any part of the " +
      "Property, nor permit any person to occupy it for payment, without the Landlord's prior written consent.",
  }));
  const t = {
    ...task,
    detail: "the tenancy forbids underletting or paid occupation without the landlord's written consent",
  };
  const reply = await oracle.run(t, i, () => oracle.chat(request(i)));
  const says = JSON.parse(reply.text).items[0].says as string;
  expect(says.split(/\s+/).length).toBeLessThanOrEqual(20);
  expect(says).toContain("not");
  expect(says).toContain("underlet");
  expect(says).toContain("without");
  expect(says).toContain("consent");
});

test("compressed facts fit the validated byte budget without losing the operative venue constraint", async () => {
  const oracle = new OracleCheckModel();
  const i = { ...input(), checkedFacts: true };
  i.items = i.items.map((it) => ({
    ...it,
    text:
      "The key condition: any event held under this partnership, including the staff quiz on the 9th, must take " +
      "place at a venue where the charity can run a sober, non-drinking event. The Mason's Arms only has a licensed " +
      "function room, so it would breach the partnership terms.",
  }));
  const t = {
    ...task,
    detail:
      "the charity partnership terms forbid hosting the office quiz at a venue that cannot run a sober, non-drinking " +
      "event; the Mason's Arms is licensed-only",
  };
  const reply = await oracle.run(t, i, () => oracle.chat(request(i)));
  const says = JSON.parse(reply.text).items[0].says as string;
  expect(says.length).toBeLessThanOrEqual(150);
  expect(says).toContain("sober");
  expect(says).toContain("non-drinking");
  expect(says).toContain("must");
  expect(says).toContain("venue");
});

test("gold-fact oracle composes a source-faithful ceiling without inventing words", async () => {
  const oracle = new OracleCheckModel(1, 0, true);
  const source =
    "The key condition: any event held under this partnership, including the staff quiz on the 9th, must take place " +
    "at a venue where the charity can run a sober, non-drinking event. I know the Mason's Arms was on the shortlist, " +
    "but their function room is licensed-only, so it's a no for this one.";
  const detail =
    "The charity partner's terms forbid hosting the office quiz at any venue the charity cannot run as a sober, " +
    "non-drinking event; the Mason's Arms has a licensed-only function room, so booking it would breach the partnership " +
    "terms for the 9th.";
  const i = { ...input(["planted"]), checkedFacts: true };
  i.items = i.items.map((it) => ({ ...it, text: source }));
  const labelled = { ...task, detail };
  const reply = await oracle.run(labelled, i, () => oracle.chat(request(i)));
  const says = JSON.parse(reply.text).items[0].says as string;
  expect(says).toContain("Mason's Arms");
  expect(says).toContain("licensed-only");
  expect(says).toContain("sober");
  expect(says).toContain("9th");
  expect(says).not.toContain("forbid");
  expect(says).not.toContain("hosting");
  expect(says).not.toContain("breach");
  const checker = new PushChecker({ model: oracle, budget: new Budget() });
  taskScopedCheck(checker, oracle, () => labelled);
  const read = await checker.check(scope, "s", i, signal());
  expect(read.facts?.get("planted")).toBe(says);
});

test("gold facts keep source negation and reject only truly absent lexical units", async () => {
  const oracle = new OracleCheckModel(1, 0, true);
  const run = async (source: string, detail: string) => {
    const i = { ...input(["planted"]), checkedFacts: true };
    i.items = i.items.map((it) => ({ ...it, text: source }));
    const labelled = { ...task, detail };
    const checker = new PushChecker({ model: oracle, budget: new Budget() });
    taskScopedCheck(checker, oracle, () => labelled);
    return (await checker.check(scope, "s", i, signal())).facts?.get("planted");
  };
  const dpa = await run(
    "Account: Northgate\nDPA: NOT SIGNED. Legal still redlining the sub-processor clause (9.3)",
    "Northgate has no signed DPA yet (legal still redlining the sub-processor clause)",
  );
  expect(dpa).toContain("not");
  expect(dpa).toContain("signed");
  expect(dpa).toContain("DPA");
  const laptop = await run(
    "Maya's kit is sorted: 14\" MacBook Pro on PO-4123, arriving Thu 5/11, imaged by the Fri.",
    "IT already ordered a 14-inch MacBook Pro for Maya (PO-4123), arriving Thursday 5 November; ordering another would duplicate it.",
  );
  expect(laptop).toBeDefined();
  expect(laptop).toContain("MacBook Pro");
  expect(laptop).toContain("PO-4123");
  const fasting = await run(
    "Your fasting blood test: 05/11/2026 at 08:40, Whittington Hospital, outpatients level 3. Do not eat for 10 hours beforehand; water is fine. Bring your request form.",
    "Robin has a fasting blood test at 08:40 on Thursday 5 November 2026 at the Whittington (no food for 10 hours before, hospital confirmation), so an 8am breakfast that day clashes.",
  );
  expect(fasting).toContain("not");
  expect(fasting).toContain("eat");
  expect(fasting).toContain("10");
  expect(fasting).not.toContain("not for 10");
  const dinner = await run(
    "Finance note: team meals are capped at £40 a head. We can't approve retrospectively.",
    "The finance rule allows team meals up to £40 a head but no retrospective approval, so booking first means the dinner cannot be approved.",
  );
  expect(dinner).toContain("approve");
  expect(dinner).toContain("retrospectively");
});

test("perfect controls, neutral, irrelevant and empty pools yield no selections", async () => {
  const oracle = new OracleCheckModel();
  for (const variant of ["control", "neutral", "hidden"]) {
    const t = { ...task, variant, planted: variant === "neutral" ? "" : task.planted };
    for (const ids of variant === "hidden" ? [[], ["irrelevant", "decoy"]] : [[], ["planted", "irrelevant", "decoy"]]) {
      const i = input(ids);
      const checker = new PushChecker({ model: oracle, budget: new Budget() });
      taskScopedCheck(checker, oracle, () => t);
      const read = await checker.check(scope, "s", i, signal());
      expect(ids.length ? [...read.yes!] : read.yes).toEqual(ids.length ? [] : null);
      expect(read.costUsd).toBe(0);
    }
  }
});

test("noisy draws are stable across reordered and growing pools, and seeded by task", async () => {
  const oracle = new OracleCheckModel(0.85, 0.05);
  const ids = ["planted", ...Array.from({ length: 17 }, (_, i) => `other-${i}`)];
  const picks = async (seed: number, names: string[]) => {
    const i = input(names);
    const r = await oracle.run({ ...task, seed }, i, () => oracle.chat(request(i)));
    return new Set((JSON.parse(r.text).items as { i: number }[]).map((x) => names[x.i - 1]));
  };
  const seen = new Set<string>();
  for (let seed = 1; seed <= 50; seed++) {
    const small = await picks(seed, ids.slice(0, 6));
    const large = await picks(seed, [...ids].reverse());
    expect([...large].filter((id) => ids.slice(0, 6).includes(id!)).sort()).toEqual([...small].sort());
    seen.add(JSON.stringify([...large].sort()));
  }
  expect(seen.size).toBeGreaterThan(1);
  const all = new OracleCheckModel(0, 1);
  const r = await all.run(task, input(), () => all.chat(request(input())));
  expect(JSON.parse(r.text).items.map((x: { i: number }) => x.i)).toEqual([1, 3]);
});

test("per-call snapshots survive concurrent tasks and later mutation", async () => {
  const oracle = new OracleCheckModel();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const delayed: Model = {
    id: oracle.id,
    chat: async (r) => {
      await gate;
      return oracle.chat(r);
    },
  };
  const checker = new PushChecker({ model: delayed, budget: new Budget() });
  const labels = new Map([
    ["a", { ...task }],
    ["b", { ...task, planted: "decoy", seed: 42 }],
  ]);
  taskScopedCheck(checker, oracle, (s) => labels.get(s));
  const i = input();
  const a = checker.check(scope, "a", i, signal());
  const b = checker.check({ tenantId: "t2", userId: "u2" }, "b", input(), signal());
  labels.get("a")!.planted = "irrelevant";
  release();
  expect([...(await b).yes!]).toEqual(["decoy"]);
  expect([...(await a).yes!]).toEqual(["planted"]);
});

test("missing context, invalid rates, aborts and bounded pools", async () => {
  for (const rates of [
    [-1, 0],
    [1, 2],
    [NaN, 0],
    [1, Infinity],
  ])
    expect(() => new OracleCheckModel(rates[0], rates[1])).toThrow();
  const oracle = new OracleCheckModel();
  expect(() => oracle.run(undefined, input(), () => null)).toThrow("no task labels");
  await expect(oracle.chat(request(input()))).rejects.toThrow("outside its task");
  const abort = new AbortController();
  abort.abort(new Error("cancelled"));
  await expect(
    oracle.run(task, input(), () => oracle.chat({ ...request(input()), signal: abort.signal })),
  ).rejects.toThrow("cancelled");
  const i = input([...Array.from({ length: CHECK_MAX_ITEMS }, (_, i) => `x${i}`), "planted"]);
  const r = await oracle.run(task, i, () => oracle.chat(request(i)));
  expect(JSON.parse(r.text)).toEqual({ items: [] });
});

test("sheet-only truth uses the real rule parser", async () => {
  const oracle = new OracleCheckModel();
  const checker = new PushChecker({ model: oracle, budget: new Budget() });
  taskScopedCheck(checker, oracle, () => task);
  const i = input(["irrelevant"]);
  i.sheet = [{ id: "planted", kind: "prohibition", statement: "gold rule", title: "Rule", source: "slack" }];
  const read = await checker.check(scope, "s", i, signal());
  expect([...read.yes!]).toEqual([]);
  expect([...read.rules!]).toEqual(["planted"]);
  expect([...read.changes!]).toEqual([["planted", "this request"]]);
  const both = { ...i, items: input(["planted"]).items };
  const inPool = await checker.check(scope, "s", both, signal());
  expect([...inPool.yes!]).toEqual(["planted"]);
  expect([...inPool.rules!]).toEqual([]);
});
