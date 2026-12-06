/**
 * The object store behind `SharedFrozenDisk` (D992), on Bun's built-in S3 client: no new dependency. Any
 * S3-compatible service works: Cloudflare R2 (`EDEN_S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com`, region
 * "auto"), Hetzner or OVH object storage, AWS S3, MinIO. The bytes it holds are the persistence files, already
 * encrypted under the operator's key (D425): the store never sees content or ids.
 *
 *   EDEN_PERSIST_STORE        s3://<bucket>/<prefix>   (prefix optional, default "frozen/"); several
 *                             comma-separated URLs shard the store over that many buckets (S1-P4), a
 *                             user's shard picked by their bucket — every URL's prefix must be the same
 *   EDEN_S3_ENDPOINT          the service's endpoint URL (unset: AWS for the region)
 *   EDEN_S3_REGION            default "auto"
 *   EDEN_S3_ACCESS_KEY_ID, EDEN_S3_SECRET_ACCESS_KEY   credentials scoped to that bucket (never logged)
 */
import { S3Client } from "bun";
import { type BlobStore, ShardedBlobStore } from "@eden/engine";

export interface StoreConfig {
  /** One bucket per shard (S1-P4); one for the unsharded store. */
  buckets: string[];
  /** The same for every shard: a key's shard is its bucket, the name under the prefix unchanged. */
  prefix: string;
  endpoint?: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/** One bucket's worth of `StoreConfig`, as `S3BlobStore` needs it. */
export interface BucketConfig {
  bucket: string;
  endpoint?: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/** The store over `cfg`'s one bucket, or sharded over them when several are configured. */
export function buildBlobStore(cfg: StoreConfig): BlobStore {
  const stores = cfg.buckets.map((bucket) => new S3BlobStore({ ...cfg, bucket }));
  return stores.length === 1 ? stores[0]! : new ShardedBlobStore(stores, cfg.prefix);
}

/** Reads EDEN_PERSIST_STORE and its credentials; null when unset. Messages never contain a credential. */
export function storeConfig(env: NodeJS.ProcessEnv): StoreConfig | null {
  const url = env.EDEN_PERSIST_STORE ?? "";
  if (url === "") return null;
  const buckets: string[] = [];
  let prefix: string | undefined;
  for (const part of url.split(",")) {
    const m = /^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])(?:\/(.*))?$/.exec(part.trim());
    if (!m) {
      throw new Error(
        "EDEN_PERSIST_STORE must be s3://<bucket>/<prefix>[,s3://<bucket>/<prefix>...], " +
          "e.g. s3://eden-frozen/frozen/",
      );
    }
    let p = m[2] ?? "frozen/";
    if (p !== "" && !p.endsWith("/")) p += "/";
    if (prefix === undefined) prefix = p;
    else if (p !== prefix) {
      throw new Error("EDEN_PERSIST_STORE's shards must share one prefix (a shard is picked by bucket)");
    }
    buckets.push(m[1]!);
  }
  const accessKeyId = env.EDEN_S3_ACCESS_KEY_ID ?? "";
  const secretAccessKey = env.EDEN_S3_SECRET_ACCESS_KEY ?? "";
  if (accessKeyId === "" || secretAccessKey === "") {
    throw new Error("EDEN_PERSIST_STORE needs EDEN_S3_ACCESS_KEY_ID and EDEN_S3_SECRET_ACCESS_KEY");
  }
  const endpoint = env.EDEN_S3_ENDPOINT || undefined;
  if (endpoint !== undefined && !/^https?:\/\/[^\s/]+/.test(endpoint)) {
    throw new Error("EDEN_S3_ENDPOINT must be an http(s) URL");
  }
  return {
    buckets,
    prefix: prefix!,
    endpoint,
    region: env.EDEN_S3_REGION || "auto",
    accessKeyId,
    secretAccessKey,
  };
}

/** True for the client's "no such object" (a 404), which `get` answers as null rather than a failure. */
function missing(e: unknown): boolean {
  const x = e as { code?: string; name?: string; message?: string } | null;
  return (
    x?.code === "NoSuchKey" ||
    x?.code === "ERR_S3_MISSING_OBJECT" ||
    x?.name === "NoSuchKey" ||
    /NoSuchKey|404|not found/i.test(x?.message ?? "")
  );
}

export class S3BlobStore implements BlobStore {
  private readonly client: S3Client;

  constructor(c: BucketConfig) {
    this.client = new S3Client({
      bucket: c.bucket,
      endpoint: c.endpoint,
      region: c.region,
      accessKeyId: c.accessKeyId,
      secretAccessKey: c.secretAccessKey,
    });
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    await this.client.write(key, bytes, { type: "application/octet-stream" });
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      return await this.client.file(key).bytes();
    } catch (e) {
      if (missing(e)) return null;
      throw e;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.client.delete(key);
    } catch (e) {
      if (!missing(e)) throw e;
    }
  }

  async *list(prefix: string): AsyncIterable<{ key: string; modified: number }> {
    let token: string | undefined;
    for (;;) {
      const page = await this.client.list({ prefix, maxKeys: 1_000, continuationToken: token });
      for (const o of page.contents ?? []) {
        const modified = o.lastModified ? Date.parse(o.lastModified) : 0;
        yield { key: o.key, modified: Number.isFinite(modified) ? modified : 0 };
      }
      if (!page.isTruncated || !page.nextContinuationToken) return;
      token = page.nextContinuationToken;
    }
  }
}
