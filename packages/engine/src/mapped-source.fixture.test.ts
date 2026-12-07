import { expect, test } from "bun:test";
import { itemId, type Scope } from "@eden/protocol";
import { MappedSource } from "./mapped-source.fixture";

const scope: Scope = { tenantId: "t", userId: "u" };

test("a mapped source lists newest first, preserving insertion order for ties", async () => {
  const source = new MappedSource("notes");
  source.docs.set("old", { text: "old text", at: 1 });
  source.docs.set("tie-one", { text: "first tie", at: 3 });
  source.docs.set("new", { text: "new text", at: 4 });
  source.docs.set("tie-two", { text: "second tie", at: 3 });

  const first = await source.list(scope, undefined, 2);
  expect(first.items.map((i) => i.ref)).toEqual(["new", "tie-one"]);
  expect(first.items[0]).toMatchObject({
    id: itemId("notes", "new"),
    sourceId: "notes",
    title: "new",
    text: "new text",
    updatedAt: 4,
  });
  expect(first.next).toBe("2");

  first.items.push(first.items[0]!);
  const second = await source.list(scope, first.next ?? undefined, 2);
  expect(second.items.map((i) => i.ref)).toEqual(["tie-two", "old"]);
  expect(second.next).toBeNull();
  expect(source.lists).toBe(2);
  expect([...source.docs.keys()]).toEqual(["old", "tie-one", "new", "tie-two"]);
});

test("each mapped source gets its own fresh mutable document state", () => {
  const one = new MappedSource("one");
  const two = new MappedSource("two");
  one.docs.set("n", { text: "note", at: 1 });
  expect(two.docs.size).toBe(0);
  expect(one.lists).toBe(0);
  expect(two.lists).toBe(0);
});
