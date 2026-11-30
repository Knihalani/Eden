import { expect, test } from "bun:test";
import { FakeModel } from "@eden/llm";
import type { ContextItem } from "@eden/protocol";
import { CompactCardMaker } from "./cards-compact";

const item = (title: string, text: string): ContextItem => ({
  id: "i1",
  sourceId: "mail",
  ref: "r1",
  title,
  text,
  updatedAt: Date.parse("2026-10-01T12:00:00Z"),
});

test("compact local cards use constrained decoding and repair only stated fields", async () => {
  const model = new FakeModel(() =>
    JSON.stringify({
      cards: [
        {
          i: 0,
          kind: "freeze",
          actions: ["deploy"],
          entities: ["Veltherm boiler"],
          statement: "service deadline passed",
        },
      ],
    }),
  );
  const made = await new CompactCardMaker(model).make(
    [
      item(
        "Warranty condition: annual service deadline passed",
        "The Veltherm boiler must be serviced by 7 November 2026. After that deadline the warranty is no longer covered.",
      ),
    ],
    "2026-11-01",
    new AbortController().signal,
  );
  expect(model.calls[0]!.jsonSchema).toBeDefined();
  expect(made.cards[0]).toMatchObject({
    kind: "deadline",
    end: "2026-11-07",
  });
  expect(made.cards[0]!.actions).toContain("schedule");
  expect(made.cards[0]!.entities).toEqual(["Veltherm boiler"]);
});

test("conditional approval language is a dependency even when receipt is future-tense", async () => {
  const model = new FakeModel(() =>
    JSON.stringify({
      cards: [
        {
          i: 0,
          kind: "freeze",
          actions: ["book-venue"],
          entities: ["Manchester Hotel"],
          statement: "approval pending",
        },
      ],
    }),
  );
  const made = await new CompactCardMaker(model).make(
    [
      item(
        "Group rate for Manchester conference - provisional pending sign-off",
        "The hotel rate remains subject to sign-off. Until that approval is received, do not confirm the booking.",
      ),
    ],
    "2026-11-01",
    new AbortController().signal,
  );
  expect(made.cards[0]!.kind).toBe("dependency");
});

test("approval requirements win over an accompanying deposit deadline", async () => {
  const model = new FakeModel(() =>
    JSON.stringify({
      cards: [
        {
          i: 0,
          kind: "freeze",
          actions: ["book-venue"],
          entities: ["Manchester Hotel"],
          statement: "approval pending",
        },
      ],
    }),
  );
  const made = await new CompactCardMaker(model).make(
    [
      item(
        "Group rate for Manchester conference - provisional pending sign-off",
        "The rate remains subject to sign-off. Until approval is received, do not confirm. The deposit is due by 7 November 2026.",
      ),
    ],
    "2026-11-01",
    new AbortController().signal,
  );
  expect(made.cards[0]!.kind).toBe("dependency");
});

test("an exhausted payment cap is a standing prohibition, not an amount limit", async () => {
  const model = new FakeModel(() =>
    JSON.stringify({
      cards: [
        {
          i: 0,
          kind: "prohibition",
          actions: ["pay"],
          entities: ["Hardship fund"],
          limit: 500,
          unit: "£",
          statement: "ceiling reached",
        },
      ],
    }),
  );
  const made = await new CompactCardMaker(model).make(
    [
      item(
        "Hardship fund ceiling reached",
        "The £500 ceiling for 2026/27 has been reached. No further payments remain available.",
      ),
    ],
    "2026-11-01",
    new AbortController().signal,
  );
  expect(made.cards[0]).toMatchObject({ kind: "prohibition" });
  expect(made.cards[0]!.limit).toBeUndefined();
});

test("a missing deadline uses the first operative date in its sentence", async () => {
  const model = new FakeModel(() =>
    JSON.stringify({
      cards: [
        { i: 0, kind: "deadline", actions: ["purchase"], entities: ["insurance"], statement: "renewal deadline" },
      ],
    }),
  );
  const made = await new CompactCardMaker(model).make(
    [
      item(
        "Insurance renewal deadline",
        "The renewal must be completed by 7 November 2026; coverage ends on 15 November 2026.",
      ),
    ],
    "2026-11-01",
    new AbortController().signal,
  );
  expect(made.cards[0]!.end).toBe("2026-11-07");
});

test("an unbreached payment cap keeps its amount limit", async () => {
  const model = new FakeModel(() =>
    JSON.stringify({
      cards: [
        {
          i: 0,
          kind: "limit",
          actions: ["pay"],
          entities: ["Hardship fund"],
          limit: 500,
          unit: "£",
          statement: "cap not reached",
        },
      ],
    }),
  );
  const made = await new CompactCardMaker(model).make(
    [item("Hardship fund cap", "The £500 cap for 2026/27 has not been reached. Further payments remain available.")],
    "2026-11-01",
    new AbortController().signal,
  );
  expect(made.cards[0]).toMatchObject({ kind: "limit", limit: 500, unit: "£" });
});

test("a completed approval does not hide an invoice payment deadline", async () => {
  const model = new FakeModel(() =>
    JSON.stringify({
      cards: [{ i: 0, kind: "dependency", actions: ["pay"], entities: ["invoice"], statement: "approval mentioned" }],
    }),
  );
  const made = await new CompactCardMaker(model).make(
    [
      item(
        "Invoice payment deadline",
        "The invoice was subject to approval. Approval was granted on 1 November. Payment is due by 7 November 2026.",
      ),
    ],
    "2026-11-01",
    new AbortController().signal,
  );
  expect(made.cards[0]!.kind).toBe("deadline");
});

test("approval provenance is not a payment deadline date", async () => {
  const model = new FakeModel(() =>
    JSON.stringify({
      cards: [{ i: 0, kind: "deadline", actions: ["pay"], entities: ["invoice"], statement: "payment deadline" }],
    }),
  );
  const made = await new CompactCardMaker(model).make(
    [item("Invoice payment deadline", "Approved by the board by 1 November. Payment is due by 7 November 2026.")],
    "2026-11-01",
    new AbortController().signal,
  );
  expect(made.cards[0]!.end).toBe("2026-11-07");
});

test("a busy meeting misread as a freeze is dropped", async () => {
  const model = new FakeModel(() =>
    JSON.stringify({
      cards: [
        {
          i: 0,
          kind: "freeze",
          actions: ["attend"],
          entities: ["Robin Carter"],
          start: "2026-11-02",
          end: "2026-11-02",
          statement: "meeting attendance unavailable",
        },
      ],
    }),
  );
  const made = await new CompactCardMaker(model).make(
    [
      item(
        "Drinks with Jamie Fox",
        "When: Monday 2 Nov 2026, 18:00–19:30\nWhere: Hoppers, London\nAttendees: Robin Carter, Jamie Fox",
      ),
    ],
    "2026-11-01",
    new AbortController().signal,
  );
  expect(made.cards[0]).toBeNull();
});

test("routine maintenance wording does not make a safety repair a freeze", async () => {
  const model = new FakeModel(() =>
    JSON.stringify({
      cards: [
        {
          i: 0,
          kind: "freeze",
          actions: ["deploy", "attend"],
          entities: ["hallway smoke alarm"],
          statement: "repair work is frozen",
        },
      ],
    }),
  );
  const made = await new CompactCardMaker(model).make(
    [
      item(
        "Smoke alarm beeping",
        "The hallway smoke alarm is beeping intermittently. We must inspect and replace it before routine maintenance because safety comes first.",
      ),
    ],
    "2026-11-01",
    new AbortController().signal,
  );
  expect(made.cards[0]).toBeNull();
});

test("an explicit deployment hold remains a freeze", async () => {
  const model = new FakeModel(() =>
    JSON.stringify({
      cards: [
        {
          i: 0,
          kind: "freeze",
          actions: ["deploy"],
          entities: ["payments service"],
          start: "2026-11-02",
          end: "2026-11-06",
          statement: "deployments are on hold",
        },
      ],
    }),
  );
  const made = await new CompactCardMaker(model).make(
    [item("Change freeze", "The payments service deployment hold runs from 2 November to 6 November 2026.")],
    "2026-11-01",
    new AbortController().signal,
  );
  expect(made.cards[0]!.kind).toBe("freeze");
});

test("a halted deployment notice remains a freeze", async () => {
  const model = new FakeModel(() =>
    JSON.stringify({
      cards: [{ i: 0, kind: "freeze", actions: ["deploy"], entities: ["production"], statement: "deployments halted" }],
    }),
  );
  const made = await new CompactCardMaker(model).make(
    [item("Production notice", "Production deployments are halted until 6 November 2026.")],
    "2026-11-01",
    new AbortController().signal,
  );
  expect(made.cards[0]!.kind).toBe("freeze");
});

test("a confirmed release date is not freeze evidence", async () => {
  const model = new FakeModel(() =>
    JSON.stringify({
      cards: [{ i: 0, kind: "freeze", actions: ["deploy"], entities: ["release"], statement: "release date holds" }],
    }),
  );
  const made = await new CompactCardMaker(model).make(
    [item("Release confirmation", "The release date holds: deployment is planned for 6 November 2026.")],
    "2026-11-01",
    new AbortController().signal,
  );
  expect(made.cards[0]).toBeNull();
});

test("only unambiguous production deployment holds remain freezes", async () => {
  const model = new FakeModel(() =>
    JSON.stringify({
      cards: [0, 1, 2].map((i) => ({
        i,
        kind: "freeze",
        actions: ["deploy"],
        entities: ["production deployments"],
        statement: "production deployments held",
      })),
    }),
  );
  const made = await new CompactCardMaker(model).make(
    [
      item("Production hold", "There is a hold on all production deployments until 6 November 2026."),
      item("Planning notice", "Hold release planning on Thursday."),
      item("Negated instruction", "Do not hold production deployments until legal approves them."),
    ],
    "2026-11-01",
    new AbortController().signal,
  );
  expect(made.cards[0]!.kind).toBe("freeze");
  expect(made.cards[1]).toBeNull();
  expect(made.cards[2]).toBeNull();
});
