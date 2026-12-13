#!/usr/bin/env bun
/**
 * Starts the partner's HTTP API. `bun run dev` from the repo root. With EDEN_PROCESSES above 1 this process is the
 * router (router.ts, D163) and each of its children runs this file again as one server process (EDEN_ROUTER_CHILD).
 */
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import {
  DEFAULT_CACHE_LIMITS,
  EncryptedFrozenDisk,
  type PersistEvent,
  PersistKeyMismatch,
  SharedFrozenDisk,
  type SyncManager,
  turnGate,
} from "@eden/engine";
import { SourceMap } from "@eden/graph";
import type { Scope } from "@eden/protocol";
import { warmGate } from "@eden/redact";
import { loadConfig, observeIdleTimeoutSeconds, type ServerConfig } from "./config";
import { buildBlobStore } from "./blob-store";
import { sourcesOrExit, wireFileSourceNotices } from "./connectors";
import { buildPartner, startGatePool, tenantSpendFor, turnGateNotice } from "./build";
import { engineConfig } from "./engine-config";
import { createHandler } from "./http";
import { loopbackModelBase, modelRolesFromEnv } from "./models";
import { localBoundary, localConfig, redirectLocalConsole, stdinIsLifetimePipe, watchLocalInput } from "./local";
import { Ops, serveError } from "./ops";
import { childOwns, prunePersistDirs } from "./persist";
import { keyOf } from "./auth";

/** Logs the persistence problems counted since the last line; shutdown calls it, so the last minute's show (R1). */
let flushPersistReport: () => void = () => {};

/**
 * The sync counters once a minute, with each user's depth frontier beside them (D2338): a walk that stops moving
 * is visible in the minute it stops, not discovered days later through an answer's shallowness.
 */
function watchSyncStats(sync: SyncManager): void {
  const run = crypto.randomUUID();
  // The user key is pseudonymous in the line: the deployment's log collector ships these records off-box, and a
  // stable hash correlates a user's minutes without carrying their tenant and name along.
  const hash = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 12);
  setInterval(() => {
    const progress: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(sync.progress())) {
      const row = value as { sources?: Record<string, unknown> };
      const sources: Record<string, unknown> = {};
      for (const [id, src] of Object.entries(row.sources ?? {})) sources[hash(id)] = src;
      progress[hash(key)] = { ...row, sources };
    }
    console.log(JSON.stringify({ sync: { run, pid: process.pid, ...sync.stats, progress } }));
  }, 60_000).unref();
}

const started = performance.now();
let local = false;
const config = configOrExit();
// Lazily parsed once: the dev paid-call guard needs `semanticRecall`, and serve() builds the partner
// from the same object.
let engineOverrides: ReturnType<typeof engineConfig> | null = null;
// Local mode is zero-config by default, but an explicitly set EDEN_ENGINE_CONFIG is the owner's own
// tuning and must apply exactly as in server mode — passing it through the launch scrub (the clients'
// _MODEL_ENV) would otherwise be a no-op, measured live as tuned settings silently ignored.
// Local mode compacts ask answers by default (D2310): there is no host product to make the byte tradeoff for a
// personal deployment, and the small local models it runs are exactly whose frames the budget binds — measured
// live on a real mailbox: the same 20 chosen threads rendered 17 items compacted where whole items fit 6.
const serverEngine = () =>
  (engineOverrides ??= local && process.env.EDEN_ENGINE_CONFIG === undefined ? { compactAsk: true } : engineConfig());
// Dev mode takes requests with no key as tenant "dev": say so loudly when anything but this machine can reach it (a
// container listens on 0.0.0.0; publish its port on 127.0.0.1 for local use).
if (config.dev && !config.child && !["127.0.0.1", "localhost", "::1"].includes(config.host)) {
  console.error(`eden: EDEN_DEV=1 on ${config.host}: anyone who can reach this port is served without a key`);
}
// D858: a dev server (the quick start, the examples, smoke runs) inheriting OPENROUTER_API_KEY from a shell turned its
// model roles on and made paid calls nobody asked for. It refuses to start unless the calls are wanted. D2109: an
// EDEN_MODEL_BASE_URL off this machine can bill too; a loopback one (Ollama, LM Studio) cannot and is let through.
const paidRoles =
  Boolean(process.env.OPENROUTER_API_KEY) ||
  (process.env.EDEN_MODEL_BASE_URL !== undefined && !loopbackModelBase(process.env.EDEN_MODEL_BASE_URL)) ||
  (process.env.EDEN_EMBED_BASE_URL !== undefined &&
    serverEngine().semanticRecall !== false &&
    !loopbackModelBase(process.env.EDEN_EMBED_BASE_URL));
if (config.dev && paidRoles && process.env.EDEN_ALLOW_MODEL_ROLES !== "1") {
  console.error(
    "eden: EDEN_DEV=1 with a paid model endpoint (OPENROUTER_API_KEY, or an EDEN_MODEL_BASE_URL/" +
      "EDEN_EMBED_BASE_URL off this machine) " +
      "would make paid model calls; unset it, or set EDEN_ALLOW_MODEL_ROLES=1 to allow them (D858)",
  );
  process.exit(2);
}
// Wrapped in a call so the compiled local binary can ship `--bytecode` (top-level await forces the build off the
// bytecode cache; nothing else in the bundle needs it).
void (async () => {
  try {
    // D992: with EDEN_NODES (or EDEN_NODES_FILE) this process is the cluster router over machines, and holds no
    // users. S1-P8: with EDEN_TOP_TABLE (or _FILE) it is the edge in front of the cells instead — one or the
    // other, since an edge forwarding into itself would loop.
    // Hosted-only machinery (cluster, edge, multi-process router) is imported lazily: the local sidecar never
    // loads it, and it is the bigger half of the serving bundle.
    const spec =
      local || config.child
        ? null
        : await import("./cluster").then(({ nodesFromEnv, topTableFromEnv }) => ({
            top: topTableFromEnv(process.env),
            nodes: nodesFromEnv(process.env),
          }));
    if (spec?.top && spec.nodes) throw new Error("set EDEN_TOP_TABLE(_FILE) or EDEN_NODES(_FILE), not both");
    if (spec?.top) {
      await import("./cluster").then(({ runEdge }) => runEdge(config, spec.top!));
    } else if (spec?.nodes) {
      await import("./cluster").then(({ runCluster }) => runCluster(config, spec.nodes!));
    } else if (config.processes > 1) {
      await import("./router").then(({ runRouter }) => runRouter(config));
    } else {
      await serve(config);
    }
  } catch (e) {
    startupFailed(e, config);
  }
})();

/**
 * A configuration mistake as one line naming the setting, exit 2 (D365). Uncaught, Bun printed ten lines of
 * config.ts's source and a stack with the message buried in them, the first thing an operator saw for a short key.
 */
function configOrExit(): ServerConfig {
  try {
    if (process.env.EDEN_LOCAL === "1") redirectLocalConsole();
    const isolated = localConfig();
    if (isolated) {
      local = true;
      return isolated;
    }
    return loadConfig();
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    const home =
      code === "ENOENT" || code === "EACCES" || code === "EROFS" ? " (EDEN_HOME must be a writable directory)" : "";
    console.error(`eden: ${e instanceof Error ? e.message : String(e)}${home}`);
    process.exit(2);
  }
}

/** A startup failure after the configuration parsed (a busy port, an unwritable EDEN_HOME) as one line, exit 2. */
function startupFailed(e: unknown, config: ServerConfig): never {
  const code = (e as { code?: unknown } | null)?.code;
  const message = e instanceof Error ? e.message : String(e);
  if (code === "EADDRINUSE") {
    console.error(`eden: ${config.host}:${config.port} is in use: stop the other server, or set PORT to a free port`);
  } else if (code === "ENOENT" || code === "EACCES" || code === "EROFS") {
    const path = (e as { path?: unknown }).path;
    console.error(
      `eden: cannot start: ${message}${typeof path === "string" ? ` (${path})` : ""}: a file a setting names` +
        ` (EDEN_SOURCES_FILE, EDEN_USER_SOURCES_FILE, EDEN_ENGINE_CONFIG) is missing or unreadable, or EDEN_HOME` +
        ` (${dirname(config.sourceMapPath)}) is not writable`,
    );
  } else {
    console.error(`eden: cannot start: ${message}`);
  }
  process.exit(2);
}

async function serve(config: ServerConfig): Promise<void> {
  // One process (no router): the `.<i>` files a router's children wrote are merged back into this one before it is
  // opened, so forget reaches every row (D163). A router child skips this: the router did it before starting it.
  if (!local && !config.child) {
    try {
      await import("./router").then(({ rehomeSourceMaps }) => rehomeSourceMaps(config.sourceMapPath, 1));
    } catch (e) {
      console.error(`eden: cannot merge stranded source-map files: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(2);
    }
  }
  const engine = serverEngine();
  // D425, on by default since D991: frozen users written encrypted to the machine's directory (this child's buckets,
  // D992), read back on first use; with EDEN_PERSIST_STORE also mirrored to the store every machine reaches.
  const persist = await persistStore(config);
  // Per-user sources when EDEN_USER_SOURCES_FILE is set (D108); forget closes their connections. Before the gate
  // pool, so a bad sources file exits 2 with its message before any worker starts.
  const sources = sourcesOrExit();
  const gatePool = await startGatePool(config.gateWorkers);
  // Local mode's scrubbed env holds model settings only when the embedder passed EDEN_MODEL_* through (D2109);
  // everywhere else the usual key/base-url gate applies. Either way, no settings means no roles.
  const models = modelRolesFromEnv();
  // Held here so a shutdown can write its last outcome batch (`SourceMap.close` flushes).
  const sourceMap = new SourceMap(config.sourceMapPath);
  const child = config.child;
  // The cap every model role shares (D163): divided by N in a router child, and by the machines in a cluster (D992).
  const share = (child?.count ?? 1) * (config.cluster?.size ?? 1);
  const tenants = tenantSpendFor(models.usdPerTenantDay, share);
  const partner = buildPartner({
    tenants,
    gatePool,
    sources: sources.resolver,
    sourceMap,
    queryPlanner: config.queryPlanner,
    engine,
    compactCards: local,
    // Cards, intent and the reader on the configured model (D112; OpenRouter or EDEN_MODEL_BASE_URL, D2109);
    // with neither, the default's no-model path.
    models,
    // A router child holds 1/N of each tenant's daily model spend (D163), 1/(N x machines) in a cluster (D992).
    processes: share,
    onShadow: process.env.EDEN_TRACE === "1" ? (r) => console.log(JSON.stringify({ shadow: r })) : undefined,
    onTrace: process.env.EDEN_TRACE === "1" ? (t) => console.log(JSON.stringify(t)) : undefined,
    // Whether the agent used each injection (D293), for `bun run digest`; content-free like the traces.
    onUsage: process.env.EDEN_TRACE === "1" ? (u) => console.log(JSON.stringify({ usage: u })) : undefined,
    ...(persist ? { persist } : {}),
  });
  // The background sync's own connector calls (backfill, sweeps) are made outside any request, so no trace has them:
  // with EDEN_TRACE=1 its cumulative counters are logged once a minute, per process, for `bun run digest` (D293).
  // `run` tells processes apart where a pid cannot: a container restart is pid 1 again, and replicas share it.
  const sync = partner.sync;
  if (process.env.EDEN_TRACE === "1" && sync) watchSyncStats(sync);
  // One machine outside a cluster resumes its own list. A cluster machine's users may have moved while it was
  // down: their thaw is the router's demand, and its shutdown writes no list other nodes would race to consume.
  const standalone = !config.child && config.cluster?.key == null;
  // The turn gate fails open (D1014): unreadable weights leave the start rule alone. Said once, so a missing
  // `turn-gate.bin` in an image is seen (R1), not only measured.
  const gateNotice = turnGateNotice(partner.config.pushGate, turnGate());
  if (gateNotice) console.error(gateNotice);
  const grace = config.shutdownGraceMs ?? 10_000;
  // D992: readiness, metrics and the cluster router's membership messages, around the API.
  const ops = new Ops(partner, persist, {
    clusterKey: config.cluster?.key ?? undefined,
    child: child ?? { index: 0, count: 1 },
    releaseMs: Math.max(5_000, grace),
    // The fence's view of a request (only in a cluster): the tenant from its key, the user from its body.
    userOf: async (req) => {
      const key = keyOf(req);
      let tenantId: string | null = null;
      if (key && config.keys.has(key)) tenantId = config.keys.get(key)!;
      else if (config.dev && !key) tenantId = "dev";
      if (tenantId === null) return null;
      const { userOf } = await import("./router");
      const userId = userOf(new Uint8Array(await req.arrayBuffer()));
      return userId === "" ? null : { tenantId, userId };
    },
    // A released user's connections close, as on a forget (D108).
    onReleased: (scope) => sources.userSources?.forget(scope),
  });
  if (persist instanceof SharedFrozenDisk) {
    // Store copies past the 7-day bound, in buckets this machine and child own (the bucket's lifecycle rule is the
    // backstop): every six hours, a listing of the store's keys.
    setInterval(() => void persist.sweepStore(Date.now(), ops.ownsInStore), 6 * 3_600_000).unref();
  }
  wireFileSourceNotices(sources, partner);
  const handler = ops.wrap(createHandler(partner, config, sources.userSources, tenants));
  const fetch = local ? localBoundary(handler, () => server.port!, config.keys.keys().next().value!) : handler;
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port: config.port,
    hostname: config.host,
    // D100: Bun's default is 128 MB; the handler's content-length check cannot see chunked bodies, this cap can.
    maxRequestBodySize: config.maxBodyBytes,
    // Bun's 10 s idle default would cut an observe held for a slow lookup (D2213): the operator's window plus
    // slack, never below the default's coverage of the unconfigured 5 s cap.
    idleTimeout: observeIdleTimeoutSeconds(),
    fetch,
    // `Ops.wrap` answers a throw itself; this is the backstop for anything Bun raises around it (never a 500, R1).
    error: serveError,
  });
  // Stop on SIGTERM/SIGINT with the source map's last outcome batch written. Without a handler a container's PID 1
  // ignores SIGTERM (`docker stop` waited 10 s, then SIGKILL), and a router child died by the signal, batch unwritten.
  // Installed before the listening line: whoever waits for that line may signal at once.
  // D992: a drain, in the grace's budget (`EDEN_SHUTDOWN_GRACE_MS`, the router kills a child past it): /readyz turns
  // 503, in-flight requests finish (40%), live users are written (30%), store writes settle (the rest).
  let stopping = false;
  // D2334: users of the startup's resume list whose thaw has not yet begun — a shutdown mid-resume writes them
  // back into the list, or the next start would skip them though their snapshots are still on disk.
  let resuming: Scope[] = [];
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    ops.draining = true;
    // A router child's router drains for it; one process behind Caddy or a load balancer waits for them to look.
    if (!config.child && (config.drainDelayMs ?? 0) > 0) await Bun.sleep(config.drainDelayMs!);
    partner.stopSync();
    await Promise.race([server.stop(false), Bun.sleep(grace * 0.4)]);
    void server.stop(true);
    // D425: users still live are written as frozen ones (the rest re-sync).
    if (persist) {
      const t0 = performance.now();
      const n = partner.persistLive(grace * 0.3);
      // Only when it wrote something: a router's failed start stops its children, whose lines would bury the cause.
      if (n > 0)
        console.error(`eden: persisted ${n} live users at shutdown in ${Math.round(performance.now() - t0)} ms`);
      // D2334: the scopes on disk as one encrypted list, so the next single process knows whom to thaw — the blobs'
      // keyed names reveal no id, and their ciphertexts open only for the scope they bind. Users still queued for
      // the startup's resume join the held ones: their thaw never began, so the memory does not hold them. (One who
      // demanded in meanwhile is listed twice; a second thaw of a live user is a no-op.)
      if (standalone && (persist instanceof EncryptedFrozenDisk || persist instanceof SharedFrozenDisk))
        persist.writeScopes([...partner.heldScopes(), ...resuming]);
      if (persist instanceof SharedFrozenDisk) {
        const left = await persist.settle(Math.max(250, grace * 0.3 - 250));
        if (left > 0) console.error(`eden: ${left} store writes unfinished at shutdown: those users re-sync`);
      }
    }
    flushPersistReport();
    try {
      sourceMap.close();
    } catch (e) {
      console.error(`eden: source map not closed cleanly: ${e instanceof Error ? e.message : String(e)}`);
    }
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  // A closed terminal (or a supervisor that sends it) would otherwise kill the process with its batches unwritten.
  process.on("SIGHUP", shutdown);
  if (local && !config.detached && stdinIsLifetimePipe()) void watchLocalInput(shutdown);
  const startupMs = Math.round(performance.now() - started);
  const keys = Object.keys(engine);
  console.log(
    `eden partner listening on http://${server.hostname}:${server.port}${config.dev ? " (dev, no auth)" : ""}` +
      ` (startup ${startupMs} ms; model roles ${process.env.OPENROUTER_API_KEY ? "on" : "off (no OPENROUTER_API_KEY)"}` +
      `; sources ${sources.shared} shared${sources.userSources ? " + per user (EDEN_USER_SOURCES_FILE)" : ""}` +
      `${keys.length > 0 ? `; engine settings: ${keys.join(", ")}` : ""}` +
      (persist
        ? `; frozen users persisted, encrypted (${persist.count} on disk, cap ${mb(config.persist!.maxBytes)} MB` +
          `${persist instanceof SharedFrozenDisk ? `, mirrored to s3://${config.persist!.store!.buckets.join(",")}` : ""}, D991)`
        : "; frozen users NOT persisted (EDEN_PERSIST=off or dev mode): a restart re-reads every user's sources") +
      (child
        ? `; router child ${child.index} of ${child.count}, per-tenant caps divided by ${child.count}:` +
          ` ${Number.isFinite(models.usdPerTenantDay) ? `$${round(models.usdPerTenantDay / child.count)}` : "uncapped (free endpoint)"}/day,` +
          ` ${round(config.tenantRatePerSec)} rps, burst ${round(config.tenantBurst)}`
        : "") +
      ")",
  );
  // D2334: a single process that froze its users at the last shutdown thaws them again now, so the background
  // sync resumes where it was instead of waiting for each user's next demand — a copy deepens while its user is
  // away, which is most of the day. After the port is bound: a start that never serves keeps every blob, so the
  // next start can still thaw them. One user a breath apart, so a returning user's own thaw queues behind at
  // most one restore, not the whole list. (A cluster machine's users may have moved while it was down; thawing is
  // the router's demand as before.) Fails open: a missing or unreadable list is no users, and a thaw is a read
  // that simply finds nothing for a user whose blob never wrote.
  if (standalone && (persist instanceof EncryptedFrozenDisk || persist instanceof SharedFrozenDisk)) {
    const resume = persist.readScopes();
    if (resume.length > 0) {
      console.error(`eden: resuming ${resume.length} persisted users at startup (D2334)`);
      resuming = [...resume];
      void (async () => {
        while (resuming.length > 0) {
          void partner.ready(resuming[0]!)?.catch(() => {});
          resuming.shift();
          await Bun.sleep(200);
        }
      })();
    }
  }
  if (local && !stopping) process.stdout.write(`EDEN_LOCAL_READY ${server.port}\n`);
  if (child) {
    // The router waits for this port before it routes here; the IPC channel exists only when the router spawned us.
    process.send?.({ edenListening: server.port });
    // The router is gone (killed, crashed): nothing can reach this child any more, so it must not outlive it.
    process.on("disconnect", shutdown);
  }
  // The secret gate compiles its ~230 rules on first use; warming it on a timer keeps that ~35 ms compile off the
  // readiness path (the listening line, EDEN_LOCAL_READY, a router child's port report) while still landing before
  // a request can — one that arrives inside the compile just queues behind it once (D1969's local-mode shape).
  if (!stopping) setTimeout(warmGate, 0).unref();
}

/**
 * The encrypted store of frozen users (D425), or null when not configured. One process with no router deletes the
 * directories a router's children wrote first (their users re-sync). Problems are reported by reason and count only,
 * a line a minute at most, never a name, id or the key.
 */
async function persistStore(config: ServerConfig): Promise<EncryptedFrozenDisk | SharedFrozenDisk | null> {
  const p = config.persist;
  if (!p) return null;
  const child = config.child ?? { index: 0, count: 1 };
  // The layout before D992 (a directory per process); a router does this before starting its children.
  if (!config.child) prunePersistDirs(p.dir);
  const counts = new Map<string, number>();
  const report = (e: PersistEvent) => {
    const k = `${e.kind} (${e.reason})`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  };
  const flush = () => {
    if (counts.size === 0) return;
    const parts = [...counts].map(([k, n]) => `${n} ${k}`);
    counts.clear();
    console.error(`eden: frozen users on disk: ${parts.join(", ")}; those users re-sync (D425)`);
  };
  const options = {
    dir: p.dir,
    key: p.key.bytes(),
    maxBytes: p.maxBytes,
    // The cap on a file's own expiry (its newest item's, D428): the cache's longest time to live (synced, 7 days).
    maxAgeMs: DEFAULT_CACHE_LIMITS.syncTtlMs,
    report,
    // D992: one directory per machine; this child reads only the buckets it serves.
    owns: childOwns(child.index, child.count),
    // D1071: a key that opens none of the users on disk stops the start, unless the operator asked to discard them.
    refuseForeignKey: !p.discard,
  };
  // A mistyped key on an upgrade would otherwise delete every persisted user (R1's smoke): exit 2, nothing deleted.
  const refused = (what: string) =>
    new Error(
      `EDEN_PERSIST_KEY ${what} (a mistyped or changed key?): set the key they were written with, or ` +
        "EDEN_PERSIST_DISCARD=1 to discard them and start (D1071)",
    );
  let store: EncryptedFrozenDisk | SharedFrozenDisk;
  try {
    store = makeStore();
  } catch (e) {
    if (e instanceof PersistKeyMismatch) throw refused(`opens none of the ${e.foreign} persisted users in ${p.dir}`);
    throw e;
  }
  if (store instanceof SharedFrozenDisk) {
    // In a cluster the local files were emptied (the store is the copy of record): the store's key marker decides,
    // or a sample of its blobs before there is one (D1071). A store that fails or hangs does not block the start.
    const { verdict, sampled, foreign } = await store.verifyStoreKey(p.discard === true);
    if (verdict === "foreign") {
      throw refused(
        sampled > 0
          ? `opens none of the ${foreign} persisted users sampled from the store`
          : "is not the key the store's persisted users were written with (its key marker)",
      );
    }
    if (verdict === "discarded") {
      console.error(
        "eden: EDEN_PERSIST_DISCARD=1: the store's users were written with another key; they are no longer read and " +
          "go with the store's 7-day age sweep (D1071)",
      );
    }
    if (verdict === "unknown") console.error("eden: the store did not answer the key check in time; starting (D1071)");
  }
  const byKey = counts.get("discarded (key)") ?? 0;
  if (byKey > 0) {
    console.error(
      `eden: ${p.discard ? "EDEN_PERSIST_DISCARD=1: " : ""}discarded ${byKey} persisted users written with ` +
        "another key; they re-sync from their sources (D1071)",
    );
  }
  flush();
  setInterval(flush, 60_000).unref();
  flushPersistReport = flush;
  return store;

  function makeStore(): EncryptedFrozenDisk | SharedFrozenDisk {
    if (!p!.store) return new EncryptedFrozenDisk(options);
    const cfg = p!.store;
    // In a cluster the store is the copy of record: local files left from before this start may be older than what
    // another machine wrote since, so this child's are deleted first (D992). Several buckets shard the store by the
    // user's bucket (S1-P4): one bucket's request-rate bound is not the fleet's.
    const store = buildBlobStore(cfg);
    return new SharedFrozenDisk({ ...options, startEmpty: true, store, prefix: cfg.prefix });
  }
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

function mb(bytes: number): number {
  return Math.round(bytes / 1_048_576);
}
