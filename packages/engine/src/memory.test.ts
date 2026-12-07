import { describe, expect, test } from "bun:test";
import { CanonicalMemory, memoryStatementKey, type MemoryFactInput } from "./memory";

const source = (itemId: string, at: number) => ({ itemId, sourceId: "mail", at });

const dietary = (subject: string, object: string, itemId: string, at: number): MemoryFactInput => ({
  subject,
  predicate: "dietary-restriction",
  object,
  source: source(itemId, at),
});

describe("CanonicalMemory", () => {
  test("a newer functional value supersedes the overlapping older value", () => {
    const m = new CanonicalMemory(() => 1_000);
    const old = m.ingest({
      subject: "Travel Policy",
      predicate: "hotel-cap",
      object: "£180 per night",
      action: "travel",
      validFrom: "2026-01-01",
      confidence: 0.8,
      source: source("mail:old", 100),
    });
    const next = m.ingest({
      subject: "travel policy",
      predicate: "hotel-cap",
      object: "£220 per night",
      action: "travel",
      validFrom: "2026-02-01",
      confidence: 0.9,
      source: source("mail:new", 200),
    });
    expect(m.query({ subjects: ["travel policy"], actions: ["travel"] }).map((f) => f.id)).toEqual([next.id]);
    expect(m.all().find((f) => f.id === old.id)?.status).toBe("superseded");
  });

  test("separator bytes in one field cannot merge a different subject/predicate pair", () => {
    const m = new CanonicalMemory(() => 1_000);
    const first = m.ingest({ subject: "a\0x", predicate: "b", object: "one", source: source("mail:a", 100) });
    const second = m.ingest({ subject: "a", predicate: "x\0b", object: "two", source: source("mail:b", 200) });
    expect(m.fact(first.id)?.status).toBe("active");
    expect(m.fact(second.id)?.status).toBe("active");
    expect(m.query({ subjects: ["a\0x"] }).map((f) => f.id)).toEqual([first.id]);
    expect(m.query({ subjects: ["a"] }).map((f) => f.id)).toEqual([second.id]);
  });

  test("statement keys exactly encode subject and object tuples", () => {
    const first = { subject: "a|b", object: "c" };
    const second = { subject: "a", object: "b|c" };
    expect(memoryStatementKey(first)).not.toBe(memoryStatementKey(second));
    expect(memoryStatementKey({ subject: "same", object: "tuple" })).toBe(
      memoryStatementKey({ subject: "same", object: "tuple" }),
    );
  });

  test("multi predicates coexist, aliases canonicalise subjects, and validity filters", () => {
    const m = new CanonicalMemory(() => 1_000);
    m.alias("Mum", "Meera Nihalani");
    const a = m.ingest({
      ...dietary("mum", "no peanuts", "mail:a", 100),
      action: "book-food",
      multi: true,
      validFrom: "2026-01-01",
      validTo: "2026-12-31",
    });
    const b = m.ingest({
      ...dietary("Meera Nihalani", "vegetarian", "mail:b", 200),
      action: "book-food",
      multi: true,
      validFrom: "2026-01-01",
      validTo: "2026-12-31",
    });
    expect(m.query({ subjects: ["Mum"], actions: ["book-food"], at: "2026-06-01" }).map((f) => f.id)).toEqual([
      b.id,
      a.id,
    ]);
    expect(m.query({ actions: ["book-food"], at: "2027-01-01" })).toEqual([]);
  });

  test("explicit replacement crosses renamed keys and provenance deletion retracts", () => {
    const m = new CanonicalMemory(() => 1_000);
    const old = m.ingest({
      subject: "Acme",
      predicate: "payment-status",
      object: "unpaid",
      source: source("mail:old", 100),
    });
    m.ingest({
      subject: "Acme Limited",
      predicate: "invoice-status",
      object: "paid",
      supersedes: [old.id],
      source: source("mail:new", 200),
    });
    expect(m.all().find((f) => f.id === old.id)?.status).toBe("superseded");
    m.forgetItems(["mail:new"]);
    expect(m.query({}).every((f) => f.source.itemId !== "mail:new")).toBe(true);
    expect(m.query({ includeInactive: true }).some((f) => f.source.itemId === "mail:new")).toBe(true);
  });

  test("a late alias canonicalises existing facts for lookup and later supersession", () => {
    const m = new CanonicalMemory(() => 1_000);
    const old = m.ingest({ ...dietary("Mum", "no peanuts", "mail:old", 100), action: "book-food" });
    m.alias("Mum", "Meera Nihalani");
    expect(m.query({ subjects: ["Meera Nihalani"] }).map((f) => f.id)).toEqual([old.id]);
    const next = m.ingest({ ...dietary("Meera Nihalani", "no nuts", "mail:new", 200), action: "book-food" });
    expect(m.all().find((f) => f.id === old.id)?.status).toBe("superseded");
    expect(m.query({ subjects: ["Mum"] }).map((f) => f.id)).toEqual([next.id]);
  });

  test("replaying a fact does not undo retraction or explicit replacement", () => {
    const m = new CanonicalMemory(() => 1_000);
    const input = {
      subject: "Acme",
      predicate: "payment-status",
      object: "unpaid",
      source: source("mail:old", 100),
    };
    const old = m.ingest(input);
    m.forgetItems(["mail:old"]);
    expect(m.ingest(input).status).toBe("retracted");

    const n = new CanonicalMemory(() => 1_000);
    const before = n.ingest(input);
    n.ingest({
      subject: "Acme Limited",
      predicate: "invoice-status",
      object: "paid",
      supersedes: [before.id],
      source: source("mail:new", 200),
    });
    expect(n.ingest(input).status).toBe("superseded");
  });

  test("same values from one item with separate validity windows coexist", () => {
    const m = new CanonicalMemory(() => 1_000);
    const jan = m.ingest({
      subject: "Acme",
      predicate: "office-access",
      object: "badge-required",
      validFrom: "2026-01-01",
      validTo: "2026-01-31",
      source: source("mail:policy", 100),
    });
    const feb = m.ingest({
      subject: "Acme",
      predicate: "office-access",
      object: "badge-required",
      validFrom: "2026-02-01",
      validTo: "2026-02-28",
      source: source("mail:policy", 100),
    });
    expect(jan.id).not.toBe(feb.id);
    expect(m.query({ subjects: ["Acme"], at: "2026-01-15" }).map((f) => f.id)).toEqual([jan.id]);
    expect(m.query({ subjects: ["Acme"], at: "2026-02-15" }).map((f) => f.id)).toEqual([feb.id]);
  });

  test("merging alias subjects keeps only the newest overlapping functional value", () => {
    const m = new CanonicalMemory(() => 1_000);
    const older = m.ingest(dietary("Mum", "no peanuts", "mail:old", 100));
    const newer = m.ingest(dietary("Meera Nihalani", "no nuts", "mail:new", 200));
    m.alias("Mum", "Meera Nihalani");
    expect(m.query({ subjects: ["Meera Nihalani"] }).map((f) => f.id)).toEqual([newer.id]);
    expect(m.all().find((f) => f.id === older.id)?.status).toBe("superseded");
  });

  test("correcting an alias retargets facts written under the original name", () => {
    const m = new CanonicalMemory(() => 1_000);
    m.alias("Mum", "Meera Nihalani");
    const fact = m.ingest(dietary("Mum", "no nuts", "mail:a", 100));
    m.alias("Mum", "Mary Nihalani");
    expect(m.query({ subjects: ["Mary Nihalani"] }).map((f) => f.id)).toEqual([fact.id]);
    expect(m.query({ subjects: ["Meera Nihalani"] })).toEqual([]);
  });

  test("correcting a mistaken alias merge reactivates facts it only appeared to supersede", () => {
    const m = new CanonicalMemory(() => 1_000);
    m.alias("Mum", "Meera Nihalani");
    const old = m.ingest(dietary("Mum", "no peanuts", "mail:old", 100));
    const newer = m.ingest(dietary("Meera Nihalani", "no nuts", "mail:new", 200));
    expect(m.all().find((f) => f.id === old.id)?.status).toBe("superseded");
    m.alias("Mum", "Mary Nihalani");
    expect(m.query({ subjects: ["Mary Nihalani"] }).map((f) => f.id)).toEqual([old.id]);
    expect(m.query({ subjects: ["Meera Nihalani"] }).map((f) => f.id)).toEqual([newer.id]);
  });

  test("an active replay still applies newly stated replacement instructions", () => {
    const m = new CanonicalMemory(() => 1_000);
    const input = { subject: "Acme", predicate: "payment-status", object: "unpaid", source: source("mail:old", 100) };
    const fact = m.ingest(input);
    const replaced = m.ingest({
      subject: "Acme Limited",
      predicate: "invoice-status",
      object: "pending",
      source: source("mail:other", 150),
    });
    expect(m.ingest({ ...input, supersedes: [replaced.id] }).id).toBe(fact.id);
    expect(m.all().find((f) => f.id === replaced.id)?.status).toBe("superseded");
  });

  test("forgotten facts and explicit replacements stay retired through alias corrections", () => {
    const m = new CanonicalMemory(() => 1_000);
    m.alias("Mum", "Meera Nihalani");
    const old = m.ingest({ subject: "Mum", predicate: "diet", object: "no peanuts", source: source("mail:old", 100) });
    const newer = m.ingest({
      subject: "Meera Nihalani",
      predicate: "diet",
      object: "no nuts",
      source: source("mail:new", 200),
    });
    m.forgetItems(["mail:old"]);
    m.alias("Mum", "Mary Nihalani");
    expect(m.all().find((f) => f.id === old.id)?.status).toBe("retracted");

    const n = new CanonicalMemory(() => 1_000);
    n.alias("Mum", "Meera Nihalani");
    const first = n.ingest({ subject: "Mum", predicate: "diet", object: "no peanuts", source: source("one", 100) });
    const second = n.ingest({
      subject: "Meera Nihalani",
      predicate: "diet",
      object: "no nuts",
      source: source("two", 200),
    });
    n.ingest({
      subject: "Other",
      predicate: "diet",
      object: "no almonds",
      supersedes: [first.id],
      source: source("three", 300),
    });
    n.alias("Mum", "Mary Nihalani");
    expect(n.all().find((f) => f.id === first.id)?.status).toBe("superseded");
    expect(n.query({ subjects: ["Mary Nihalani"] })).toEqual([]);

    const x = new CanonicalMemory(() => 1_000);
    const a = x.ingest({ subject: "A", predicate: "p", object: "one", source: source("a", 100) });
    const b = x.ingest({ subject: "A", predicate: "p", object: "two", source: source("b", 200) });
    x.ingest({ subject: "B", predicate: "p", object: "three", supersedes: [b.id], source: source("c", 300) });
    x.alias("unrelated", "elsewhere");
    expect(x.all().find((f) => f.id === a.id)?.status).toBe("superseded");
  });

  test("an exact replay does not rewrite an explicit replacement's target", () => {
    const m = new CanonicalMemory(() => 1_000);
    const old = m.ingest({ subject: "A", predicate: "p", object: "old", source: source("old", 100) });
    const firstInput = {
      subject: "B",
      predicate: "p",
      object: "first",
      supersedes: [old.id],
      source: source("first", 200),
    };
    const first = m.ingest(firstInput);
    const second = m.ingest({
      subject: "C",
      predicate: "p",
      object: "second",
      supersedes: [old.id],
      source: source("second", 300),
    });
    m.ingest(firstInput);
    expect(m.all().find((f) => f.id === old.id)?.supersededBy).toBe(second.id);
    expect(first.status).toBe("active");
  });

  test("removeFacts deletes a derived fact so identical provenance can return", () => {
    const m = new CanonicalMemory();
    const f = m.ingest({ subject: "a", predicate: "p", object: "one", source: source("i", 1) });
    expect(m.fact(f.id)?.status).toBe("active");
    m.removeFacts([f.id]);
    expect(m.fact(f.id)).toBeUndefined();
    expect(m.ingest({ subject: "a", predicate: "p", object: "one", source: source("i", 1) }).status).toBe("active");
  });

  test("rejects malformed dates and ranges", () => {
    const m = new CanonicalMemory();
    expect(() => m.ingest({ subject: "a", predicate: "p", validFrom: "tomorrow", source: source("i", 1) })).toThrow(
      "YYYY-MM-DD",
    );
    expect(() => m.ingest({ subject: "a", predicate: "p", validFrom: "2026-02-31", source: source("i", 1) })).toThrow(
      "YYYY-MM-DD",
    );
    expect(() =>
      m.ingest({
        subject: "a",
        predicate: "p",
        validFrom: "2026-02-02",
        validTo: "2026-02-01",
        source: source("i", 1),
      }),
    ).toThrow("must not follow");
  });

  test("rejects non-finite or out-of-range confidence instead of sorting it as a number", () => {
    const m = new CanonicalMemory();
    for (const confidence of [Number.NaN, Infinity, -Infinity, -0.1, 1.1]) {
      expect(() => m.ingest({ subject: "a", predicate: "p", confidence, source: source("i", 1) })).toThrow("in [0, 1]");
    }
    expect(m.ingest({ subject: "a", predicate: "p", confidence: 1, source: source("i", 1) }).confidence).toBe(1);
  });
});
