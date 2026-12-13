/**
 * `eden-local setup`: the whole personal install in one command — a generated token persisted in the home,
 * the file-source configuration for the paths given, and the model endpoint detected and written to
 * `config.json`, so `eden-local proxy` needs no environment at all. Idempotent: existing pieces are kept.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { edenHome } from "@eden/protocol";
import { runLocalInit } from "./local-init";

const usage = "usage: eden-local setup [--home DIR] [file-or-directory-or-glob …]";

/** The agents Eden can sit in front of, by the home directory that says one is installed (the same table
 * examples/install.py detects with). Detection only reads whether the directory exists. */
const AGENT_HOMES: [string, string][] = [
  ["claude-code", ".claude"],
  ["cursor", ".cursor"],
  ["gemini-cli", ".gemini"],
  ["qwen-code", ".qwen"],
  ["gptme", ".config/gptme"],
  ["opencode", ".config/opencode"],
  ["openclaw", ".openclaw"],
  ["pi", ".pi"],
  ["devin-cli", ".config/devin"],
  ["windsurf", ".codeium/windsurf"],
];

/** Folders worth offering to read, in order — the first ones that exist become the interactive default. */
const SOURCE_CANDIDATES = ["Documents", "notes", "Notes", "Obsidian", "obsidian", "Desktop"];

/** A question on the terminal, or null when there is no terminal to ask on: piped installs and tests
 * never block. `io` in tests injects the answers; the default reads the real TTY. */
export interface SetupIO {
  ask?: (question: string) => Promise<string>;
  /** Set by the proxy's first-run auto-setup: the start hint would tell the user to run a command
   * that is already running. */
  proxyStarting?: boolean;
}

/** A line at a time from stdin, hand-rolled: Bun's compiled readline throws on the second question()
 * of a run ("breakEvalOnSigint"/"eval" REPL confusion), so the prompts read the stream themselves.
 * EOF answers empty, which ends every prompt loop the same as a blank line. */
let stdinBuffer = "";
const stdinLines: string[] = [];
const stdinWaiters: ((line: string) => void)[] = [];
let stdinHooked = false;
let stdinEof = false;
function hookStdin(): void {
  if (stdinHooked) return;
  stdinHooked = true;
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    stdinBuffer += chunk;
    let idx = stdinBuffer.indexOf("\n");
    while (idx >= 0) {
      stdinLines.push(stdinBuffer.slice(0, idx).replace(/\r$/, ""));
      stdinBuffer = stdinBuffer.slice(idx + 1);
      idx = stdinBuffer.indexOf("\n");
    }
    while (stdinLines.length > 0 && stdinWaiters.length > 0) stdinWaiters.shift()!(stdinLines.shift()!);
  });
  process.stdin.on("end", () => {
    stdinEof = true;
    while (stdinWaiters.length > 0) stdinWaiters.shift()!("");
  });
  process.stdin.resume();
}
function readLine(): Promise<string> {
  if (stdinLines.length > 0) return Promise.resolve(stdinLines.shift()!);
  if (stdinEof) return Promise.resolve("");
  return new Promise((resolve) => stdinWaiters.push(resolve));
}
async function defaultAsk(question: string): Promise<string> {
  hookStdin();
  process.stdout.write(question);
  return readLine();
}

/** An upstream base URL as the proxy can use it: http(s), never userinfo (a credential pasted into
 * authority would be persisted and then echoed in config/debug output), no fragment. Its query is kept:
 * Azure-style endpoints carry `api-version` there, and the proxy appends routes before it. */
export function normalizeUpstreamUrl(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) return null;
  parsed.hash = "";
  return parsed.toString();
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();
  return host === "localhost" || host === "::1" || host.startsWith("127.");
}

/** Well-known local model endpoints, probed in order. Exported for the shape contract's tests. */
export const UPSTREAM_CANDIDATES: {
  url: string;
  probe: string;
  name: string;
  shape: (body: unknown) => boolean;
  /** Whether an authentication challenge is a maybe — the endpoint with auth on. False where the port is too
      commonly something else entirely: a gated anything answering every path 401 is not evidence of a model. */
  maybeOk?: boolean;
}[] = [
  {
    url: "http://localhost:11434/v1",
    probe: "http://localhost:11434/api/tags",
    name: "Ollama",
    // An empty model list is a server without a model: choosing it wires every chat to a 404,
    // so only a non-empty list is a yes — the user gets the pull-a-model guidance instead.
    shape: (body) =>
      Array.isArray((body as { models?: unknown })?.models) && (body as { models: unknown[] }).models.length > 0,
  },
  {
    url: "http://localhost:1234/v1",
    probe: "http://localhost:1234/v1/models",
    name: "LM Studio",
    shape: (body) => Array.isArray((body as { data?: unknown })?.data) && (body as { data: unknown[] }).data.length > 0,
  },
  {
    // llama.cpp's `llama-server` (D2341): the README names it a supported endpoint, but nothing probed its
    // port, so the machine running one read as "no model endpoint" and the proxy could not start. 8080 is a
    // common port — the shape is the whole yes: any service answering /v1/models with a non-empty model list
    // IS an OpenAI-compatible chat endpoint, whatever the binary is called. llama.cpp's native answer keys the
    // list `models` where OpenAI keys it `data`; both are accepted, and an empty list stays a no.
    url: "http://localhost:8080/v1",
    probe: "http://localhost:8080/v1/models",
    name: "llama.cpp",
    // No maybe: 8080 is the commonest dev port there is, and an unrelated gated service answers its every path
    // 401 — taking that as a model endpoint wires each chat to the wrong service after every restart, where a
    // miss only costs the user the remote-endpoint prompt they can answer by hand. llama.cpp with an API key
    // is the rare case, and it is exactly the case that can say so.
    maybeOk: false,
    shape: (body) => {
      const list = (body as { data?: unknown; models?: unknown })?.data ?? (body as { models?: unknown })?.models;
      return Array.isArray(list) && list.length > 0;
    },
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

export async function runLocalSetup(args: string[], env = process.env, io: SetupIO = {}): Promise<number> {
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

  // Interactive prompts are a terminal-only courtesy — piped or scripted runs never pause on them.
  const ask = io?.ask ?? (process.stdin.isTTY ? defaultAsk : null);

  if (existsSync(join(dir, "sources.json"))) {
    // Never fatal: setup must continue to model detection, or a rerun after starting the model server
    // would still leave the proxy without an upstream.
    steps.push("sources: kept the existing configuration (replace it with `eden-local init --force <path…>`)");
  } else {
    const chosen = [...paths];
    // Interactive first run: offer the folders that exist before asking for one by hand. The prompt is a
    // terminal-only courtesy — piped or scripted runs keep the exact paths they were given and nothing more.
    if (chosen.length === 0 && ask) {
      const found = SOURCE_CANDIDATES.map((c) => join(homedir(), c)).filter((c) => existsSync(c));
      if (found.length > 0) {
        const yes = await ask(`eden-local: Eden answers from what it may read. Watch ${found.join(", ")}? [Y/n] `);
        if (!/^\s*(n|no)\b/i.test(yes)) chosen.push(...found);
      }
      for (;;) {
        const more = (await ask("eden-local: another folder to read? (path, or blank when done) ")).trim();
        if (!more) break;
        // `~` is the natural way to answer this prompt; init keeps it literal for the file source to
        // expand at read time, but the existence check here has to expand it itself or every `~/…`
        // answer is skipped as missing.
        let expanded: string;
        if (more === "~") expanded = homedir();
        else if (more.startsWith(`~/`)) expanded = join(homedir(), more.slice(2));
        else expanded = more;
        if (!existsSync(expanded)) {
          console.log(`eden-local: ${more} does not exist — skipping it`);
          continue;
        }
        chosen.push(expanded);
      }
    }
    if (chosen.length > 0) {
      const initArgs = ["--home", dir, ...chosen];
      const code = runLocalInit(initArgs, env);
      if (code !== 0) return code;
      steps.push(`sources: watching ${chosen.length} path${chosen.length === 1 ? "" : "s"}`);
    } else {
      steps.push("sources: none yet — add them any time with `eden-local init <path…>`");
    }
  }

  // The model endpoint: detect a local server unless one is already configured or exported.
  const configPath = join(dir, "config.json");
  let upstream = env.EDEN_PROXY_UPSTREAM ?? "";
  let upstreamNote = "";
  if (!upstream && existsSync(configPath)) {
    try {
      upstream = String((JSON.parse(readFileSync(configPath, "utf8")) as { upstream?: string }).upstream ?? "");
      if (upstream) upstreamNote = "kept";
    } catch {
      /* Rewritten below. */
    }
  }
  if (upstream) {
    const normalized = normalizeUpstreamUrl(upstream);
    if (!normalized) {
      if (env.EDEN_PROXY_UPSTREAM) {
        // The export wins in runProxy no matter what setup writes, so "ignoring" it would report a
        // success the next proxy cannot use. Never echo it: a bad paste can carry userinfo.
        console.error(
          "eden-local: EDEN_PROXY_UPSTREAM is not a credential-free http(s) URL; unset or fix it, then re-run setup",
        );
        return 2;
      }
      steps.push("model endpoint: the configured upstream is not a credential-free http(s) URL — ignoring it");
      upstream = "";
    } else upstream = normalized;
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
      if (answer === "maybe" && candidate.maybeOk !== false && !maybe) maybe = candidate;
    }
    if (!upstream && maybe) {
      upstream = maybe.url;
      upstreamNote = `detected ${maybe.name} (authentication on: the agent's own model key is forwarded)`;
    }
    // No local server answers: the model itself may be any model, not just a local one — offer the remote
    // path before failing. The proxy forwards the agent's own key to whatever endpoint is chosen, so a
    // hosted provider needs nothing configured here but its base URL.
    if (!upstream && ask) {
      const remote = (
        await ask(
          "eden-local: no local model server answers. Use a remote OpenAI-compatible one instead?\n" +
            "eden-local: base url (e.g. https://api.openai.com/v1), or blank to skip: ",
        )
      ).trim();
      if (remote) {
        const normalized = normalizeUpstreamUrl(remote);
        if (!normalized) {
          // The raw answer is never echoed: a pasted url can carry userinfo credentials, and setup
          // output is the least protected place they could land.
          console.log("eden-local: that is not a credential-free http(s) url — skipping it");
        } else {
          upstream = normalized;
          upstreamNote = "remote endpoint (the agent's own model key is forwarded to it)";
          const parsed = new URL(normalized);
          if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
            console.log(
              "eden-local: warning — plaintext http off this machine exposes the agent's model key on-path; prefer https",
            );
          }
        }
      }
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
    const agents = AGENT_HOMES.filter(([, home]) => existsSync(join(homedir(), home))).map(([name]) => name);
    console.log(
      io.proxyStarting
        ? `eden-local: everything is wired — the proxy is starting. Point the agent's model base URL at
eden-local: http://127.0.0.1:8791/v1 (OpenAI or Anthropic SDKs) with header x-eden-user-id: <anything>.`
        : `eden-local: everything is wired — start the stack with:
eden-local:
eden-local:   eden-local proxy
eden-local:
eden-local: then point the agent's model base URL at http://127.0.0.1:8791/v1
eden-local: (OpenAI or Anthropic SDKs) with header x-eden-user-id: <anything>.
eden-local: to keep it running past this terminal: eden-local service install`,
    );
    if (agents.length > 0) {
      console.log(`eden-local:
eden-local: detected agents: ${agents.join(", ")}. For an OpenAI-compatible agent that is usually
eden-local: OPENAI_BASE_URL=http://127.0.0.1:8791/v1 in its environment; for claude-code,
eden-local: ANTHROPIC_BASE_URL=http://127.0.0.1:8791. Deep integrations (hooks, MCP, acting-tool
eden-local: checks) ship per agent in the release archive's examples/ and the repository.`);
    }
  } else {
    console.log(`eden-local: token and sources are set, but no model endpoint answers — the proxy cannot
eden-local: start without one. The quickest fix:
eden-local:
eden-local:   curl -fsSL https://ollama.com/install.sh | sh && ollama pull qwen3:4b-instruct
eden-local:
eden-local: then re-run \`eden-local setup\` (it detects Ollama itself, and can take a remote
eden-local: OpenAI-compatible endpoint interactively). Non-interactive: export
eden-local: EDEN_PROXY_UPSTREAM=https://api.openai.com/v1 and re-run setup.`);
    return 1;
  }
  return 0;
}

/** True when `eden-local proxy` could not start usefully yet: no usable token persisted and none exported,
 * or no upstream anywhere (exported, or written to the home's config.json). The proxy's first run turns
 * into a setup instead of a failure. */
export function proxyNeedsSetup(env = process.env): boolean {
  const dir = env.EDEN_HOME ?? edenHome();
  let token = (env.EDEN_LOCAL_TOKEN ?? "").trim();
  if (!token) {
    try {
      token = readFileSync(join(dir, "token"), "utf8").trim();
    } catch {
      token = "";
    }
  }
  const hasToken = /^[A-Za-z0-9_-]{32,256}$/.test(token);
  let upstream = (env.EDEN_PROXY_UPSTREAM ?? "").trim();
  if (!upstream) {
    try {
      upstream = String(
        (JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as { upstream?: string }).upstream ?? "",
      ).trim();
    } catch {
      upstream = "";
    }
  }
  return !hasToken || !upstream;
}
