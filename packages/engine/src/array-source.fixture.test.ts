import { expect, test } from "bun:test";
import type { ContextItem } from "@eden/protocol";
import { ArraySource, RecentSource } from "./array-source.fixture";

const scope = { tenantId: "t", userId: "u" };
const item = (ref: string, updatedAt: number): ContextItem => ({
  id: `test:${ref}`,
  sourceId: "test",
  ref,
  title: ref,
  text: ref,
  updatedAt,
});

test("an array source copies its input and never mutates it", async () => {
  const input = [item("a", 1), item("b", 2)];
  const source = new ArraySource("test", input);
  source.items.push(item("c", 3));
  expect(input.map((i) => i.ref)).toEqual(["a", "b"]);
  input.push(item("outside", 4));
  expect((await source.list(scope, undefined, 10)).items.map((i) => i.ref)).toEqual(["a", "b", "c"]);
});

test("array and recent sources page in their own orders with fresh result arrays", async () => {
  const input = [item("old", 1), item("new", 3), item("mid", 2)];
  const plain = new ArraySource("test", input);
  const recent = new RecentSource("test", input);
  expect((await plain.list(scope, undefined, 2)).items.map((i) => i.ref)).toEqual(["old", "new"]);
  const first = await recent.list(scope, undefined, 2);
  expect(first.items.map((i) => i.ref)).toEqual(["new", "mid"]);
  expect(first.next).toBe("2");
  first.items.push(item("mutated", 0));
  const second = await recent.list(scope, first.next ?? undefined, 2);
  expect(second.items.map((i) => i.ref)).toEqual(["old"]);
  expect(second.next).toBeNull();
  expect(input.map((i) => i.ref)).toEqual(["old", "new", "mid"]);
});
