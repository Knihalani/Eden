/**
 * `eden-local setup`: the whole personal install in one command — a generated token persisted in the home,
 * the file-source configuration for the paths given, and the model endpoint detected and written to
 * `config.json`, so `eden-local proxy` needs no environment at all. Idempotent: existing pieces are kept.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { edenHome } from "@eden/protocol";
import { runLocalInit } from "./local-init";

const usage = "usage: eden-local setup [--home DIR] [file-or-directory-or-glob …]";

/** Well-known local model endpoints, probed in order. */
const UPSTREAM_CANDIDATES: { url: string; probe: string; name: string; shape: (body: unknown) => boolean }[] = [
  {
    url: "http://localhost:11434/v1",
    probe: "http://localhost:11434/api/tags",
    name: "Ollama",
    shape: (body) => Array.isArray((body as { models?: unknown })?.models),
  },
  {
    url: "http://localhost:1234/v1",
    probe: "http://localhost:1234/v1/models",
    name: "LM Studio",
    shape: (body) => Array.isArray((body as { data?: unknown })?.data),
  },
];

/** "yes" is a shaped answer only this service gives; "maybe" an authentication challenge, because the proxy
 * forwards the agent's own model credentials; anything else is another service holding the port. */
async function probe(url: string, shape: (body: unknown) => boolean): Promise<"yes" | "maybe" | "no"> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1_500) });
    if (res.ok) {
      try {
        return shape(await res.json()) ? "yes" : "no";
      } catch {
        return "no";
      }
    }
    return res.status === 401 || res.status === 403 ? "maybe" : "no";
  } catch {
    return "no";
  }
}

export async function runLocalSetup(args: string[], env = process.env): Promise<number> {
  let home: string | undefined;
  const paths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--home") {
      const value = args[++i];
      if (!value || value.startsWith("--")) {
        console.error(`eden-local setup: --home needs a directory\n${usage}`);
        return 2;
      }
      home = value;
    } else if (a.startsWith("--")) {
      console.error(usage);
      return 2;
    } else paths.push(a);
  }
  const dir = home ?? env.EDEN_HOME ?? edenHome();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const steps: string[] = [];

  // The token is generated once and reused: rerunning setup never rotates a credential running servers use.
  const tokenPath = join(dir, "token");
  if (existsSync(tokenPath) && /^[A-Za-z0-9_-]{32,256}$/.test(readFileSync(tokenPath, "utf8").trim())) {
    steps.push("token: kept the existing one");
  } else {
    const tmp = `${tokenPath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${randomBytes(24).toString("hex")}\n`, { mode: 0o600 });
    renameSync(tmp, tokenPath);
    steps.push("token: generated and saved");
  }

  if (existsSync(join(dir, "sources.json"))) {
    // Never fatal: setup must continue to model detection, or a rerun after starting the model server
    // would still leave the proxy without an upstream.
    steps.push("sources: kept the existing configuration (replace it with `eden-local init --force <path…>`)");
  } else if (paths.length > 0) {
    const initArgs = ["--home", dir, ...paths];
    const code = runLocalInit(initArgs, env);
    if (code !== 0) return code;
    steps.push(`sources: watching ${paths.length} path${paths.length === 1 ? "" : "s"}`);
  } else {
    steps.push("sources: none yet — add them any time with `eden-local init <path…>`");
  }

  // The model endpoint: detect a local server unless one is already configured or exported.
  const configPath = join(dir, "config.json");
  let upstream = process.env.EDEN_PROXY_UPSTREAM ?? "";
  let upstreamNote = "";
  if (!upstream && existsSync(configPath)) {
    try {
      upstream = String((JSON.parse(readFileSync(configPath, "utf8")) as { upstream?: string }).upstream ?? "");
      if (upstream) upstreamNote = "kept";
    } catch {
      /* Rewritten below. */
    }
  }
  if (!upstream) {
    let maybe: (typeof UPSTREAM_CANDIDATES)[number] | null = null;
    for (const candidate of UPSTREAM_CANDIDATES) {
      const answer = await probe(candidate.probe, candidate.shape);
      if (answer === "yes") {
        upstream = candidate.url;
        upstreamNote = `detected ${candidate.name}`;
        break;
      }
      if (answer === "maybe" && !maybe) maybe = candidate;
    }
    if (!upstream && maybe) {
      upstream = maybe.url;
      upstreamNote = `detected ${maybe.name} (authentication on: the agent's own model key is forwarded)`;
    }
  }
  let upstreamValid = Boolean(upstream);
  if (upstream) {
    try {
      new URL(upstream);
    } catch {
      steps.push(
        "model endpoint: the configured upstream is not a URL — set EDEN_PROXY_UPSTREAM to one and re-run setup",
      );
      upstream = "";
      upstreamValid = false;
    }
  }
  if (upstream) {
    const json = `${JSON.stringify({ upstream }, null, 2)}\n`;
    const tmp = `${configPath}.${process.pid}.tmp`;
    writeFileSync(tmp, json, { mode: 0o600 });
    renameSync(tmp, configPath);
    steps.push(`model endpoint: ${upstreamNote || "as exported"} (${new URL(upstream).origin})`);
  } else {
    steps.push("model endpoint: none detected — set EDEN_PROXY_UPSTREAM or run Ollama/LM Studio and re-run setup");
  }

  console.log(`eden-local: setup complete in ${dir}`);
  for (const step of steps) console.log(`eden-local:   ${step}`);
  if (upstream && upstreamValid) {
    console.log(`eden-local: everything is wired — start the stack with:
eden-local:
eden-local:   eden-local proxy
eden-local:
eden-local: then point the agent's model base URL at http://127.0.0.1:8791/v1
eden-local: (OpenAI or Anthropic SDKs) with header x-eden-user-id: <anything>.`);
  } else {
    console.log(`eden-local: token and sources are set, but the model endpoint is missing or invalid —
eden-local: the proxy cannot start without one. Start Ollama or LM Studio and re-run \`eden-local setup\`,
eden-local: or export EDEN_PROXY_UPSTREAM (for example https://api.openai.com/v1) and re-run it.`);
    return 1;
  }
  return 0;
}
