import { expect, test } from "bun:test";
import { syncProgressForLog, syncUserPseudonyms } from "./sync-stats";

const key = new Uint8Array(32).fill(7);

test("D2338: user pseudonyms are stable under the operator key and carry no scope key", () => {
  const pseudonym = syncUserPseudonyms(key);
  const tag = pseudonym("tenant-alice/user-1");
  expect(tag).toMatch(/^[0-9a-f]{16}$/);
  expect(tag).toBe(pseudonym("tenant-alice/user-1"));
  expect(tag).not.toBe(pseudonym("tenant-alice/user-2"));
  expect(tag).not.toBe(syncUserPseudonyms(new Uint8Array(32).fill(8))("tenant-alice/user-1"));
  expect(JSON.stringify(tag)).not.toContain("tenant-alice");
  expect(JSON.stringify(tag)).not.toContain("user-1");
});

test("D2338: logged progress replaces user keys and leaves connector ids readable", () => {
  const rows = syncProgressForLog(
    [
      {
        key: "tenant-alice/user-1",
        items: 2,
        cap: 4,
        cutAt: 100,
        sources: { gmail: { items: 2, frontier: 90 } },
      },
    ],
    syncUserPseudonyms(key),
  ) as { user: string; key?: string; sources: Record<string, unknown> }[];
  expect(rows).toHaveLength(1);
  expect(rows[0]!.key).toBeUndefined();
  expect(rows[0]!.user).toMatch(/^[0-9a-f]{16}$/);
  expect(rows[0]!.user).not.toContain("user-1");
  expect(rows[0]!.sources).toEqual({ gmail: { items: 2, frontier: 90 } });
});
