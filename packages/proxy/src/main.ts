#!/usr/bin/env bun
/**
 * `bun run proxy`: Eden as a proxy in front of the agent's model: OpenAI-compatible chat completions (D280) and
 * Anthropic's Messages API (D653). Point the agent's `base_url` at `http://127.0.0.1:8791/v1` (an Anthropic SDK:
 * `http://127.0.0.1:8791`) and send `x-eden-user-id` (or the body's `user`, or `metadata.user_id`):
 *
 *   EDEN_PROXY_UPSTREAM  the model's base URL with its version path, required (https://api.openai.com/v1,
 *                        https://openrouter.ai/api/v1, https://api.anthropic.com/v1, a local server)
 *   EDEN_URL             Eden's HTTP API, default http://127.0.0.1:8790; EDEN_API_KEY its tenant key
 *   PROXY_PORT, PROXY_HOST  default 8791 on 127.0.0.1
 *   EDEN_PROXY_KEY       a secret callers send as x-eden-proxy-key; required unless PROXY_HOST is loopback
 *   EDEN_REASONING_EFFORT=low|medium|high  inject a reasoning_effort into chat bodies that name none (D2215)
 *   EDEN_PROXY_WAIT_MS=n  let a user message's observe wait up to n ms for Eden's lookup (D2213; unset keeps
 *                                the client's 3,000 ms default). A spawned local Eden inherits it as its cap.
 *   EDEN_PROXY_KEEP_PACKETS=0  insert only the current turn's packets (D336's default keeps earlier ones in place)
 *   EDEN_PROXY_SHADOW=1  report to Eden but inject nothing; one JSON line per request Eden would have changed
 *   EDEN_PROXY_CONTEXT_TOKENS=n  compile bulky old tool text past an estimated n-token prompt (D2194;
 *                                default 16000 — aged bulk compacts to head/tail/salient-lines with explicit
 *                                omission markers, so the model knows it can re-read; 0 disables)
 *   EDEN_PROXY_TOOLFILTER=0  disable the tiny compressor for large read-tool results (on by default)
 *   EDEN_PROXY_TOOLFILTER_ENVELOPE_REFS=0  keep repeated untrusted-result instructions verbatim (they
 *                                          collapse to hash-anchored references by default)
 */
import { EdenClient, redactUrls } from "@eden/client";
import { edenHome } from "@eden/protocol";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createProxy } from "./proxy";
import filterFile from "./toolfilter.bin" with { type: "file" };
import { loadToolFilter } from "./toolfilter";

/** Boot the proxy from its environment settings. Shared by `bun run proxy` in the repo and the compiled
 * `eden-local proxy` subcommand, so a release user needs nothing installed but the one binary. */
/** Whether this proxy runs inside the compiled `eden-local` binary: only it can spawn `serve` as a subcommand. */
function compiledEdenLocal(): boolean {
  return !/^(bun|node)(\.exe)?$/.test(process.execPath.split(/[\\/]/).pop() ?? "");
}

/** When no Eden answers at the proxy's target URL, boot one as a child whose lifetime is the proxy's own: the
 * pipe the proxy holds open is the runtime's ownership channel, so the runtime shuts down when the proxy exits.
 * One command — `eden-local proxy` — then runs the whole zero-code stack. Opt out with EDEN_PROXY_SERVE=0. */
/** The credential the proxy may trust beyond EDEN_API_KEY: exactly the token it started its own child runtime
 * with. Anything else — a keyless dev server, a remote EDEN_URL — must never be sent the local token. */
async function ensureLocalEden(edenUrl: string, token: string): Promise<string | null | "foreign"> {
  if ((process.env.EDEN_PROXY_SERVE ?? "1") === "0") return null;
  if (!compiledEdenLocal()) return null;
  const target = new URL(edenUrl);
  if (!["127.0.0.1", "localhost", "::1"].includes(target.hostname.replace(/^\[|\]$/g, ""))) return null;
  // Reachable means an Eden-shaped liveness answer, not just any listener: another service squatting the port
  // must neither be fed the persisted token nor mistaken for the runtime.
  const probe = await fetch(`${edenUrl}/healthz`, { signal: AbortSignal.timeout(3_000) }).then(
    async (r) => {
      if (!r.ok) return "down";
      try {
        const body = (await r.json()) as { ok?: unknown };
        return typeof body?.ok === "boolean" ? "eden" : "foreign";
      } catch {
        return "foreign";
      }
    },
    () => "down",
  );
  if (probe === "eden") return null;
  if (probe === "foreign") {
    console.error(
      `eden proxy: something that is not Eden answers at ${new URL(edenUrl).origin}; not sending it credentials — ` +
        "requests go upstream without context. Stop that service or move Eden with EDEN_URL.",
    );
    return "foreign";
  }
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) {
    console.error(
      "eden proxy: no Eden at " +
        redactUrls(edenUrl) +
        " and no token to start one (set EDEN_LOCAL_TOKEN, 32+ URL-safe characters)",
    );
    return null;
  }
  if (target.hostname.replace(/^\[|\]$/g, "") === "::1") {
    // The runtime binds 127.0.0.1, so a child started for an IPv6 target would answer nowhere the proxy looks:
    // say so once rather than report a start that cannot serve. EDEN_URL=http://127.0.0.1:8790 is the fix.
    // The probe above still ran: a foreign listener here is named and never trusted, IPv6 or not.
    console.error("eden proxy: an IPv6 EDEN_URL cannot be auto-started (the runtime binds 127.0.0.1); use 127.0.0.1");
    return null;
  }
  const port = /^(\d+)$/.test(target.port) ? target.port : "8790";
  const child = Bun.spawn([process.execPath, "serve"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      EDEN_LOCAL: "1",
      EDEN_LOCAL_TOKEN: token,
      EDEN_LOCAL_PORT: port,
      // The child's lifetime is the proxy's pipe, whatever a wrapping environment asked for.
      EDEN_LOCAL_DETACHED: "",
    },
  });
  const errors = new Response(child.stderr as ReadableStream<Uint8Array>).text();
  // Only the readiness line: the runtime's stdout stays open for its lifetime, so reading it whole never ends.
  const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
  const first = await Promise.race([
    reader.read().then((r) => new TextDecoder().decode(r.value ?? new Uint8Array())),
    child.exited.then(() => ""),
    Bun.sleep(20000).then(() => ""),
  ]);
  // Keep draining with the same reader: a full pipe would block the runtime, and a locked stream cannot be re-wrapped.
  void (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
      }
    } catch {
      /* The runtime's output is diagnostic only. */
    } finally {
      reader.releaseLock();
    }
  })();
  if (!first.startsWith("EDEN_LOCAL_READY")) {
    // Kill before reading stderr: the dead child's end-of-file is what completes the read, never the live one's.
    child.kill();
    console.error(
      `eden proxy: eden-local serve did not start (${(await errors).trim().split("\n")[0] ?? "unknown"}); requests go upstream without context`,
    );
    return null;
  }
  console.error(`eden proxy: started eden-local serve on ${redactUrls(edenUrl)}; it stops when this proxy exits`);
  return token;
}

export function runProxy(): void {
  // EDEN_PROXY_UPSTREAM wins; `eden-local setup` writes the detected endpoint to <home>/config.json so the
  // zero-environment path is just `eden-local proxy`.
  let upstream = process.env.EDEN_PROXY_UPSTREAM;
  if (!upstream) {
    try {
      const home = process.env.EDEN_HOME ?? edenHome();
      upstream =
        String((JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { upstream?: string }).upstream ?? "") ||
        undefined;
    } catch {
      /* No config file: the error below names the environment variable. */
    }
  }
  if (!upstream || !/^https?:\/\//.test(upstream)) {
    console.error("eden proxy: set EDEN_PROXY_UPSTREAM to the model's base URL (https://api.openai.com/v1)");
    process.exit(2);
  }
  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(upstream);
  } catch {
    console.error(`eden proxy: EDEN_PROXY_UPSTREAM is not a URL: ${redactUrls(upstream)}`);
    process.exit(2);
  }
  // A base URL with no path is almost always a missing version (`…/v1`): the upstream would get `/chat/completions` and
  // answer 404 at the agent's first call, far from this setting (D365).
  if (upstreamUrl.pathname.replace(/\/$/, "") === "") {
    console.error(
      `eden proxy: EDEN_PROXY_UPSTREAM=${upstreamUrl.origin} has no path; most providers need their version` +
        ` path (https://api.openai.com/v1, https://openrouter.ai/api/v1). Continuing as given.`,
    );
  }
  const edenUrl = process.env.EDEN_URL || "http://127.0.0.1:8790";
  // For log lines only: a credential or token in either URL never reaches the console (D365).
  const shownEden = redactUrls(edenUrl);
  const host = process.env.PROXY_HOST || "127.0.0.1";
  const proxyKey = process.env.EDEN_PROXY_KEY || undefined;
  const toolFilterEnv = (process.env.EDEN_PROXY_TOOLFILTER ?? "").trim().toLowerCase();
  const wantsToolFilter = !["0", "false", "off"].includes(toolFilterEnv);
  const toolFilter = wantsToolFilter ? loadToolFilter(filterFile) : undefined;
  const toolFilterMinBytes = Number(process.env.EDEN_PROXY_TOOLFILTER_MIN_BYTES ?? "400");
  // On unless explicitly disabled: repetitions collapse to hash-anchored references while the full
  // instructions always survive once per request context and the untrusted boundary tags are untouched.
  const envelopeRefsEnv = (process.env.EDEN_PROXY_TOOLFILTER_ENVELOPE_REFS ?? "").trim().toLowerCase();
  const toolFilterEnvelopeRefs = !["0", "false", "off"].includes(envelopeRefsEnv);
  if (!Number.isFinite(toolFilterMinBytes) || toolFilterMinBytes < 0) {
    console.error("eden proxy: EDEN_PROXY_TOOLFILTER_MIN_BYTES is not a non-negative number; using 400");
  }
  if (wantsToolFilter && !toolFilter)
    console.error("eden proxy: toolfilter.bin could not be loaded; read results pass unchanged");
  // `speculate` (D1273) is on unless this says off; any other value is named, so a misspelt "off" is not silently on.
  const speculateEnv = (process.env.EDEN_PROXY_SPECULATE ?? "").trim().toLowerCase();
  const SPECULATE_OFF = ["0", "false", "off"].includes(speculateEnv);
  if (speculateEnv && !SPECULATE_OFF && !["1", "true", "on"].includes(speculateEnv)) {
    console.error(`eden proxy: EDEN_PROXY_SPECULATE=${speculateEnv} is not 0/1 (or off/on): speculate stays on`);
  }
  const proxyWaitMs = Number(process.env.EDEN_PROXY_WAIT_MS ?? "0");
  if (process.env.EDEN_PROXY_WAIT_MS && (!Number.isFinite(proxyWaitMs) || proxyWaitMs < 0)) {
    console.error("eden proxy: EDEN_PROXY_WAIT_MS is not a non-negative number; the client's 3 s default stands");
  }
  const contextTokens = Number(process.env.EDEN_PROXY_CONTEXT_TOKENS ?? "16000");
  if (process.env.EDEN_PROXY_CONTEXT_TOKENS && (!Number.isFinite(contextTokens) || contextTokens < 0)) {
    console.error("eden proxy: EDEN_PROXY_CONTEXT_TOKENS is not a non-negative number; context compilation stays off");
  }
  // The proxy holds the tenant's Eden key and serves whichever user a caller names: beyond this machine, only callers
  // with the proxy's own key may (D9).
  if (!["127.0.0.1", "localhost", "::1"].includes(host) && (proxyKey?.length ?? 0) < 16) {
    console.error(`eden proxy: PROXY_HOST=${host} needs EDEN_PROXY_KEY (16+ characters) sent as x-eden-proxy-key`);
    process.exit(2);
  }
  // EDEN_API_KEY is the only credential sent to an Eden the proxy did not start itself: EDEN_LOCAL_TOKEN is
  // the local runtime's own secret and must never reach a remote endpoint or a keyless dev server it would fail
  // against. The spawn token is the explicit key when present so the pair always matches.
  const explicitKey = process.env.EDEN_API_KEY || "";
  // The local runtime's persisted credential: only ever sent to a loopback Eden, never a remote one.
  let localKey = process.env.EDEN_LOCAL_TOKEN || "";
  if (!localKey) {
    try {
      const home = process.env.EDEN_HOME ?? edenHome();
      localKey = readFileSync(join(home, "token"), "utf8").trim();
    } catch {
      /* No persisted token. */
    }
  }
  // WHATWG keeps the brackets on an IPv6 host ("[::1]"), so they come off before the loopback test.
  const edenHost = new URL(edenUrl).hostname.replace(/^\[|\]$/g, "");
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(edenHost);
  void ensureLocalEden(edenUrl, explicitKey || localKey).then((spawnedKey) => {
    // A foreign squatter is never sent the persisted token; an explicit EDEN_API_KEY is the operator's own call.
    // The "foreign" sentinel is a marker, never a credential.
    const spawned = spawnedKey === "foreign" ? null : spawnedKey;
    const edenKey = explicitKey || spawned || (loopback && spawnedKey !== "foreign" ? localKey : "");
    const server = Bun.serve({
      port: Number(process.env.PROXY_PORT || 8791),
      hostname: host,
      // Model calls take seconds to minutes; Bun's 10 s idle default would cut a slow stream.
      idleTimeout: 255,
      // A chat body can carry images, so the cap is wide, but explicit: Bun's 128 MB default parsed and hashed whole.
      maxRequestBodySize: Number(process.env.EDEN_PROXY_MAX_BODY_BYTES || 64 * 1024 * 1024),
      fetch: createProxy({
        upstream,
        edenUrl,
        // D2186: the compiled eden-local proxy serves one person's machine — a request naming no user is that
        // person's, and dropping its context for a missing header was the zero-code path's quietest failure.
        // The dev proxy keeps the strict shape, so integrators test what they deploy. Only the personal shape
        // counts: a network listener can be shared — an unnamed chat is then a stranger's, and answering it with
        // the machine owner's profile would hand them the owner's notes — and a foreign or remote Eden is never
        // fed unnamed events it would not already be trusted with.
        ...(compiledEdenLocal() &&
        loopback &&
        spawnedKey !== "foreign" &&
        ["127.0.0.1", "localhost", "::1"].includes(host)
          ? { defaultUser: "local" }
          : {}),
        ...(edenKey ? { edenApiKey: edenKey } : {}),
        ...(proxyKey ? { proxyKey } : {}),
        // How long a user message's observe may wait for Eden's lookup before the request goes upstream with
        // what is in hand (D2213): on-device model runtimes answer a push check in tens of seconds, and the
        // client's 3 s default was measured to expire before any check can fire. Operators who want the judged
        // path on-device raise it here; everyone else keeps a fast first token.
        ...(Number.isFinite(proxyWaitMs) && proxyWaitMs > 0 ? { waitMs: proxyWaitMs } : {}),
        ...(process.env.EDEN_PROXY_KEEP_PACKETS === "0" ? { keepPackets: false } : {}),
        ...(contextTokens > 0 ? { context: { budgetTokens: contextTokens } } : {}),
        // Opt-in lossy schema pruning (R2): EDEN_PROXY_SCHEMA_PRUNE_TURNS sets the user-turn depth after which
        // never-called, never-named function tools drop out of the request. Absent or 0 means never prune.
        ...(Number(process.env.EDEN_PROXY_SCHEMA_PRUNE_TURNS ?? "0") > 0
          ? { schemaPruneTurns: Number(process.env.EDEN_PROXY_SCHEMA_PRUNE_TURNS) }
          : {}),
        // Trial (D851): Eden's ask_context offered to the model and answered in the proxy.
        ...(process.env.EDEN_PROXY_ASK === "1" ? { askTool: true } : {}),
        // R1: compress large read-tool results with the tiny selector before the model sees them.
        ...(toolFilter ? { toolFilter } : {}),
        ...(Number.isFinite(toolFilterMinBytes) && toolFilterMinBytes >= 0 ? { toolFilterMinBytes } : {}),
        toolFilterEnvelopeRefs,
        ...(process.env.EDEN_PROXY_TOOLFILTER_STATS === "1"
          ? { onToolFilter: (r) => console.log(JSON.stringify({ toolFilter: true, ...r })) }
          : {}),
        // F10 (D1273, on by default; `EDEN_PROXY_SPECULATE=0`, `false` or `off` turns it off): send the turn upstream
        // during Eden's wait and keep the answer when Eden adds nothing new.
        ...(SPECULATE_OFF ? { speculate: false } : {}),
        // Reasoning-effort injection (D2215): a small runtime's unbounded thinking was measured to starve the
        // answer itself. Opt-in; the caller's own reasoning_effort always wins.
        ...(process.env.EDEN_REASONING_EFFORT ? { reasoningEffort: process.env.EDEN_REASONING_EFFORT } : {}),
        ...(process.env.EDEN_DISABLE_THINKING && process.env.EDEN_DISABLE_THINKING !== "0"
          ? { disableThinking: true }
          : {}),
        ...(process.env.EDEN_PROXY_SHADOW === "1"
          ? { shadow: true, onShadow: (r) => console.log(JSON.stringify({ shadow: true, ...r })) }
          : {}),
        // One line per swallowed error: route and status, never a request, a key or message text.
        onError: (e) => console.error(`eden proxy: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)),
      }),
    });
    console.log(
      `eden proxy on http://${server.hostname}:${server.port}/v1 -> ${redactUrls(upstream)} (Eden at ${shownEden})` +
        (process.env.EDEN_PROXY_SHADOW === "1" ? " in shadow mode: nothing is injected" : ""),
    );
    // One probe of Eden at startup, so a server that is down or a key it refuses shows here once, not as a line
    // per request (D365). The proxy runs either way: it fails open, and Eden may start later.
    void new EdenClient({
      baseUrl: edenUrl,
      ...(edenKey ? { apiKey: edenKey } : {}),
      userId: "proxy-startup",
      sessionId: "probe",
      // The probe's error is printed below with the proxy's own wording; the client's default would print it twice.
      onError: null,
    })
      // Seconds, not the client's 800 ms: a server still warming up (its gate, a router's children) is not "unusable".
      .health({ timeoutMs: 5_000 })
      .then((h) => {
        let keySource = "a key-less request (dev)";
        if (process.env.EDEN_API_KEY) keySource = "EDEN_API_KEY";
        else if (edenKey) keySource = "the local token";
        console.error(
          h.ok
            ? `eden proxy: Eden at ${shownEden} accepted ${keySource}`
            : `eden proxy: Eden not usable yet (${h.error}); requests go upstream without context until it is` +
                (process.env.EDEN_API_KEY ? "" : " (set EDEN_API_KEY if the server has EDEN_API_KEYS)"),
        );
      });
  });
}

if (import.meta.main) runProxy();
