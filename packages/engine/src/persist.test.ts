/**
 * Frozen users on disk, encrypted (D425, opt-in): a user frozen by one process thaws in the next exactly as frozen,
 * with its sync state, so a restart polls instead of backfilling; blobs are per user (D9), named by a keyed hash,
 * deleted by forget, a source's removal and any thaw; a wrong key, another version, an expired or a tampered blob
 * fails open (the user re-syncs) and is reported by reason only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SourceMap } from "@eden/graph";
import { Budget } from "@eden/llm";
import { itemId, type AgentEvent, type ContextItem, type Scope } from "@eden/protocol";
import type { ListPage, Source } from "@eden/sources";
import { ItemCache } from "./cache";
import { isPacked, packedOf } from "./packed-text";
import { ContextPartner } from "./partner";
import { termIds } from "./text";
import {
  EncryptedFrozenDisk,
  PERSIST_FORMAT,
  PersistKeyMismatch,
  READABLE_FORMATS,
  type FrozenDisk,
  type PersistEvent,
} from "./persist";
import { listSourceClass } from "./list-source.fixture";

const HOUR = 3_600_000;
const T0 = Date.now() - HOUR; // Wall-clock based: the store dates its blobs on the cache's clock.
const ListSource = listSourceClass(T0);
const KEY = new Uint8Array(32).map((_, i) => i + 1);
const OTHER_KEY = new Uint8Array(32).map((_, i) => 200 - i);
const alice: Scope = { tenantId: "t", userId: "alice" };
const bob: Scope = { tenantId: "t", userId: "bob" };
const carol: Scope = { tenantId: "u", userId: "alice" }; // Same user id, another tenant.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "eden-persist-"));
  dirs.push(d);
  return d;
}

function disk(dir: string, o: { key?: Uint8Array; maxBytes?: number; maxAgeMs?: number } = {}) {
  const events: PersistEvent[] = [];
  const d = new EncryptedFrozenDisk({
    dir,
    key: o.key ?? KEY,
    maxBytes: o.maxBytes ?? 64 * 1_048_576,
    maxAgeMs: o.maxAgeMs ?? 7 * 24 * HOUR,
    report: (e) => events.push(e),
  });
  return { d, events };
}

/** A cache that freezes on the ticks the test runs itself. */
function freezing(): ItemCache {
  const c = new ItemCache({ freezeIdleMs: 1, expireEveryMs: 1 });
  c.close();
  return c;
}

function persistedIn(dir: string, o: Parameters<typeof disk>[1] = {}) {
  const a = freezing();
  const { d, events } = disk(dir, o);
  a.persist(d);
  return { a, d, events };
}

function persisted(o: Parameters<typeof disk>[1] = {}) {
  const dir = tempDir();
  return { dir, ...persistedIn(dir, o) };
}

function freezeAll(c: ItemCache, now: number): void {
  for (let i = 0; i < 3; i++) c.expireIdle(now);
}

function items(user: string, n: number, src = "mail"): ContextItem[] {
  return Array.from({ length: n }, (_, i) => ({
    id: itemId(src, `${user}-${i}`),
    sourceId: src,
    ref: `${user}-${i}`,
    title: `Budget review ${i} for ${user}`,
    text: `From: Dana Lee\nThe quarterly budget review ${i} moved to Friday; secret word ${user}${i}`,
    updatedAt: T0 - i * 60_000,
  }));
}

/** The items a query finds in the user's cache (reading the user back from disk if need be). */
function find(c: ItemCache, s: Scope, q: string, now: number): ContextItem[] {
  const vocab = c.peekVocab(s);
  if (!vocab) return [];
  const { ids, n } = termIds(q, vocab, false);
  return c.search(s, Array.from(ids.subarray(0, n)), n, 50, now).map((h) => h.item);
}

const files = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".blob"));

/**
 * A warm blob as a build of `PERSIST_FORMAT` 6 wrote it, from this build's: every `every`-th packed text's zstd frame
 * (tag bit 1) recompressed as raw DEFLATE level 6 and its tag's codec bit cleared, as `packItem` packed before D1926.
 * The layout is cache.ts's `fastFreezeSteps`: "EDF2", the zstd section's length, the section (a u32 JSON length, the
 * JSON head, then 8-byte-aligned arrays), then the texts in entry order.
 */
function asFormat6(blob: Uint8Array, every: number): { blob: Uint8Array; rewritten: number } {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  if (blob[0] !== 0x45 || blob[3] !== 0x32) return { blob, rewritten: 0 }; // a compact blob holds no packed bytes
  const sectionLen = dv.getUint32(4, true);
  const body = Bun.zstdDecompressSync(blob.subarray(8, 8 + sectionLen));
  const jsonLen = new DataView(body.buffer, body.byteOffset).getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(body.subarray(8, 8 + jsonLen))) as {
    entries: { p?: [number, number] }[];
  };
  const align8 = (n: number) => (n + 7) & ~7;
  let t = 8 + sectionLen;
  let k = 0;
  let rewritten = 0;
  const texts: Uint8Array[] = [];
  for (const e of head.entries) {
    if (!e.p) continue;
    let bytes = blob.subarray(t, t + e.p[0]);
    t += e.p[0];
    if ((e.p[1] & 2) !== 0 && k++ % every === 0) {
      const frame = new Uint8Array(bytes.byteLength + 4);
      frame.set([0x28, 0xb5, 0x2f, 0xfd]);
      frame.set(bytes, 4);
      bytes = Bun.deflateSync(new Uint8Array(Bun.zstdDecompressSync(frame)));
      e.p = [bytes.byteLength, e.p[1] & 1];
      rewritten++;
    }
    texts.push(bytes);
  }
  const json = new TextEncoder().encode(JSON.stringify(head));
  // The arrays start 8-aligned in both bodies, so their region moves whole and keeps each array's alignment.
  const arrays = body.subarray(align8(8 + jsonLen));
  const out = new Uint8Array(align8(8 + json.byteLength) + arrays.byteLength);
  new DataView(out.buffer).setUint32(0, json.byteLength, true);
  out.set(json, 8);
  out.set(arrays, align8(8 + json.byteLength));
  const section = Bun.zstdCompressSync(out, { level: 3 });
  const size = texts.reduce((n, b) => n + b.byteLength, 8 + section.byteLength);
  const next = new Uint8Array(size);
  next.set(blob.subarray(0, 4));
  new DataView(next.buffer).setUint32(4, section.byteLength, true);
  next.set(section, 8);
  let at = 8 + section.byteLength;
  for (const b of texts) {
    next.set(b, at);
    at += b.byteLength;
  }
  return { blob: next, rewritten };
}

/** A warm blob with its first packed text's tag set to `tag`, its texts and arrays as they were (see `asFormat6`). */
function withTag(blob: Uint8Array, tag: number): Uint8Array {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const sectionLen = dv.getUint32(4, true);
  const body = Bun.zstdDecompressSync(blob.subarray(8, 8 + sectionLen));
  const jsonLen = new DataView(body.buffer, body.byteOffset).getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(body.subarray(8, 8 + jsonLen))) as {
    entries: { p?: [number, number] }[];
  };
  head.entries.find((e) => e.p)!.p![1] = tag;
  const align8 = (n: number) => (n + 7) & ~7;
  const json = new TextEncoder().encode(JSON.stringify(head));
  const arrays = body.subarray(align8(8 + jsonLen));
  const out = new Uint8Array(align8(8 + json.byteLength) + arrays.byteLength);
  new DataView(out.buffer).setUint32(0, json.byteLength, true);
  out.set(json, 8);
  out.set(arrays, align8(8 + json.byteLength));
  const section = Bun.zstdCompressSync(out, { level: 3 });
  const texts = blob.subarray(8 + sectionLen);
  const next = new Uint8Array(8 + section.byteLength + texts.byteLength);
  next.set(blob.subarray(0, 4));
  new DataView(next.buffer).setUint32(4, section.byteLength, true);
  next.set(section, 8);
  next.set(texts, 8 + section.byteLength);
  return next;
}

describe("frozen users on disk (D425)", () => {
  test("off by default: a freeze writes nothing anywhere", () => {
    const c = freezing();
    expect(c.persisting).toBe(false);
    c.put(alice, items("alice", 5), T0);
    freezeAll(c, T0);
    expect(c.frozenCount).toBe(1);
    expect(c.flush()).toBe(0);
  });

  test("a frozen user is written encrypted under a keyed name, and a new process thaws it to the same answers", () => {
    const { dir, a } = persisted();
    a.put(alice, items("alice", 30), T0);
    a.put(carol, items("carol", 4), T0);
    const before = find(a, alice, "quarterly budget review Friday", T0).map((i) => i.id);
    freezeAll(a, T0);
    expect(a.frozenCount).toBe(2);
    const names = files(dir);
    expect(names.length).toBe(2);
    for (const n of names) {
      expect(n).toMatch(/^[0-9a-f]{4}-[0-9a-f]{40}\.blob$/); // the bucket in the clear, then a keyed hash (D992)
      const bytes = readFileSync(join(dir, n));
      const text = bytes.toString("latin1");
      // Neither the ids nor any word of the content is in the clear.
      for (const word of ["alice", "carol", "Dana", "budget", "quarterly", "mail"]) expect(text).not.toContain(word);
      expect(bytes.readUInt16LE(4)).toBe(PERSIST_FORMAT);
    }
    // A new process: a new cache and store over the same directory.
    const b = freezing();
    const { d } = disk(dir);
    b.persist(d);
    expect(d.count).toBe(2);
    expect(b.userCount).toBe(0); // Nothing is read until the user is used.
    const after = find(b, alice, "quarterly budget review Friday", T0).map((i) => i.id);
    expect(after).toEqual(before);
    expect(b.freezes.loaded).toBe(1);
    // Thawed: on disk is only ever a frozen user's state.
    expect(d.count).toBe(1);
    // Each user reads back only their own (D9): carol has her four, alice none of hers.
    expect(find(b, carol, "budget", T0).every((i) => i.ref.startsWith("carol"))).toBe(true);
    expect(find(b, bob, "budget", T0)).toEqual([]);
  });

  test("a blob copied under another user's name does not open: discarded as corrupt, nothing restored", () => {
    const { dir, a, d } = persisted();
    a.put(alice, items("alice", 5), T0);
    freezeAll(a, T0);
    copyFileSync(join(dir, d.nameOf(alice)), join(dir, d.nameOf(bob)));
    const b = freezing();
    const { d: d2, events } = disk(dir);
    b.persist(d2);
    expect(find(b, bob, "budget", T0)).toEqual([]);
    expect(events).toEqual([{ kind: "discarded", reason: "corrupt" }]);
    expect(files(dir)).toEqual([d.nameOf(alice)]);
  });

  test("a wrong key, another version, a tampered byte and an expired blob each fail open, by reason only", () => {
    const { dir, a, d } = persisted();
    for (const s of [alice, bob, carol]) a.put(s, items(s.userId, 3), T0);
    freezeAll(a, T0);
    // Another version (the header's) and a flipped ciphertext byte.
    const vPath = join(dir, d.nameOf(bob));
    const v = readFileSync(vPath);
    v.writeUInt16LE(PERSIST_FORMAT + 1, 4);
    writeFileSync(vPath, v);
    const cPath = join(dir, d.nameOf(carol));
    const c = readFileSync(cPath);
    c[60] = c[60]! ^ 0xff;
    writeFileSync(cPath, c);
    const b = freezing();
    const { d: d2, events } = disk(dir);
    b.persist(d2);
    expect(events).toEqual([{ kind: "discarded", reason: "version" }]);
    expect(find(b, carol, "budget", T0)).toEqual([]);
    expect(events.at(-1)).toEqual({ kind: "discarded", reason: "corrupt" });
    // Alice's is fine, but read with another key it is discarded at open (the name would not match anyway).
    const { events: wrong } = disk(dir, { key: OTHER_KEY });
    expect(wrong).toEqual([{ kind: "discarded", reason: "key" }]);
    expect(files(dir)).toEqual([]);
    // Expired: written more than the cache's longest time to live ago.
    const e = freezing();
    e.persist(disk(dir).d);
    e.put(alice, items("alice", 2), T0);
    freezeAll(e, T0);
    expect(disk(dir, { maxAgeMs: 1 }).events).toEqual([{ kind: "discarded", reason: "expired" }]);
    expect(files(dir)).toEqual([]);
  });

  test("refusing a foreign key: a directory no blob of which the key opens stops the open and keeps the files (R1b)", () => {
    const { dir, a } = persisted();
    for (const s of [alice, bob]) a.put(s, items(s.userId, 3), T0);
    freezeAll(a, T0);
    expect(files(dir).length).toBe(2);
    const open = (key: Uint8Array) =>
      new EncryptedFrozenDisk({ dir, key, maxBytes: 64 << 20, maxAgeMs: 7 * 24 * HOUR, refuseForeignKey: true });
    let err: unknown = null;
    try {
      open(OTHER_KEY);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PersistKeyMismatch);
    expect((err as PersistKeyMismatch).foreign).toBe(2);
    expect(files(dir).length).toBe(2); // nothing deleted: the right key still reads them
    expect(open(KEY).count).toBe(2);
    // Partial: one blob the key opens beside one it does not starts, and only the foreign one goes.
    const otherDir = tempDir();
    const other = freezing();
    other.persist(disk(otherDir, { key: OTHER_KEY }).d);
    other.put(carol, items("carol", 2), T0);
    freezeAll(other, T0);
    for (const f of files(otherDir)) copyFileSync(join(otherDir, f), join(dir, f));
    expect(files(dir).length).toBe(3);
    const events: PersistEvent[] = [];
    const d = new EncryptedFrozenDisk({
      dir,
      key: KEY,
      maxBytes: 64 << 20,
      maxAgeMs: 7 * 24 * HOUR,
      refuseForeignKey: true,
      report: (e) => events.push(e),
    });
    expect(d.count).toBe(2);
    expect(events).toEqual([{ kind: "discarded", reason: "key" }]);
    expect(files(dir).length).toBe(2);
    // An expired blob of this key beside a foreign one shows the key is right: no refusal (review of R1b).
    for (const f of files(otherDir)) copyFileSync(join(otherDir, f), join(dir, f));
    const late = new EncryptedFrozenDisk({ dir, key: KEY, maxBytes: 64 << 20, maxAgeMs: 1, refuseForeignKey: true });
    expect(late.count).toBe(0);
    expect(files(dir)).toEqual([]);
  });

  test("forget deletes the user's blob, read back or not; a source's forget and a removal too", () => {
    const { dir, a, d } = persisted();
    for (const s of [alice, bob, carol]) a.put(s, [...items(s.userId, 3), ...items(s.userId, 2, "docs")], T0);
    freezeAll(a, T0);
    expect(files(dir).length).toBe(3);
    // A new process that never read alice back: her forget still deletes her blob.
    const b = freezing();
    const { d: d2 } = disk(dir);
    b.persist(d2);
    b.forget(alice);
    expect(files(dir)).not.toContain(d2.nameOf(alice));
    // A source's forget reads the user back, drops the source's items and deletes the blob (a later freeze writes
    // the rest, without the source).
    b.forget(bob, "docs");
    expect(files(dir)).not.toContain(d2.nameOf(bob));
    freezeAll(b, T0);
    expect(files(dir)).toContain(d2.nameOf(bob));
    const c = freezing();
    c.persist(disk(dir).d);
    expect(find(c, bob, "budget", T0).every((i) => i.sourceId === "mail")).toBe(true);
    // A source's removal of one item (`removeItems`) thaws the user: the blob goes.
    const ids = items("carol", 1).map((i) => i.id);
    c.removeItems(carol, ids, T0);
    expect(files(dir)).not.toContain(d2.nameOf(carol));
  });

  test("the directory is bounded: a freeze past maxBytes is not written (reported), and no older blob survives", () => {
    const { dir, a, d, events } = persisted({ maxBytes: 2_000 });
    a.put(alice, items("alice", 2), T0);
    a.put(bob, items("bob", 200), T0);
    freezeAll(a, T0);
    expect(files(dir)).toEqual([d.nameOf(alice)]);
    expect(events).toEqual([{ kind: "write-failed", reason: "full" }]);
    expect(d.size).toBeLessThanOrEqual(2_000);
  });

  test("flush writes live users at shutdown; the expiry tick sweeps blobs nobody came back for", () => {
    const { dir, a } = persisted();
    a.put(alice, items("alice", 3), T0);
    expect(a.flush()).toBe(1);
    expect(files(dir).length).toBe(1);
    const b = freezing();
    const { d, events } = disk(dir, { maxAgeMs: 2 * HOUR });
    b.persist(d);
    b.expireIdle(T0 + 3 * HOUR);
    expect(files(dir)).toEqual([]);
    expect(events).toEqual([{ kind: "discarded", reason: "expired" }]);
  });

  test("a warm freeze writes nothing; the compact one writes; a shutdown writes warm users, read back the same (D862)", () => {
    const dir = tempDir();
    // Warm after two idle ticks, compact after five.
    const a = new ItemCache({ warmIdleMs: 1, freezeIdleMs: 5, expireEveryMs: 1 });
    a.close();
    a.persist(disk(dir).d);
    a.put(alice, items("alice", 30), T0, false, false, 5);
    a.put(bob, items("bob", 30), T0, false, false, 5);
    const before = find(a, alice, "quarterly budget review Friday", T0).map((i) => i.id);
    for (let i = 0; i < 3; i++) a.expireIdle(T0);
    expect(a.warmCount).toBe(2);
    expect(files(dir)).toEqual([]);
    // Bob is used again; alice stays idle until she is held compact, and written.
    find(a, bob, "budget", T0);
    for (let i = 0; i < 3; i++) a.expireIdle(T0);
    expect(a.warmCount).toBe(1);
    expect(files(dir).length).toBe(1);
    // A shutdown writes the warm one (bob) too.
    expect(a.flush()).toBe(1);
    expect(files(dir).length).toBe(2);
    const b = freezing();
    b.persist(disk(dir).d);
    expect(find(b, alice, "quarterly budget review Friday", T0).map((i) => i.id)).toEqual(before);
    expect(find(b, bob, "budget", T0).every((i) => i.ref.startsWith("bob"))).toBe(true);
    // Read back from a file: another process's read marks mean nothing here, warm or compact (D425).
    for (const s of [alice, bob]) for (const it of items(s.userId, 30)) expect(b.readMark(s, it.id)).toBe(0);
    expect(b.freezes.loaded).toBe(2);
    expect(files(dir)).toEqual([]);
  });

  test("a warm blob stamped before the indexing version rebuilds its index at the thaw (INDEX_VERSION, D2345)", () => {
    const dir = tempDir();
    // A passthrough store: the blobs as written, so the test can strip the stamp as a pre-stamp binary's blob lacks it.
    const saved = new Map<string, { user: Parameters<FrozenDisk["write"]>[1]; blob: Uint8Array }>();
    const mem: FrozenDisk = {
      has: (s) => saved.has(`${s.tenantId}/${s.userId}`),
      read: (s) => {
        const r = saved.get(`${s.tenantId}/${s.userId}`);
        return r ? ({ ...r.user, blob: r.blob } as never) : null;
      },
      write: (s, user) => {
        saved.set(`${s.tenantId}/${s.userId}`, { user, blob: user.blob.slice() });
        return true;
      },
      delete: (s) => void saved.delete(`${s.tenantId}/${s.userId}`),
      sweep: () => 0,
    };
    const a = new ItemCache({ warmIdleMs: 1, freezeIdleMs: 1000, expireEveryMs: 1 });
    a.close();
    a.persist(mem);
    const mail: ContextItem = {
      id: "mail:1",
      sourceId: "mail",
      ref: "1",
      title: "Re: the seed round",
      text: "Thanks for the intro",
      meta: { to: "Adam Rothenberg <adam@example.com>" },
    };
    a.put(alice, [mail], T0);
    for (let i = 0; i < 3; i++) a.expireIdle(T0);
    expect(a.warmCount).toBe(1);
    expect(a.flush()).toBe(1);
    const blob = saved.get("t/alice")!.blob;
    expect([...blob.slice(0, 4)]).toEqual([0x45, 0x44, 0x46, 0x32]); // EDF2, the warm form
    // Stamp it as the previous indexing version: what a binary before this indexing change wrote.
    const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const bodyLen = dv.getUint32(4, true);
    const body = Bun.zstdDecompressSync(blob.subarray(8, 8 + bodyLen));
    const jsonLen = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, true);
    const head = JSON.parse(new TextDecoder().decode(body.subarray(8, 8 + jsonLen))) as Record<string, unknown>;
    head.iv = 1;
    const json = new TextEncoder().encode(JSON.stringify(head));
    const rest = body.subarray(8 + jsonLen);
    const rebuilt = new Uint8Array(8 + json.byteLength + rest.byteLength);
    new DataView(rebuilt.buffer).setUint32(0, json.byteLength, true);
    new DataView(rebuilt.buffer).setUint32(4, json.byteLength, true);
    rebuilt.set(json, 8);
    rebuilt.set(rest, 8 + json.byteLength);
    const packed = Bun.zstdCompressSync(rebuilt, { level: 3 });
    const out = new Uint8Array(8 + packed.byteLength + (blob.byteLength - 8 - bodyLen));
    out.set(blob.subarray(0, 4), 0);
    new DataView(out.buffer).setUint32(4, packed.byteLength, true);
    out.set(packed, 8);
    out.set(blob.subarray(8 + bodyLen), 8 + packed.byteLength);
    saved.get("t/alice")!.blob = out;
    // The thaw trusts nothing of the old postings: the recipient indexes exactly as a lean rebuild would index it.
    const b = freezing();
    b.persist(mem);
    const u = b.peekVocab(alice);
    const q = termIds("rothenberg", u!, false);
    expect(b.search(alice, q.ids, q.n, 5).map((h) => h.item.id)).toEqual(["mail:1"]);
  });

  test("a shutdown writes live users in the drain form (S1-P3): no index or vocabulary snapshot, rebuilt at the thaw", () => {
    const dir = tempDir();
    const a = freezing();
    const { d: inner } = disk(dir);
    const blobs: Uint8Array[] = [];
    const capture: FrozenDisk = {
      has: (s) => inner.has(s),
      read: (s, now) => inner.read(s, now),
      write: (s, user, now) => {
        blobs.push(user.blob);
        return inner.write(s, user, now);
      },
      delete: (s) => inner.delete(s),
      sweep: (now) => inner.sweep(now),
    };
    a.persist(capture);
    const long = items("alice", 20).map((it, i) => ({
      ...it,
      text: `${it.text} ${"the Lisbon offsite notes, the vendor and the date. ".repeat(8)} ${i}`,
    }));
    a.put(alice, long, T0, false, false, 5);
    // The drain skips what the restart rebuilds: no snapshot of the index or the vocabulary is taken at a flush.
    const u = (
      a as never as { users: Map<string, { index: { snapshot(): unknown }; vocab: { snapshot(): unknown } }> }
    ).users.get("t/alice")!;
    let snapshots = 0;
    const snapIndex = u.index.snapshot.bind(u.index);
    u.index.snapshot = () => (snapshots++, snapIndex());
    const snapVocab = u.vocab.snapshot.bind(u.vocab);
    u.vocab.snapshot = () => (snapshots++, snapVocab());
    expect(a.flush()).toBe(1);
    expect(snapshots).toBe(0);
    expect(blobs.length).toBe(1);
    expect([...blobs[0]!.slice(0, 4)]).toEqual([0x45, 0x44, 0x46, 0x33]); // "EDF3", not a warm blob's EDF2.
    const b = freezing();
    b.persist(disk(dir).d);
    const found = find(b, alice, "quarterly budget review Friday", T0);
    expect(found.map((i) => i.id)).toEqual(find(a, alice, "quarterly budget review Friday", T0).map((i) => i.id));
    for (const it of found) {
      expect(it.text).toBe(long.find((m) => m.id === it.id)!.text);
      expect(isPacked(it)).toBe(true);
    }
  });

  test("a shutdown writes the most recently seen users first, so a deadline strands the coldest (S1-P3)", () => {
    const dir = tempDir();
    const a = freezing();
    const { d: inner } = disk(dir);
    const written: string[] = [];
    const capture: FrozenDisk = {
      has: (s) => inner.has(s),
      read: (s, now) => inner.read(s, now),
      write: (s, user, now) => {
        written.push(s.userId);
        return inner.write(s, user, now);
      },
      delete: (s) => inner.delete(s),
      sweep: (now) => inner.sweep(now),
    };
    a.persist(capture);
    a.put(alice, items("alice", 3), T0);
    a.expireIdle(T0); // Bob is seen a tick later than alice.
    a.put(bob, items("bob", 3), T0);
    expect(a.flush()).toBe(2);
    expect(written).toEqual(["bob", "alice"]);
  });

  test("a warm blob whose texts are DEFLATE (format 6's), wholly or in part, reads back exactly (D1926)", () => {
    expect(READABLE_FORMATS.has(6)).toBe(true);
    expect(PERSIST_FORMAT).toBe(7);
    const long = (user: string, n: number) =>
      items(user, n).map((it, i) => ({
        ...it,
        text: `${it.text}\n${`Zoë’s notes on the review — item ${i}: the Lisbon offsite, the vendor, the date. `.repeat(6)}`,
      }));
    for (const every of [1, 2]) {
      const dir = tempDir();
      const inner = disk(dir).d;
      let rewritten = 0;
      // Writes what a format-6 build wrote: the same blob with (every other) packed text as DEFLATE.
      const old: FrozenDisk = {
        has: (s) => inner.has(s),
        read: (s, now) => inner.read(s, now),
        write: (s, user, now) => {
          const r = asFormat6(user.blob, every);
          rewritten += r.rewritten;
          return inner.write(s, { ...user, blob: r.blob }, now);
        },
        delete: (s) => inner.delete(s),
        sweep: (now) => inner.sweep(now),
      };
      const a = new ItemCache({ warmIdleMs: 1, freezeIdleMs: 1_000, expireEveryMs: 1 });
      a.close();
      a.persist(old);
      const mine = long("alice", 30);
      a.put(alice, mine, T0, false, false, 5);
      for (let i = 0; i < 3; i++) a.expireIdle(T0);
      expect(a.warmCount).toBe(1);
      expect(a.flush()).toBe(1);
      expect(rewritten).toBe(every === 1 ? 30 : 15);
      const b = freezing();
      b.persist(disk(dir).d);
      const found = find(b, alice, "quarterly budget review Friday", T0);
      expect(found.length).toBe(30);
      const codecs = new Set<number>();
      for (const it of found) {
        expect(it.text).toBe(mine.find((m) => m.id === it.id)!.text);
        expect(isPacked(it)).toBe(true);
        codecs.add(packedOf(it)!.tag >> 1);
      }
      expect([...codecs].sort()).toEqual(every === 1 ? [0] : [0, 1]);
    }
  });

  test("a warm blob with a text tag outside 0-3 is discarded with its file, and the user starts over (D1926)", () => {
    const dir = tempDir();
    const inner = disk(dir).d;
    const bad: FrozenDisk = {
      has: (s) => inner.has(s),
      read: (s, now) => inner.read(s, now),
      write: (s, user, now) => inner.write(s, { ...user, blob: withTag(user.blob, 7) }, now),
      delete: (s) => inner.delete(s),
      sweep: (now) => inner.sweep(now),
    };
    const a = new ItemCache({ warmIdleMs: 1, freezeIdleMs: 1_000, expireEveryMs: 1 });
    a.close();
    a.persist(bad);
    const long = items("alice", 4).map((it) => ({
      ...it,
      text: `${it.text} ${"the Lisbon offsite notes. ".repeat(20)}`,
    }));
    a.put(alice, long, T0, false, false, 5);
    for (let i = 0; i < 3; i++) a.expireIdle(T0);
    expect(a.flush()).toBe(1);
    expect(files(dir).length).toBe(1);
    const b = freezing();
    b.persist(disk(dir).d);
    // Every read path meets it: a search finds nothing (no throw), the file is gone, and a put starts afresh.
    expect(find(b, alice, "quarterly budget review Friday", T0)).toEqual([]);
    expect(b.freezes.discarded).toBe(1);
    expect(files(dir)).toEqual([]);
    b.put(alice, items("alice", 2), T0);
    expect(find(b, alice, "quarterly budget review Friday", T0).length).toBe(2);
  });

  // D428: a file lives until its newest item (or probe) expires, not the 7-day cap, even if nothing reads it back.
  test("a file whose items have all expired is deleted by the sweep and at open, and nothing is restored", () => {
    const { dir, a, d } = persisted();
    a.put(alice, items("alice", 3), T0); // Lookup items: a 24 h time to live.
    freezeAll(a, T0);
    expect(files(dir).length).toBe(1);
    const b = freezing();
    const { d: d2, events } = disk(dir); // The 7-day cap would keep it.
    b.persist(d2);
    expect(d2.count).toBe(1);
    b.expireIdle(T0 + 23 * HOUR);
    expect(files(dir).length).toBe(1);
    b.expireIdle(T0 + 25 * HOUR);
    expect(files(dir)).toEqual([]);
    expect(events).toEqual([{ kind: "discarded", reason: "expired" }]);
    expect(find(b, alice, "budget", T0 + 25 * HOUR)).toEqual([]);
    expect(b.freezes.loaded).toBe(0);
    // Written with items fetched 26 h ago (expired two hours since): the next process deletes it on opening.
    const OLD = Date.now() - 26 * HOUR;
    const c = freezing();
    c.persist(disk(dir).d);
    c.put(bob, items("bob", 3), OLD);
    freezeAll(c, OLD);
    expect(files(dir).length).toBe(1);
    const e = freezing();
    const { d: d3, events: opened } = disk(dir);
    e.persist(d3);
    expect(opened).toEqual([{ kind: "discarded", reason: "expired" }]);
    expect(files(dir)).toEqual([]);
    expect(find(e, bob, "budget", Date.now())).toEqual([]);
    expect(e.freezes.loaded).toBe(0);
  });

  test("a file with one fresh item survives its older items' expiry, and a synced item keeps it for 7 days", () => {
    const { dir, a } = persisted();
    a.put(alice, items("alice", 3), T0 - 20 * HOUR);
    a.put(alice, items("alice", 1, "docs"), T0); // One fresh lookup item: the file lives to T0 + 24 h.
    a.put(bob, items("bob", 2, "cal"), T0, false, true); // Synced: 7 days.
    freezeAll(a, T0);
    expect(files(dir).length).toBe(2);
    const b = freezing();
    const { d, events } = disk(dir);
    b.persist(d);
    b.expireIdle(T0 + 23 * HOUR); // Alice's older items expired at T0 + 4 h; the fresh one has not.
    expect(files(dir).length).toBe(2);
    expect(events).toEqual([]);
    const back = find(b, alice, "budget", T0 + 23 * HOUR);
    expect(back.map((i) => i.sourceId)).toEqual(["docs"]);
    expect(b.freezes.loaded).toBe(1);
    b.expireIdle(T0 + 6 * 24 * HOUR); // Bob's synced items are within 7 days.
    expect(files(dir)).toEqual([d.nameOf(bob)]);
    b.expireIdle(T0 + 7 * 24 * HOUR + HOUR);
    expect(files(dir)).toEqual([]);
  });

  test("the header's expiry is authenticated: moving it later fails to decrypt, and never passes the age cap", () => {
    const { dir, a, d } = persisted();
    a.put(alice, items("alice", 3), T0);
    a.put(bob, items("bob", 3), T0);
    freezeAll(a, T0);
    const header = readFileSync(join(dir, d.nameOf(alice)));
    expect(header.readDoubleLE(24)).toBe(T0 + 24 * HOUR);
    // Alice's expiry moved a day later: the header is in the additional data, so the file does not open.
    header.writeDoubleLE(T0 + 48 * HOUR, 24);
    writeFileSync(join(dir, d.nameOf(alice)), header);
    // Bob's moved a year later: still deleted at the 7-day cap without being decrypted.
    const bPath = join(dir, d.nameOf(bob));
    const bobs = readFileSync(bPath);
    bobs.writeDoubleLE(T0 + 365 * 24 * HOUR, 24);
    writeFileSync(bPath, bobs);
    const b = freezing();
    const { d: d2, events } = disk(dir);
    b.persist(d2);
    expect(events).toEqual([]);
    expect(find(b, alice, "budget", T0)).toEqual([]);
    expect(events).toEqual([{ kind: "discarded", reason: "corrupt" }]);
    b.expireIdle(T0 + 7 * 24 * HOUR + HOUR);
    expect(files(dir)).toEqual([]);
    expect(events.at(-1)).toEqual({ kind: "discarded", reason: "expired" });
  });

  test("a file of the previous format (no expiry in its header) is discarded as another version", () => {
    const { dir, a, d } = persisted();
    a.put(alice, items("alice", 2), T0);
    freezeAll(a, T0);
    const path = join(dir, d.nameOf(alice));
    const v = readFileSync(path);
    v.writeUInt16LE(1, 4);
    writeFileSync(path, v);
    expect(disk(dir).events).toEqual([{ kind: "discarded", reason: "version" }]);
    expect(files(dir)).toEqual([]);
  });
});

function partnerOver(
  src: Source | (() => Source[] | Promise<Source[]>),
  cache: ItemCache,
  clock: () => number,
): ContextPartner {
  return new ContextPartner({
    sources: async () => (typeof src === "function" ? src() : [src]),
    sourceMap: new SourceMap(":memory:", { seed: 1 }),
    cache,
    budget: new Budget(),
    model: null,
    now: clock,
    config: { sync: true, syncPageSize: 2, syncCallsPerMin: 6_000 },
  });
}

const say = (p: ContextPartner, text: string, at: number) =>
  p.observe({ ...alice, sessionId: "s1", at, kind: "user_message", text } as AgentEvent, { waitMs: 2_000 });

async function restoredNotifying() {
  const dir = tempDir();
  let clock = T0;
  const src = Object.assign(new ListSource("mail", 6), { notifies: true });
  const { a } = persistedIn(dir);
  const p1 = partnerOver(src, a, () => clock);
  p1.sync!.track(alice);
  for (let i = 0; i < 50 && !p1.sync!.warm(alice); i++, clock += 1_000) await p1.sync!.tick();
  const id = itemId("mail", "m0");
  expect(p1.sync!.signalledSince(alice, "mail", a.readMark(alice, id)!)).toBe(false);
  freezeAll(a, clock);
  const b = freezing();
  b.persist(disk(dir).d);
  return { b, id, p2: partnerOver(src, b, () => clock) };
}

async function syncedMailDocs() {
  const dir = tempDir();
  let clock = T0;
  const mail = new ListSource("mail", 4);
  const docs = new ListSource("docs", 4);
  const { a } = persistedIn(dir);
  const p1 = partnerOver(
    () => [mail, docs],
    a,
    () => clock,
  );
  p1.sync!.track(alice);
  for (let i = 0; i < 50 && !p1.sync!.warm(alice); i++, clock += 1_000) await p1.sync!.tick();
  return { a, at: clock, dir, mail };
}

describe("a restart with persisted users (D425)", () => {
  test("the sync's state comes back: the restarted user polls, not backfills, and the fact is still delivered", async () => {
    const dir = tempDir();
    let clock = T0;
    const now = () => clock;
    const src = new ListSource("mail", 20);
    const { a } = persistedIn(dir);
    const p1 = partnerOver(src, a, now);
    p1.sync!.track(alice);
    // The clock moves a second a tick: the fan-out's rate limit refills on it.
    for (let i = 0; i < 100 && !p1.sync!.warm(alice); i++, clock += 1_000) await p1.sync!.tick();
    const backfill = src.lists;
    expect(backfill).toBe(10);
    freezeAll(a, clock);
    expect(files(dir).length).toBe(1);

    // The restart, without persistence: a backfill again.
    const cold = new ListSource("mail", 20);
    const p0 = partnerOver(cold, freezing(), now);
    await say(p0, "Dana Lee budget review: when is it?", clock);
    for (let i = 0; i < 100 && !p0.sync!.warm(alice); i++, clock += 1_000) await p0.sync!.tick();
    expect(cold.lists).toBeGreaterThanOrEqual(10);

    // With it: the user thaws from disk on the first event, the sync is warm, one poll.
    clock += 5 * 60_000;
    src.lists = 0;
    const b = freezing();
    const { d } = disk(dir);
    b.persist(d);
    const p2 = partnerOver(src, b, now);
    const r = await say(p2, "Dana Lee budget review: when is it?", clock);
    await p2.sync!.tick();
    expect(b.freezes.loaded).toBe(1);
    expect(p2.sync!.warm(alice)).toBe(true);
    expect(src.lists).toBeLessThanOrEqual(2);
    const got = [r.injection, ...p2.takePending({ ...alice, sessionId: "s1" })].flatMap(
      (x) => x?.citations.map((c) => c.itemId) ?? [],
    );
    expect(got).toContain(itemId("mail", "m0"));
    // And the partner's forget reaches the disk: frozen again, then forgotten.
    freezeAll(b, clock);
    expect(files(dir).length).toBe(1);
    p2.forget(alice);
    expect(files(dir)).toEqual([]);
  });

  test("a source the user no longer has: the sync drops its items, which thaws the user and deletes the blob", async () => {
    const dir = tempDir();
    const clock = T0;
    const mail = new ListSource("mail", 6);
    const docs = new ListSource("docs", 6);
    let sources: Source[] = [mail, docs];
    const { a, d } = persistedIn(dir);
    const p = partnerOver(
      () => sources,
      a,
      () => clock,
    );
    p.sync!.track(alice);
    while (!p.sync!.warm(alice)) await p.sync!.tick();
    freezeAll(a, clock);
    expect(files(dir)).toEqual([d.nameOf(alice)]);
    sources = [mail];
    await p.sync!.tick();
    expect(files(dir)).toEqual([]);
    expect(find(a, alice, "quarterly plan", clock).some((i) => i.sourceId === "docs")).toBe(false);
  });

  test("a restored notifying source's copies are in doubt from the first event, before any poll (review of C3)", async () => {
    const { b, id, p2 } = await restoredNotifying();
    await p2.ready(alice);
    expect(b.readMark(alice, id)).toBe(0);
    expect(p2.sync!.signalledSince(alice, "mail", 0)).toBe(true);
  });

  test("a sighting before the thaw tracks the restored sync state, not a fresh one (D2005)", async () => {
    const { b, id, p2 } = await restoredNotifying();
    // `seen` before `ready`: the sighting's `track` waits for the thaw, so it meets the restored sync state —
    // no fresh record is made for the restore to skip over the saved one, and the restored doubt stands.
    p2.seen(alice);
    await p2.ready(alice);
    await Bun.sleep(0);
    expect(p2.sync!.signalledSince(alice, "mail", 0)).toBe(true);
  });

  test("an owner's restore that rejects is not re-raised as an unhandled rejection (D2052)", async () => {
    const dir = tempDir();
    let clock = T0;
    const src = new ListSource("mail", 6);
    const { a } = persistedIn(dir);
    const p1 = partnerOver(src, a, () => clock);
    p1.sync!.track(alice);
    for (let i = 0; i < 50 && !p1.sync!.warm(alice); i++, clock += 1_000) await p1.sync!.tick();
    freezeAll(a, clock);
    expect(files(dir).length).toBe(1);
    const b = freezing();
    b.persist(disk(dir).d);
    b.persistHooks = {
      save: () => null,
      restored: () => Promise.reject(new Error("owner restore failed")),
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => void unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      // `ready` resolves all the same: the `restoring` entry has its own seat; only the cleanup arm needed one.
      await b.ready(alice);
      await Bun.sleep(30);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a source removed while the user was on disk: its items are gone before the first event is served", async () => {
    const { a, at, dir, mail } = await syncedMailDocs();
    expect(a.isSynced(alice, itemId("docs", "m0"))).toBe(true);
    freezeAll(a, at);
    // The restart: the user's docs connector was removed meanwhile.
    const b = freezing();
    b.persist(disk(dir).d);
    const p2 = partnerOver(mail, b, () => at);
    await p2.ready(alice);
    expect(b.isSynced(alice, itemId("docs", "m0"))).toBe(false);
    expect(b.isSynced(alice, itemId("mail", "m0"))).toBe(true);
    expect(find(b, alice, "quarterly plan", at).some((i) => i.sourceId === "docs")).toBe(false);
  });

  test("a user read back outside `ready` (a removal): a later `ready` still waits for the removed source's drop", async () => {
    const { a, at, dir, mail } = await syncedMailDocs();
    freezeAll(a, at);
    const b = freezing();
    b.persist(disk(dir).d);
    // A resolver that answers late: the docs connector is gone.
    const p2 = partnerOver(
      async () => {
        await Bun.sleep(50);
        return [mail];
      },
      b,
      () => at,
    );
    b.removeItems(alice, [itemId("mail", "m3")], at); // Reads the user back synchronously.
    const waiting = p2.ready(alice);
    expect(waiting).not.toBeNull();
    await waiting;
    expect(b.isSynced(alice, itemId("docs", "m0"))).toBe(false);
  });

  test("a connector's page token the secret gate would change is not saved (D10)", async () => {
    let clock = T0;
    const token = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    class Tokened extends ListSource {
      override async list(scope: Scope, cursor: string | undefined, limit: number): Promise<ListPage> {
        const page = await super.list(scope, cursor?.split("|")[1], limit);
        return { items: page.items, next: page.next === null ? null : `${token}|${page.next}` };
      }
    }
    const p = partnerOver(new Tokened("mail", 40), freezing(), () => clock);
    p.sync!.track(alice);
    await p.sync!.tick();
    const snap = p.sync!.snapshot(alice)!;
    expect(snap.sources[0]!.phase).toBe("backfill");
    expect(JSON.stringify(snap)).not.toContain("ghp_");
    expect(snap.sources[0]!.cursor).toBeNull();
    clock += 1;
  });
});

describe("the scope list (D2334)", () => {
  test("written scopes read back exactly, another key or a tampered list reads as none, no blob's sweep touches it", () => {
    const dir = mkdtempSync(join(tmpdir(), "eden-persist-scopes-"));
    dirs.push(dir);
    const store = new EncryptedFrozenDisk({ dir, key: KEY, maxBytes: 1 << 20, maxAgeMs: 7 * 24 * HOUR });
    expect(store.readScopes()).toEqual([]);
    expect(store.writeScopes([alice, bob, carol])).toBe(true);
    expect(store.readScopes()).toEqual([alice, bob, carol]);
    // A whole-user forget drops the id from the list as well as the blob; the last one drops the list itself.
    store.delete(alice);
    expect(store.readScopes()).toEqual([bob, carol]);
    store.delete(bob);
    store.delete(carol);
    expect(readdirSync(dir)).not.toContain("resume.scopes");
    expect(store.writeScopes([alice, bob, carol])).toBe(true);
    expect(store.readScopes()).toEqual([alice, bob, carol]);
    // A user id is nowhere in the clear: the list is as sealed as the blobs it names.
    const raw = readFileSync(join(dir, "resume.scopes"));
    expect(raw.includes(Buffer.from("alice", "utf8"))).toBe(false);
    // Not a blob's name: opening the directory (the sweep and the header scan) leaves it in place.
    expect(readdirSync(dir)).toContain("resume.scopes");
    const again = new EncryptedFrozenDisk({ dir, key: KEY, maxBytes: 1 << 20, maxAgeMs: 7 * 24 * HOUR });
    expect(readdirSync(dir)).toContain("resume.scopes");
    expect(again.readScopes()).toEqual([alice, bob, carol]);
    // Another key's list, or a tampered one, is no users (the start proceeds as before the list existed).
    const foreign = new EncryptedFrozenDisk({ dir, key: OTHER_KEY, maxBytes: 1 << 20, maxAgeMs: 7 * 24 * HOUR });
    expect(foreign.readScopes()).toEqual([]);
    raw[20] = raw[20]! ^ 1;
    writeFileSync(join(dir, "resume.scopes"), raw);
    expect(again.readScopes()).toEqual([]);
  });
});
