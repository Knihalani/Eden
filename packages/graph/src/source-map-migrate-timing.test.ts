/**
 * The one source-map migration test that asserts wall-clock behaviour: a move waiting on another connection's write
 * lock gives up within MIGRATE_BUSY_MS. It is apart from the migration correctness matrix so that matrix's CPU-bound
 * fuzz and crash-recovery work runs under the main run's hang limit instead of the real-time tail's 5 s limit.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { MIGRATE_BUSY_MS, SourceMap } from "./source-map";
import { answersAsReference, dump, layout, oldFile } from "./source-map-migrate.fixture";

let logged: string[] = [];
let spy: ReturnType<typeof spyOn> | undefined;
beforeEach(() => {
  logged = [];
  spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => void logged.push(args.join(" ")));
});
afterEach(() => spy?.mockRestore());

test("a file locked by another connection keeps its layout after a bounded wait, answers as the old map, and moves later", () => {
  const path = oldFile(9, 500);
  const before = dump(path);
  const holder = new Database(path);
  holder.exec(`PRAGMA busy_timeout = 0; BEGIN IMMEDIATE`);
  const started = performance.now();
  const map = new SourceMap(path, { seed: 9, mentionFlushMs: 60_000 });
  const waited = performance.now() - started;
  expect(waited).toBeGreaterThanOrEqual(MIGRATE_BUSY_MS * 0.9);
  expect(waited).toBeLessThan(MIGRATE_BUSY_MS + 1_500);
  holder.exec("ROLLBACK");
  holder.close();
  expect(logged).toHaveLength(1);
  expect(logged[0]).toContain("keeps its rowid layout (D1960; it works as before): database is locked");
  expect(layout(path)).toEqual(["rowid", "rowid", "rowid"]);
  expect(dump(path)).toEqual(before);
  // The old layout served by the new map, against the old map on a copy (D1936's guarantee, still needed).
  answersAsReference(path, 9, 500, () => map);
  expect(layout(path)).toEqual(["rowid", "rowid", "rowid"]);
  new SourceMap(path).close();
  expect(layout(path)).toEqual(["without rowid", "without rowid", "without rowid"]);
});
