#!/usr/bin/env bun
/**
 * The standalone `eden-local` entry point. With no command it serves as before; operator commands are dispatched
 * inside the one compiled binary because a release user does not necessarily have Bun installed.
 */
const [command, ...args] = process.argv.slice(2);

if (command === "doctor") {
  void import("./doctor").then(async ({ runDoctor }) => {
    process.exit(await runDoctor(args));
  });
} else if (command === "proxy") {
  // First run turns into the one-command install — for a person at a terminal. Non-interactive runs
  // (scripts, services, smoke tests) keep the boot validation's own error rather than mutating a home
  // no one is watching; and when an Eden already answers at the proxy's target the environment is
  // managed — a development server, an embedding — so its keyless shape is left exactly as it was.
  void import("./local-setup").then(async ({ runLocalSetup, proxyNeedsSetup }) => {
    if (proxyNeedsSetup() && process.stdin.isTTY && !(await edenAlreadyAnswers())) {
      console.error("eden-local: first run — setting up before the proxy starts");
      const code = await runLocalSetup([], process.env, { proxyStarting: true });
      if (code !== 0) process.exit(code);
      if (proxyNeedsSetup()) {
        console.error("eden-local: setup did not produce a working configuration; the proxy cannot start");
        process.exit(1);
      }
    }
    void import("@eden/proxy").then(({ runProxy }) => runProxy());
  });
} else if (command === "setup") {
  void import("./local-setup").then(async ({ runLocalSetup }) => {
    process.exit(await runLocalSetup(args));
  });
} else if (command === "service") {
  void import("./local-service").then(async ({ runLocalService }) => {
    process.exit(await runLocalService(args));
  });
} else if (command === "init") {
  void import("./local-init").then(({ runLocalInit }) => {
    process.exit(runLocalInit(args));
  });
} else if (command === "--version" || command === "-v") {
  console.log(`eden-local ${process.env.EDEN_LOCAL_VERSION ?? "dev"}`);
  process.exit(0);
} else if (command === "--help" || command === "-h") {
  console.log(`usage: eden-local [serve]
       eden-local doctor [--url URL] [--json] [--verbose] [--env] [--no-server] [server.log …]
       eden-local setup [--home DIR] [path…]   one-command personal install: token, sources, model endpoint
       eden-local init [--home DIR] [--id notes] [--exclude-dir NAME] [--force] <path> [more paths…]
       eden-local service install|uninstall|status   the proxy at login, restarted on crash
       eden-local proxy        the one-command start: first run sets everything up itself, then serves
                               the model proxy on 8791 (EDEN_PROXY_SERVE=0 opts out of booting the runtime)
       eden-local --version

serve (the default) starts the on-device context runtime on loopback. Agents normally own it through
startLocalEden/start_local_eden rather than running it directly. Useful environment settings:
  EDEN_HOME                  state directory
  EDEN_SOURCES_FILE          static source configuration JSON shared by every user
                             (defaults to EDEN_HOME/sources.json when that file exists)
  EDEN_USER_SOURCES_FILE     per-user connector/source configuration JSON
  EDEN_MODEL_BASE_URL        OpenAI-compatible model endpoint (for example http://localhost:11434/v1)
  EDEN_MODEL                 default local model role (for example qwen3:4b-instruct)
  EDEN_LOCAL_TOKEN           bearer token required by the local API (32+ URL-safe characters)
  EDEN_LOCAL_PORT            fixed loopback port for a manual serve (default random, printed as
                             EDEN_LOCAL_READY <port>); set 8790 to match the proxy's default EDEN_URL

proxy puts Eden in front of the agent's model with no change to the agent but its base URL: set
EDEN_PROXY_UPSTREAM to the model's base URL with its version path (https://api.openai.com/v1,
http://localhost:11434/v1), then point the agent at http://127.0.0.1:8791/v1. OpenAI chat completions
and Responses plus Anthropic Messages are supported; PROXY_PORT/PROXY_HOST move the listener.

doctor checks whether an embedding is reporting events, waiting for context, exposing ask_context and
checking acting tools. See docs/INTEGRATION.md for the full embedded-agent contract.`);
  process.exit(0);
} else if (command !== undefined && command !== "serve" && !/[\\/]main\.ts$/.test(command)) {
  console.error("usage: eden-local [serve|setup|doctor|init|proxy|service|--version] [args]");
  process.exit(2);
} else {
  // The compiled binary is the local runtime: activate local mode itself rather than falling through to the
  // hosted configuration's EDEN_API_KEYS demand. Embedding owners already pass EDEN_LOCAL=1 explicitly; a human
  // running `eden-local serve` should not have to discover the activation variable for a binary whose only
  // purpose is the local runtime.
  if (!process.env.EDEN_LOCAL) process.env.EDEN_LOCAL = "1";
  void import("./main");
}

/** Anything answering HTTP at the proxy's Eden target means this environment is already managed. */
async function edenAlreadyAnswers(): Promise<boolean> {
  try {
    const base = process.env.EDEN_URL ?? "http://127.0.0.1:8790";
    const res = await fetch(new URL("/healthz", base), { signal: AbortSignal.timeout(800) });
    await res.arrayBuffer();
    return true;
  } catch {
    return false;
  }
}
