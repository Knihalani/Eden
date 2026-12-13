/**
 * Frozen users in a store every machine reaches (D992): the hand-off between machines, and what a machine fails over
 * from. A `SharedFrozenDisk` is the local `EncryptedFrozenDisk` (the same files, read and written synchronously as
 * before) with every file it writes mirrored, byte for byte, to a `BlobStore` (S3-compatible: Cloudflare R2, the
 * provider's own, MinIO), and a user it does not hold fetched from there before their first read (`fetch`, which
 * `ItemCache.ready` awaits). The bytes are the encrypted file: the store sees what the disk sees (names with a bucket
 * and a keyed hash, sizes, times), never content or ids, and a file copied under another user's key fails to open.
 *
 * What lives where:
 * - Local: only users this process owns, and only from this process's start (the server empties the directory first
 *   in a cluster), so a local file is never older than the store's copy.
 * - Store: each user's last written blob (the compact freeze at 30 minutes idle, a release, or a shutdown's flush). A
 *   thaw deletes the local file but keeps the store's copy: it is the failover copy, the "last compact freeze" D864
 *   names. Forget, expiry and eviction delete both. Copies older than `maxAgeMs` are deleted by `sweepStore` (and
 *   should be by the bucket's own lifecycle rule too, docs/DEPLOY.md).
 *
 * Writes to the store are behind the request: queued per file (a newer write replaces a queued one), a few at a time,
 * retried a few times. `handOff` waits for a user's own write; `settle` for all of them (shutdown, release).
 * Everything fails open: a store that cannot be reached means a moved user re-syncs, as before D992.
 */
import type { Scope } from "@eden/protocol";
import { type DiskOptions, EncryptedFrozenDisk, type FrozenDisk, type PersistedUser } from "./persist";

/** The object store, reduced to what the disk needs. Every method may reject; the disk fails open. */
export interface BlobStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** The object's bytes, or null when there is none. */
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
  /**
   * Every key under `prefix` with its last-modified time (ms), page by page. `store`, when set, is the store the key
   * was listed from: a sharded store (S1-P4) fills it so a caller that deletes or reads the listed copy can reach
   * the shard it lives on — a name's shard can move when the count changes, and routing the copy's key again would
   * touch the wrong one.
   */
  list(prefix: string): AsyncIterable<{ key: string; modified: number; store?: BlobStore }>;
}

export interface SharedDiskOptions extends DiskOptions {
  store: BlobStore;
  /** Key prefix in the store, e.g. "frozen/". */
  prefix: string;
  /** Store writes in flight at once (default 8). */
  concurrency?: number;
  /** Tries of a store write before it is dropped and counted (default 3). */
  tries?: number;
  /** Users remembered as absent from the store at most (default `MAX_ABSENT`); past it the memory starts over. */
  maxAbsent?: number;
}

/**
 * The most users `absent` holds (R1): one name per user a process ever missed or deleted, cleared otherwise only by a
 * membership change, so a single machine with a store grew it forever. Starting over costs one store read per user.
 */
export const MAX_ABSENT = 100_000;

type Job =
  | { kind: "put"; bytes: Uint8Array }
  // `store`: delete the copy this store listed, not the shard the name routes to now (S1-P4's count-change orphans).
  | { kind: "delete"; store?: BlobStore };

const NAME = /^([0-9a-f]{4})-[0-9a-f]{40}\.blob$/;

/**
 * Several stores behind one (S1-P4): each user's blobs go to the store their bucket names — a name's first four hex
 * digits are its bucket (NAME), and shard = bucket mod the number of stores — so one bucket's request-rate bound is
 * not the whole fleet's. A key that names no blob (the key-id marker) sits on the first store.
 *
 * Changing the shard count moves every user: a fetch looks in the shard the name routes to now, misses a copy written
 * under another count, and the user re-syncs; the orphaned copy is found by `sweepStore`'s merged list and deleted by
 * age. Plan a count change for a quiet window.
 */
export class ShardedBlobStore implements BlobStore {
  private readonly stores: readonly BlobStore[];
  private readonly prefix: string;

  constructor(stores: readonly BlobStore[], prefix: string) {
    if (stores.length === 0) throw new Error("ShardedBlobStore needs at least one store");
    this.stores = stores;
    this.prefix = prefix;
  }

  private of(key: string): BlobStore {
    const m = NAME.exec(key.slice(this.prefix.length));
    return this.stores[m ? parseInt(m[1]!, 16) % this.stores.length : 0]!;
  }

  put(key: string, bytes: Uint8Array): Promise<void> {
    return this.of(key).put(key, bytes);
  }

  get(key: string): Promise<Uint8Array | null> {
    return this.of(key).get(key);
  }

  delete(key: string): Promise<void> {
    return this.of(key).delete(key);
  }

  async *list(prefix: string): AsyncIterable<{ key: string; modified: number; store?: BlobStore }> {
    for (const s of this.stores) {
      for await (const o of s.list(prefix)) yield { ...o, store: s };
    }
  }
}
/** The store's marker of the key its users were written with (D1071); not a blob name: no sweep or fetch reads it. */
const KEY_MARK = "key-id";

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && a.every((x, i) => x === b[i]);
}

export class SharedFrozenDisk implements FrozenDisk {
  readonly local: EncryptedFrozenDisk;
  private readonly store: BlobStore;
  private readonly prefix: string;
  private readonly concurrency: number;
  private readonly tries: number;
  private readonly owns: (bucket: number) => boolean;
  private readonly maxAgeMs: number;
  private readonly maxAbsent: number;
  /** The latest job per file name not yet started; a newer one replaces it. */
  private readonly queued = new Map<string, Job>();
  /** Jobs running, per file name, so `handOff` can wait for a user's own. */
  private readonly running = new Map<string, Promise<void>>();
  private active = 0;
  /** Users looked up in the store and not found, since the last membership change (`forgetAbsent`). */
  private readonly absent = new Set<string>();
  private readonly fetching = new Map<string, Promise<void>>();
  /** Per file name with a fetch in flight, the deletes it saw meanwhile: a fetch that saw one is not adopted. */
  private readonly gens = new Map<string, number>();
  private idle: (() => void)[] = [];
  readonly remote = {
    put: 0,
    deleted: 0,
    fetched: 0,
    missed: 0,
    failed: 0,
    cancelled: 0,
    skipped: 0,
    bytesPut: 0,
    bytesFetched: 0,
  };

  constructor(options: SharedDiskOptions) {
    const { store, prefix, concurrency, tries, maxAbsent, ...disk } = options;
    this.maxAbsent = maxAbsent ?? MAX_ABSENT;
    this.store = store;
    this.prefix = prefix;
    this.concurrency = concurrency ?? 8;
    this.tries = tries ?? 3;
    this.owns = disk.owns ?? (() => true);
    this.maxAgeMs = disk.maxAgeMs;
    const onWrite = disk.onWrite;
    this.local = new EncryptedFrozenDisk({
      ...disk,
      onWrite: (name, bytes) => {
        onWrite?.(name, bytes);
        this.absent.delete(name);
        this.enqueue(name, { kind: "put", bytes });
      },
    });
  }

  /** Users remembered as absent from the store (bounded by `maxAbsent`). */
  get absentCount(): number {
    return this.absent.size;
  }

  private noteAbsent(name: string): void {
    if (this.absent.size >= this.maxAbsent) this.absent.clear();
    this.absent.add(name);
  }

  /** Blobs in the local directory this process owns. */
  get count(): number {
    return this.local.count;
  }

  has(scope: Scope): boolean {
    return this.local.has(scope);
  }

  read(scope: Scope, now: number): PersistedUser | null {
    return this.local.read(scope, now);
  }

  write(scope: Scope, user: PersistedUser, now: number): boolean {
    return this.local.write(scope, user, now);
  }

  /**
   * Expired, evicted or forgotten: gone here and from the store. A fetch of the user still on the wire is cancelled
   * (its generation moves on): a forget that lands while the store's copy is being read must not bring it back.
   */
  delete(scope: Scope): void {
    const name = this.local.nameOf(scope);
    this.local.delete(scope);
    if (this.fetching.has(name)) this.gens.set(name, (this.gens.get(name) ?? 0) + 1);
    this.noteAbsent(name);
    this.enqueue(name, { kind: "delete" });
  }

  /** A source forgotten or items deleted at their source (review of D992): the store's older copy goes too. */
  invalidate(scope: Scope): void {
    this.delete(scope);
  }

  /** Thawed: the local file goes (D425); the store keeps the failover copy (D992). */
  thawed(scope: Scope): void {
    this.local.delete(scope);
  }

  sweep(now: number): number {
    return this.local.sweep(now);
  }

  // D2334: the scope list is a local file beside the blobs in either layout; the mirror passes it through.
  writeScopes(scopes: Scope[]): boolean {
    return this.local.writeScopes(scopes);
  }

  readScopes(): Scope[] {
    return this.local.readScopes();
  }

  fetch(scope: Scope): Promise<void> | null {
    if (this.local.has(scope)) return null;
    const name = this.local.nameOf(scope);
    if (this.absent.has(name)) return null;
    // A write of ours still queued or running is newer than anything the store holds: nothing to fetch.
    if (this.queued.has(name) || this.running.has(name)) return null;
    const known = this.fetching.get(name);
    if (known) return known;
    const gen = this.gens.get(name) ?? 0;
    const p = this.store
      .get(this.prefix + name)
      .then(
        (bytes) => {
          // Deleted (forgotten, expired, invalidated) while the read was on the wire: the bytes are not adopted.
          if ((this.gens.get(name) ?? 0) !== gen) {
            this.remote.cancelled++;
            return;
          }
          if (bytes === null) {
            this.remote.missed++;
            this.noteAbsent(name);
            return;
          }
          this.remote.fetched++;
          this.remote.bytesFetched += bytes.byteLength;
          // Checked like a file found at open; refused (another key, expired) means the user re-syncs.
          if (!this.local.adopt(name, bytes, Date.now())) this.noteAbsent(name);
        },
        () => {
          // Unreachable: not remembered as absent, so the next request tries again.
          this.remote.failed++;
        },
      )
      .finally(() => {
        this.fetching.delete(name);
        this.gens.delete(name);
      });
    this.fetching.set(name, p);
    return p;
  }

  /**
   * The user now belongs to another process (D992): wait for this process's last write of them to reach the store,
   * then drop the local file. The caller wrote them first (`ItemCache.release`).
   */
  async handOff(scope: Scope): Promise<void> {
    const name = this.local.nameOf(scope);
    while (this.queued.has(name) || this.running.has(name)) {
      await (this.running.get(name) ?? this.drained());
    }
    this.local.delete(scope);
    this.absent.delete(name);
  }

  /**
   * Forgets which users the store did not hold (D992): after a membership change another machine may have written
   * them.
   */
  forgetAbsent(): void {
    this.absent.clear();
  }

  /** Waits until every queued store write has run, or `timeoutMs` passes; returns how many are still waiting. */
  async settle(timeoutMs: number): Promise<number> {
    if (this.queued.size + this.active > 0) {
      await Promise.race([this.drained(), Bun.sleep(timeoutMs)]);
    }
    return this.queued.size + this.active;
  }

  /**
   * Deletes store copies past `maxAgeMs` in buckets this process owns (`owns`: in a cluster, of this machine and this
   * child; D428's 7-day bound; a copy whose items expired sooner is refused when read, and goes then). Returns how many
   * went. Daily is enough: the bucket's lifecycle rule
   * is the backstop.
   */
  async sweepStore(now: number, owns: (bucket: number) => boolean = this.owns): Promise<number> {
    let n = 0;
    try {
      for await (const { key, modified, store } of this.store.list(this.prefix)) {
        const m = NAME.exec(key.slice(this.prefix.length));
        if (!m || !owns(parseInt(m[1]!, 16))) continue;
        if (now - modified <= this.maxAgeMs) continue;
        const name = key.slice(this.prefix.length);
        if (this.queued.has(name)) continue; // a write of ours is on its way
        this.enqueue(name, { kind: "delete", store });
        n++;
      }
    } catch {
      this.remote.failed++;
    }
    return n;
  }

  /**
   * R1b (D1071): whether this key is the one the store's users were written with. The store holds a marker object
   * (`<prefix>key-id`: the key's id, as every blob header carries it): the same id is "ok" (the marker refreshed, so
   * an age rule on the bucket never takes it), another is "foreign", unless `discard` (the operator's
   * EDEN_PERSIST_DISCARD=1), which moves the marker to this key: "discarded". The old key's blobs are then never read
   * (names come from the key) and the age sweep deletes them; a sample of them must not refuse the next start (the
   * review of R1b). With no marker yet (a store from before it) up to `sample` blobs are read: all foreign is
   * "foreign"; otherwise the marker is written. A store that fails or takes longer than `timeoutMs` is "unknown": the
   * start goes ahead (fail open).
   */
  async verifyStoreKey(
    discard: boolean,
    timeoutMs = 3_000,
    sample = 8,
  ): Promise<{ verdict: "ok" | "foreign" | "discarded" | "unknown"; sampled: number; foreign: number }> {
    const unknown = { verdict: "unknown" as const, sampled: 0, foreign: 0 };
    const check = async () => {
      const mine = this.local.keyMark;
      const marker = await this.store.get(this.prefix + KEY_MARK);
      let sampled = 0;
      let foreign = 0;
      let theirs: boolean;
      if (marker !== null) theirs = !sameBytes(marker, mine);
      else {
        for await (const { key, store } of this.store.list(this.prefix)) {
          if (sampled >= sample) break;
          if (!NAME.test(key.slice(this.prefix.length))) continue;
          const bytes = await (store ?? this.store).get(key);
          const k = bytes === null ? null : this.local.keyOf(bytes);
          if (k === null) continue;
          sampled++;
          if (k === "key") foreign++;
        }
        theirs = sampled > 0 && foreign === sampled;
      }
      if (theirs && !discard) return { verdict: "foreign" as const, sampled, foreign };
      await this.store.put(this.prefix + KEY_MARK, mine);
      return { verdict: theirs ? ("discarded" as const) : ("ok" as const), sampled, foreign };
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        check(),
        new Promise<typeof unknown>((resolve) => (timer = setTimeout(() => resolve(unknown), timeoutMs))),
      ]);
    } catch {
      return unknown;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Store writes waiting or running. */
  get backlog(): number {
    return this.queued.size + this.active;
  }

  /**
   * Which buckets this process may write to the store (D992, review): in a cluster, its own machine's as the last
   * membership said. A process that lost a bucket (a failover it was not told of in time, a request still running at
   * a release) must neither overwrite nor delete the copy its new owner relies on. Default: every bucket.
   */
  setWritable(writable: (bucket: number) => boolean): void {
    this.writable = writable;
  }

  private writable: (bucket: number) => boolean = () => true;

  private enqueue(name: string, job: Job): void {
    const m = NAME.exec(name);
    if (m && !this.writable(parseInt(m[1]!, 16))) {
      // Fenced (R1): a job of ours still queued for the name goes too. Kept, a late put would land after the new
      // owner's delete of a forgotten user and bring them back in the store.
      if (this.queued.delete(name)) this.remote.cancelled++;
      this.remote.skipped++;
      this.pump();
      return;
    }
    this.queued.set(name, job);
    this.pump();
  }

  private pump(): void {
    while (this.active < this.concurrency && this.queued.size > 0) {
      const [name, job] = this.queued.entries().next().value as [string, Job];
      // Never two jobs on one name at once: a later one waits for the running one, so the last write wins.
      if (this.running.has(name)) {
        const first = this.firstStartable();
        if (first === null) return;
        this.start(first[0], first[1]);
        continue;
      }
      this.start(name, job);
    }
    if (this.active === 0 && this.queued.size === 0) {
      const waiting = this.idle;
      this.idle = [];
      for (const w of waiting) w();
    }
  }

  private firstStartable(): [string, Job] | null {
    for (const [name, job] of this.queued) if (!this.running.has(name)) return [name, job];
    return null;
  }

  private start(name: string, job: Job): void {
    this.queued.delete(name);
    this.active++;
    const run = async () => {
      const m = NAME.exec(name);
      for (let attempt = 1; ; attempt++) {
        // Fenced before it ran or while waiting to retry (R1): the bucket's new owner decides what the store holds
        // now. A write queued behind a release past its deadline would overwrite the new owner's newer copy.
        if (m && !this.writable(parseInt(m[1]!, 16))) {
          this.remote.skipped++;
          return;
        }
        try {
          if (job.kind === "put") {
            await this.store.put(this.prefix + name, job.bytes);
            this.remote.put++;
            this.remote.bytesPut += job.bytes.byteLength;
          } else {
            await (job.store ?? this.store).delete(this.prefix + name);
            this.remote.deleted++;
          }
          return;
        } catch {
          if (attempt >= this.tries) {
            this.remote.failed++;
            return;
          }
          await Bun.sleep(100 * 2 ** attempt);
        }
      }
    };
    const p = run().finally(() => {
      this.active--;
      if (this.running.get(name) === p) this.running.delete(name);
      this.pump();
    });
    this.running.set(name, p);
  }

  private drained(): Promise<void> {
    if (this.active === 0 && this.queued.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.idle.push(resolve));
  }
}
