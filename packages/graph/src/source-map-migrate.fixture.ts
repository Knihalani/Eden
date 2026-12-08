/** Shared fixtures for the source-map migration tests. */
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Xoshiro128 } from "@eden/primitives";
import { scopeKey } from "@eden/protocol";
import { SourceMap } from "./source-map";
import { differential, SCOPES } from "./source-map.fuzz";
import { SourceMap as ReferenceMap } from "./source-map.reference";

const dir = mkdtempSync(join(tmpdir(), "eden-map-migrate-"));
let files = 0;
export const fileOf = () => join(dir, `m${files++}.db`);

/** Byte copy of a WAL-mode file for a read-only open: the -shm/-wal a readonly connection needs must come along
 * (a bare main-file copy reads CANTOPEN on macOS). */
export const copyDb = (src: string, dst: string) => {
  copyFileSync(src, dst);
  for (const ext of ["-shm", "-wal"]) if (existsSync(`${src}${ext}`)) copyFileSync(`${src}${ext}`, `${dst}${ext}`);
};

export const TABLES = ["mention", "utility", "planner_arm"] as const;
export const KEYS = { mention: 3, utility: 3, planner_arm: 4 };

/** An old-layout file: the map before D1936 made it, a random stream of every call filled it, `extra` raw rows more. */
export function oldFile(seed: number, extra: number): string {
  const path = fileOf();
  const opts = { seed, mentionFlushMs: 60_000 };
  const made = new ReferenceMap(path, opts);
  differential(
    seed,
    400,
    () => made,
    () => new ReferenceMap(":memory:", opts),
  );
  const db = new Database(path);
  const rng = new Xoshiro128(seed);
  const scope = () =>
    rng.uniform() < 0.5 ? scopeKey(SCOPES[rng.below(SCOPES.length)]!) : `t${rng.below(4)}/u${rng.below(50)}`;
  const m = db.query("INSERT OR IGNORE INTO mention (scope, entity, source_id, count, last_seen) VALUES (?,?,?,?,?)");
  const u = db.query("INSERT OR IGNORE INTO utility (scope, situation, source_id, shown, used) VALUES (?,?,?,?,?)");
  const a = db.query("INSERT OR IGNORE INTO planner_arm VALUES (?,?,?,?,?,?)");
  db.transaction(() => {
    for (let i = 0; i < extra; i++) {
      const r = rng.uniform();
      if (r < 0.85) m.run(scope(), `name ${rng.below(1e6).toString(36)} é李`, `src${rng.below(9)}`, rng.below(99), i);
      else if (r < 0.97) u.run(scope(), `situation ${rng.below(30)}`, `src${rng.below(9)}`, 1 + rng.below(9), 0);
      else a.run(scope(), `src${rng.below(9)}`, rng.below(4), "and", 1 + rng.uniform(), 1 + rng.uniform());
    }
    // Values at the edges: a count past 2^31 and at 2^53, a real where an integer is declared, empty and astral text.
    m.run("edge/u", "", "s", 2 ** 53, -1);
    m.run("edge/u", "😀 zoë", "s", 2 ** 31 + 7, 0);
    m.run("edge/u", "real", "s", 2.5, 1.25);
    a.run("edge/u", "s", 0, "", 0.1 + 0.2, Number.MAX_VALUE);
  })();
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  expect(layout(path)).toEqual(["rowid", "rowid", "rowid"]);
  return path;
}

/** Each map table's layout, from `PRAGMA table_list`. */
export function layout(path: string): string[] {
  const db = new Database(path, { readonly: true });
  const wr = new Map(
    (db.query("PRAGMA table_list").values() as [string, string, string, number, number][]).map((r) => [r[1], r[4]]),
  );
  db.close();
  return TABLES.map((t) => {
    if (wr.get(t) === 1) return "without rowid";
    if (wr.get(t) === 0) return "rowid";
    return "missing";
  });
}

/** Every row of every table in key order, each value `quote`d (so 2 and 2.0 differ), and the file's integrity. */
export function dump(path: string): string[] {
  const db = new Database(path, { readonly: true });
  const out = [String(db.query("PRAGMA integrity_check").values()[0]![0])];
  const names = db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").values().flat();
  out.push(names.join());
  for (const t of TABLES) {
    const cols = (db.query(`PRAGMA table_info(${t})`).values() as [number, string][]).map((r) => r[1]);
    const order = cols.slice(0, KEYS[t]).join(", ");
    const sql = `SELECT ${cols.map((c) => `quote(${c})`).join(" || ',' || ")} FROM ${t} ORDER BY ${order}`;
    for (const r of db.query(sql).values()) out.push(`${t}:${r[0]}`);
  }
  db.close();
  return out;
}

export const rowsOf = (d: string[]) => d.length - 2;

/** The new map on `path` against the map before D1935 on a copy made now, over a random stream of every call. */
export function answersAsReference(
  path: string,
  seed: number,
  steps = 500,
  open = () => new SourceMap(path, { seed, mentionFlushMs: 60_000 }),
) {
  const copy = fileOf();
  copyFileSync(path, copy);
  differential(seed, steps, open, () => new ReferenceMap(copy, { seed, mentionFlushMs: 60_000 }));
}
