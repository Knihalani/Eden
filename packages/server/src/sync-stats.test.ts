import { expect, test } from "bun:test";
import { syncLogPseudonyms, syncProgressForLog } from "./sync-stats";

const key = new Uint8Array(32).fill(7);

test("D2338: user pseudonyms are stable under the operator key and carry no scope key", () => {
  const pseudonym = syncLogPseudonyms(key).user;
  const tag = pseudonym("tenant-alice/user-1");
  expect(tag).toMatch(/^[0-9a-f]{16}$/);
  expect(tag).toBe(pseudonym("tenant-alice/user-1"));
  expect(tag).not.toBe(pseudonym("tenant-alice/user-2"));
  expect(tag).not.toBe(syncLogPseudonyms(new Uint8Array(32).fill(8)).user("tenant-alice/user-1"));
  expect(JSON.stringify(tag)).not.toContain("tenant-alice");
  expect(JSON.stringify(tag)).not.toContain("user-1");
});

test("D2338: logged progress replaces user keys and configured source ids", () => {
  const sourceId = "gmail-alice@example.com";
  const rows = syncProgressForLog(
    [
      {
        key: "tenant-alice/user-1",
        items: 2,
        cap: 4,
        cutAt: 100,
        sources: { [sourceId]: { items: 2, frontier: 90 } },
      },
    ],
    syncLogPseudonyms(key),
  );
  expect(rows).toHaveLength(1);
  expect("key" in rows[0]!).toBe(false);
  expect(rows[0]!.user).toMatch(/^[0-9a-f]{16}$/);
  expect(rows[0]!.user).not.toContain("user-1");
  const sourceKeys = Object.keys(rows[0]!.sources);
  expect(sourceKeys).toHaveLength(1);
  expect(sourceKeys[0]).toMatch(/^[0-9a-f]{16}$/);
  expect(sourceKeys[0]).not.toBe(rows[0]!.user);
  expect(JSON.stringify(rows)).not.toContain("alice@example.com");
  expect(Object.values(rows[0]!.sources)).toEqual([{ items: 2, frontier: 90 }]);
});
