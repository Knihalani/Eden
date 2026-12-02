import { describe, expect, test } from "bun:test";
import { CanonicalMemory } from "./memory";

const source = (itemId: string, at: number) => ({ itemId, sourceId: "mail", at });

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

  test("multi predicates coexist, aliases canonicalise subjects, and validity filters", () => {
    const m = new CanonicalMemory(() => 1_000);
    m.alias("Mum", "Meera Nihalani");
    const a = m.ingest({
      subject: "mum",
      predicate: "dietary-restriction",
      object: "no peanuts",
      action: "book-food",
      multi: true,
      validFrom: "2026-01-01",
      validTo: "2026-12-31",
      source: source("mail:a", 100),
    });
    const b = m.ingest({
      subject: "Meera Nihalani",
      predicate: "dietary-restriction",
      object: "vegetarian",
      action: "book-food",
      multi: true,
      validFrom: "2026-01-01",
      validTo: "2026-12-31",
      source: source("mail:b", 200),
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

  test("rejects malformed dates and ranges", () => {
    const m = new CanonicalMemory();
    expect(() => m.ingest({ subject: "a", predicate: "p", validFrom: "tomorrow", source: source("i", 1) })).toThrow(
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
});
