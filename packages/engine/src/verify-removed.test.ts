import { expect, test } from "bun:test";
import { MailSource } from "./mail-source.fixture";
import { itemId, type ContextItem } from "@eden/protocol";
import { ItemCache } from "./cache";
import { ContextPartner } from "./partner";
import { HOUR, T0, verifySetup } from "./verify-setup.fixture";

// Audit A5 (fixed): an ask's strict re-read (D211) of item A says "changed" (and stores the new copy); while another
// cited item's re-read is still on the wire, a deletion notice (`sourceRemoved`) for A lands. `verifyItems` then finds
// no cached copy for A (`cache.get` is null: held gone) and falls back to `[x]`: the OLD, pre-change copy of a deleted
// item is cited.

const A = itemId("mail", "holdA");

class Mail extends MailSource {
  /** A fetch of this ref waits for `release`. */
  slowRef: string | null = null;
  release: (() => void) | null = null;
  onSlow: (() => void) | null = null;
  override hidden(ref: string): boolean {
    return ref.startsWith("hold");
  }
  override async fetch(ref: string): Promise<ContextItem | null> {
    if (ref === this.slowRef) {
      this.onSlow?.();
      await new Promise<void>((r) => (this.release = r));
    }
    return this.items.get(ref) ?? null;
  }
}

type During = (p: ContextPartner, user: { tenantId: string; userId: string }, src: Mail) => void;

async function askWhileBReReads(during: During) {
  const src = new Mail();
  src.add(
    "holdA",
    "Harlow invoice on hold",
    "Harlow invoice payments are on hold until the dispute ends",
    T0 - 9 * HOUR,
  );
  src.add("holdB", "Harlow invoice hold note", "Harlow invoice on hold, says finance, until the audit", T0 - 10 * HOUR);
  for (let i = 0; i < 3; i++) src.add(`n${i}`, `Note ${i}`, `Note ${i} about lunch orders`, T0 - (1 + i) * HOUR);
  const { p, user, ask, advance } = await verifySetup(src);
  const before = await ask();
  const ids = before.citations.map((c) => c.itemId);
  expect(ids).toContain(A);
  expect(ids).toContain(itemId("mail", "holdB"));

  // A changes at the source (same age, so the newest-page poll does not list it); a signal doubts every copy.
  src.add("holdA", "Harlow invoice on hold", "Harlow invoice payments: hold lifted, pay now", T0 - 9 * HOUR);
  expect(p.sourceChanged(user, "mail")).toBe(true);
  advance(60_000);
  src.slowRef = "holdB";
  // While B's re-read waits, A (already re-read as changed) is deleted and its deletion notified.
  src.onSlow = () =>
    setTimeout(() => {
      during(p, user, src);
      src.release?.();
    }, 20);
  return { r: await ask() };
}

test("a re-read 'changed' item deleted while another re-read runs is not cited (old copy of a deleted item)", async () => {
  const { r } = await askWhileBReReads((p, user, src) => {
    src.items.delete("holdA");
    p.sourceRemoved(user, "mail", ["holdA"]);
  });
  // Bug: A is cited, with its old pre-change text.
  expect(r.citations.map((c) => c.itemId)).not.toContain(A);
  expect(r.answer).not.toContain("until the dispute ends");
});

test("a re-read 'changed' item whose new copy left the cache (no removal) is named as not re-checked (D127)", async () => {
  // The item still exists at its source: leaving it out silently would read as an all-clear when it was the only one.
  const { r } = await askWhileBReReads((p, user) => {
    (p as unknown as { deps: { cache: ItemCache } }).deps.cache.dropSynced(user, [A]);
  });
  expect(r.citations.map((c) => c.itemId)).not.toContain(A);
  expect(r.answer).not.toContain("until the dispute ends");
  expect(r.answer).toContain("could not be re-checked");
});
