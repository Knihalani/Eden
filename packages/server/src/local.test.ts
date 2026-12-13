import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localBoundary, localConfig, stdinIsLifetimePipe } from "./local";
import { runLocalInit } from "./local-init";
import { staticSpecs } from "./connectors";

const token = "a".repeat(43);
test("local configuration scrubs capabilities and consumes the token", () => {
  const env = { EDEN_LOCAL: "1", EDEN_LOCAL_TOKEN: token, EDEN_HOME: "/unused", OPENROUTER_API_KEY: "fake" };
  const log = console.log;
  const info = console.info;
  try {
    const config = localConfig(env)!;
    expect(console.log).toBe(log);
    expect(console.info).toBe(info);
    expect(config.keys.get(token)).toBe("local");
    expect(config).toMatchObject({ dev: false, port: 0, host: "127.0.0.1", persist: null, processes: 1 });
    expect(Object.keys(env)).toEqual(["EDEN_LOCAL", "EDEN_USER_SOURCES_FILE"]);
    // EDEN_LOCAL_PORT is honored for a human wiring the proxy path; an invalid value keeps the random port.
    expect(localConfig({ EDEN_LOCAL: "1", EDEN_LOCAL_TOKEN: token, EDEN_LOCAL_PORT: "8790" })!.port).toBe(8790);
    expect(localConfig({ EDEN_LOCAL: "1", EDEN_LOCAL_TOKEN: token, EDEN_LOCAL_PORT: "abc" })!.port).toBe(0);
    // Ambient PORT is never honored: platforms inject it, and the sidecar's port is the owner's business.
    expect(localConfig({ EDEN_LOCAL: "1", EDEN_LOCAL_TOKEN: token, PORT: "8790" })!.port).toBe(0);
    expect(localConfig({})).toBeNull();
    for (const value of ["", "x", "a".repeat(257), "a".repeat(31), "!".repeat(43)]) {
      expect(() => localConfig({ EDEN_LOCAL: "1", EDEN_LOCAL_TOKEN: value })).toThrow("EDEN_LOCAL_TOKEN");
    }
    expect(() => localConfig({ EDEN_LOCAL: "yes" })).toThrow("EDEN_LOCAL must");
  } finally {
    console.log = log;
    console.info = info;
  }
});

test("local mode keeps the wait window settings the spawned server inherits (D2213)", () => {
  const env = {
    EDEN_LOCAL: "1",
    EDEN_LOCAL_TOKEN: token,
    EDEN_PROXY_WAIT_MS: "35000",
    EDEN_MAX_WAIT_MS: "40000",
  };
  expect(localConfig(env)).not.toBeNull();
  expect(env.EDEN_PROXY_WAIT_MS).toBe("35000");
  expect(env.EDEN_MAX_WAIT_MS).toBe("40000");
});

test("local mode keeps the operator's thinking suppression for the roles' model (D2317)", () => {
  const env = { EDEN_LOCAL: "1", EDEN_LOCAL_TOKEN: token, EDEN_DISABLE_THINKING: "1" };
  expect(localConfig(env)).not.toBeNull();
  expect(env.EDEN_DISABLE_THINKING).toBe("1");
});

test("EDEN_HOME is the local daemon's state dir too (a LocalEden's `home`)", () => {
  const dir = mkdtempSync(join(tmpdir(), "eden-home-state-"));
  const env = { EDEN_LOCAL: "1", EDEN_LOCAL_TOKEN: token, EDEN_HOME: dir };
  const config = localConfig(env)!;
  expect(config.persist).not.toBeNull();
  expect(config.persist!.dir).toBe(join(dir, "frozen"));
  expect(config.persist!.discard).toBe(true);
  expect(config.sourceMapPath).toBe(join(dir, "source-map.db"));
  expect(existsSync(join(dir, "persist.key"))).toBe(true);
  // EDEN_LOCAL_STATE_DIR still wins when both are set (the explicit opt-in).
  const other = mkdtempSync(join(tmpdir(), "eden-home-state2-"));
  const both = localConfig({ EDEN_LOCAL: "1", EDEN_LOCAL_TOKEN: token, EDEN_HOME: dir, EDEN_LOCAL_STATE_DIR: other })!;
  expect(both.persist!.dir).toBe(join(other, "frozen"));
});

test("a state dir makes local state durable: a generated key, frozen dir, file source map", () => {
  const dir = mkdtempSync(join(tmpdir(), "eden-local-state-"));
  const env = { EDEN_LOCAL: "1", EDEN_LOCAL_TOKEN: token, EDEN_LOCAL_STATE_DIR: dir };
  const config = localConfig(env)!;
  expect(config.persist).not.toBeNull();
  expect(config.persist!.dir).toBe(join(dir, "frozen"));
  expect(config.persist!.discard).toBe(true);
  expect(config.sourceMapPath).toBe(join(dir, "source-map.db"));
  expect(Object.keys(env)).toEqual(["EDEN_LOCAL", "EDEN_USER_SOURCES_FILE"]);
  // The key is generated once, mode 0600, and reused by every later daemon of the directory.
  const keyFile = join(dir, "persist.key");
  const first = readFileSync(keyFile, "utf8");
  expect(first.trim()).toMatch(/^[0-9a-f]{64}$/);
  expect(statSync(keyFile).mode & 0o777).toBe(0o600);
  const second = localConfig({ EDEN_LOCAL: "1", EDEN_LOCAL_TOKEN: token, EDEN_LOCAL_STATE_DIR: dir })!;
  expect(readFileSync(keyFile, "utf8")).toBe(first);
  expect(second.persist!.dir).toBe(config.persist!.dir);
});

test("local mode keeps the local-model env and drops other model credentials (D2109)", () => {
  const env: Record<string, string> = {
    EDEN_LOCAL: "1",
    EDEN_LOCAL_TOKEN: token,
    EDEN_MODEL_BASE_URL: "http://localhost:11434/v1",
    EDEN_MODEL: "qwen3:8b",
    EDEN_MODEL_API_KEY: "local-key",
    EDEN_MODEL_TIMEOUT_MS: "60000",
    EDEN_MODEL_ROLES: "cards",
    OPENROUTER_API_KEY: "paid-key",
    EDEN_SESSION_SECRET: "inherited",
  };
  expect(localConfig(env)).not.toBeNull();
  expect(env.EDEN_MODEL_BASE_URL).toBe("http://localhost:11434/v1");
  expect(env.EDEN_MODEL).toBe("qwen3:8b");
  expect(env.EDEN_MODEL_API_KEY).toBe("local-key");
  expect(env.EDEN_MODEL_TIMEOUT_MS).toBe("60000");
  expect(env.EDEN_MODEL_ROLES).toBe("cards");
  const cfg = localConfig({ EDEN_LOCAL: "1", EDEN_LOCAL_TOKEN: token, EDEN_MODEL_ROLES: "cards" })!;
  expect(cfg.tenantRatePerSec).toBe(0);
  expect(env.OPENROUTER_API_KEY).toBeUndefined();
  expect(env.EDEN_SESSION_SECRET).toBeUndefined();
});

test("all local console diagnostics leave stdout empty", async () => {
  const file = new URL("./local.ts", import.meta.url).pathname;
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
    import { redirectLocalConsole } from ${JSON.stringify(file)};
    redirectLocalConsole();
    for (const method of ["log", "info", "debug", "trace", "dir", "dirxml", "table"]) console[method](method);
    console.count("counter"); console.time("timer"); console.timeLog("timer"); console.timeEnd("timer");
    console.group("group"); console.log("nested"); console.groupEnd();
    console.assert(false, "assertion"); console.write("raw-write");
  `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  expect(await child.exited).toBe(0);
  expect(await stdout).toBe("");
  const diagnostics = await stderr;
  for (const marker of ["log", "info", "debug", "[eval]", "dir", "table", "counter", "timer", "nested", "raw-write"]) {
    expect(diagnostics).toContain(marker);
  }
});

test("local boundary accepts the default-port Host omission only when bound to 80", async () => {
  const handle80 = localBoundary(
    () => new Response("ok"),
    () => 80,
    token,
  );
  for (const host of ["127.0.0.1", "localhost", "127.0.0.1:80", "localhost:80"]) {
    const res = await handle80(new Request("http://localhost/healthz", { headers: { host } }));
    expect(res.status).not.toBe(403);
  }
  for (const host of ["evil", "localhost:81", "LOCALHOST"]) {
    expect((await handle80(new Request("http://localhost/healthz", { headers: { host } }))).status).toBe(403);
  }
});

test("stdinIsLifetimePipe is false for files and null", () => {
  // /dev/null and terminals are not ownership pipes: standalone serves must survive them.
  if (process.platform !== "win32") {
    const { openSync, closeSync } = require("node:fs") as typeof import("node:fs");
    const fd = openSync("/dev/null", "r");
    try {
      expect(stdinIsLifetimePipe(fd)).toBe(false);
    } finally {
      closeSync(fd);
    }
  }
  // The positive pipe case is covered end to end: the EOF-ownership process test spawns with a pipe stdin.
});

test("eden-local setup writes a token, config, and sources idempotently", async () => {
  const { mkdtempSync, writeFileSync: write, mkdirSync: mkdir, readFileSync: read } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { runLocalSetup } = await import("./local-setup");
  const dir = mkdtempSync(join(tmpdir(), "eden-setup-test-"));
  const home = join(dir, "home");
  const notes = join(dir, "notes");
  mkdir(notes, { recursive: true });
  write(join(notes, "a.md"), "hello");
  const env = { EDEN_PROXY_UPSTREAM: "http://localhost:11434/v1" } as typeof process.env;
  expect(await runLocalSetup(["--home", home, notes], env)).toBe(0);
  const token = read(join(home, "token"), "utf8").trim();
  expect(token).toMatch(/^[A-Za-z0-9_-]{32,256}$/);
  const sources = JSON.parse(read(join(home, "sources.json"), "utf8"));
  expect(sources.sources[0].paths).toEqual([notes]);
  // Idempotent: the token is not rotated, and the existing sources file is kept by init's force guard.
  expect(await runLocalSetup(["--home", home], env)).toBe(0);
  expect(read(join(home, "token"), "utf8").trim()).toBe(token);
  // A token-file home authenticates a serve with no EDEN_LOCAL_TOKEN at all.
  expect(localConfig({ EDEN_LOCAL: "1", EDEN_HOME: home })!.keys.has(token)).toBe(true);
});

test("eden-local setup prompts interactively and never asks when piped or scripted", async () => {
  const { mkdtempSync, writeFileSync: write, mkdirSync: mkdir, readFileSync: read } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { runLocalSetup, proxyNeedsSetup } = await import("./local-setup");
  const dir = mkdtempSync(join(tmpdir(), "eden-setup-io-"));
  const home = join(dir, "home");
  const notes = join(dir, "mynotes");
  mkdir(notes, { recursive: true });
  const env = { EDEN_PROXY_UPSTREAM: "http://localhost:11434/v1" } as typeof process.env;
  // An injected answer file: yes to the candidates, then one custom path, then blank.
  const answers = ["y", notes, ""];
  const asked: string[] = [];
  const io = { ask: async (q: string) => (asked.push(q), answers.shift() ?? "") };
  expect(await runLocalSetup(["--home", home], env, io)).toBe(0);
  const sources = JSON.parse(read(join(home, "sources.json"), "utf8"));
  expect(sources.sources[0].paths).toContain(notes);
  expect(asked.length).toBeGreaterThan(0);
  // A `~/…` answer is the natural way to give a folder: it must pass the existence check and land
  // in sources.json expanded, not be skipped as missing. (Bun's homedir() ignores a mid-process
  // HOME override, so the folder lives in the real home for the length of the test.)
  const { homedir } = await import("node:os");
  const tildeTarget = mkdtempSync(join(homedir(), "eden-tilde-test-"));
  try {
    const homeTilde = join(dir, "home-tilde");
    const tildeAnswers = ["n", `~/${tildeTarget.split("/").pop()}`, ""];
    const ioTilde = { ask: async () => tildeAnswers.shift() ?? "" };
    expect(await runLocalSetup(["--home", homeTilde], env, ioTilde)).toBe(0);
    const tildeSources = JSON.parse(read(join(homeTilde, "sources.json"), "utf8"));
    expect(tildeSources.sources[0].paths).toContain(tildeTarget);
  } finally {
    const { rmSync } = await import("node:fs");
    rmSync(tildeTarget, { recursive: true, force: true });
  }
  // The remote-endpoint offer is a fallback, never an interruption: an exported upstream means no
  // question about remotes is ever asked, whatever the machine's local servers answer.
  const homeRemote = join(dir, "home-remote");
  const remoteAsked: string[] = [];
  const ioRemote = { ask: async (q: string) => (remoteAsked.push(q), "") };
  expect(await runLocalSetup(["--home", homeRemote], env, ioRemote)).toBe(0);
  expect(remoteAsked.some((q) => q.includes("remote"))).toBe(false);

  // Non-interactive (no io, stdin not a TTY in the test runner): no prompt, no sources written.
  const home2 = join(dir, "home2");
  expect(await runLocalSetup(["--home", home2], env)).toBe(0);
  expect(read(join(home2, "token"), "utf8").trim()).toMatch(/^[A-Za-z0-9_-]{32,256}$/);
  const { existsSync } = await import("node:fs");
  expect(existsSync(join(home2, "sources.json"))).toBe(false);
  // proxyNeedsSetup: nothing persisted → true; a token without any upstream → true; setup's complete
  // home (token + upstream written to config.json) → false even with nothing exported.
  expect(proxyNeedsSetup({ EDEN_HOME: join(dir, "empty") } as typeof process.env)).toBe(true);
  const home3 = join(dir, "home3");
  mkdir(home3, { recursive: true });
  write(join(home3, "token"), `${"a".repeat(40)}\n`);
  expect(proxyNeedsSetup({ EDEN_HOME: home3 } as typeof process.env)).toBe(true);
  expect(proxyNeedsSetup({ EDEN_HOME: home2 } as typeof process.env)).toBe(false);
});

test("eden-local service writes, reports and removes the user unit without touching the real home", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { existsSync, readFileSync: read } = await import("node:fs");
  const { runLocalService } = await import("./local-service");
  const home = mkdtempSync(join(tmpdir(), "eden-service-test-"));
  // Unknown subcommand and a bare status on an empty home.
  expect(await runLocalService(["bogus"], home, "linux")).toBe(2);
  expect(await runLocalService(["status"], home, "linux")).toBe(1);
  // Install on linux: the unit file is written with the binary path quoted, whatever systemd says after.
  const code = await runLocalService(["install"], home, "linux");
  expect([0, 1]).toContain(code);
  const unit = join(home, ".config", "systemd", "user", "eden-local.service");
  expect(existsSync(unit)).toBe(true);
  const text = read(unit, "utf8");
  expect(text).toContain("ExecStart=");
  expect(text).toContain(" proxy");
  expect(text).toContain("Restart=always");
  // Status now reads the file; uninstall removes exactly the unit.
  expect(await runLocalService(["status"], home, "linux")).toBe(0);
  expect(await runLocalService(["uninstall"], home, "linux")).toBe(0);
  expect(existsSync(unit)).toBe(false);
  // The darwin shape writes a launchd plist with the same wiring.
  const home2 = mkdtempSync(join(tmpdir(), "eden-service-test2-"));
  await runLocalService(["install"], home2, "darwin");
  const plist = join(home2, "Library", "LaunchAgents", "ai.eden.eden-local.plist");
  expect(existsSync(plist)).toBe(true);
  expect(read(plist, "utf8")).toContain("<string>proxy</string>");
});

test("local boundary protects all routes before ops and authenticates metrics", async () => {
  const handle = localBoundary(
    () => new Response("ok"),
    () => 1234,
    token,
  );
  const forbidden = await handle(new Request("http://localhost/healthz"));
  expect(forbidden.headers.get("content-type")).toContain("application/json");
  expect(await forbidden.json()).toEqual({ error: "local mode serves only this machine's Host, with no Origin" });
  const unauthorized = await handle(new Request("http://localhost/metrics", { headers: { host: "localhost:1234" } }));
  expect(unauthorized.status).toBe(401);
  expect(await unauthorized.json()).toEqual({ error: "missing or unknown API key" });
  for (const path of ["/healthz", "/readyz", "/metrics", "/internal/cluster", "/v1/ask"]) {
    for (const host of ["evil:1234", "127.0.0.1", "localhost:1235", "LOCALHOST:1234"]) {
      expect((await handle(new Request(`http://localhost${path}`, { headers: { host } }))).status).toBe(403);
    }
    expect(
      (
        await handle(
          new Request(`http://localhost${path}`, {
            headers: { host: "localhost:1234", origin: "null", authorization: `Bearer ${token}` },
          }),
        )
      ).status,
    ).toBe(403);
  }
  for (const auth of ["", "wrong", token]) {
    expect(
      (
        await handle(
          new Request("http://localhost/metrics", {
            headers: { host: "127.0.0.1:1234", authorization: `Bearer ${auth}` },
          }),
        )
      ).status,
    ).toBe(auth === token ? 200 : 401);
  }
  expect((await handle(new Request("http://localhost/healthz", { headers: { host: "localhost:1234" } }))).status).toBe(
    200,
  );
});

test("the connector file is wired before its first write, so connect is live without a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "eden-user-sources-default-"));
  const env: Record<string, string> = { EDEN_LOCAL: "1", EDEN_LOCAL_TOKEN: token, EDEN_HOME: dir };
  expect(localConfig(env)).not.toBeNull();
  expect(env.EDEN_USER_SOURCES_FILE).toBe(join(dir, "user-sources.json"));
  expect(existsSync(join(dir, "user-sources.json"))).toBe(false);
});

test("a home sources.json becomes the default shared source file", () => {
  const dir = mkdtempSync(join(tmpdir(), "eden-local-default-sources-"));
  writeFileSync(join(dir, "sources.json"), JSON.stringify({ sources: [] }));
  const env: Record<string, string> = { EDEN_LOCAL: "1", EDEN_LOCAL_TOKEN: token, EDEN_HOME: dir };
  expect(localConfig(env)).not.toBeNull();
  expect(env.EDEN_SOURCES_FILE).toBe(join(dir, "sources.json"));
  const explicit = { EDEN_LOCAL: "1", EDEN_LOCAL_TOKEN: token, EDEN_HOME: dir, EDEN_SOURCES_FILE: "explicit.json" };
  expect(localConfig(explicit)).not.toBeNull();
  expect(explicit.EDEN_SOURCES_FILE).toBe("explicit.json");
});

test("eden-local init writes a validated default file source config", () => {
  const dir = mkdtempSync(join(tmpdir(), "eden-local-init-"));
  expect(runLocalInit(["notes"], { EDEN_HOME: dir }, dir)).toBe(0);
  const file = join(dir, "sources.json");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    sources: [{ kind: "file", id: "notes", description: "Local files", paths: [join(dir, "notes")] }],
  });
  expect(staticSpecs(file)).toMatchObject([{ kind: "file", id: "notes", paths: [join(dir, "notes")] }]);
  expect(runLocalInit(["notes"], { EDEN_HOME: dir }, dir)).toBe(2);
  expect(runLocalInit([], { EDEN_HOME: dir }, dir)).toBe(2);
  expect(runLocalInit(["--home"], { EDEN_HOME: dir }, dir)).toBe(2);
});

test("eden-local init writes caller-chosen directory exclusions", () => {
  const dir = mkdtempSync(join(tmpdir(), "eden-local-init-excludes-"));
  expect(runLocalInit(["--force", "--exclude-dir", "build", "notes"], { EDEN_HOME: dir }, dir)).toBe(0);
  expect(JSON.parse(readFileSync(join(dir, "sources.json"), "utf8")).sources[0].excludeDirs).toEqual(["build"]);
  expect(runLocalInit(["--force", "--exclude-dir", "x/y", "notes"], { EDEN_HOME: dir }, dir)).toBe(2);
  expect(runLocalInit(["--force", "--exclude-dir", "--id", "x", "notes"], { EDEN_HOME: dir }, dir)).toBe(2);
});

test("setup refuses an invalid exported upstream rather than masking it with config", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { runLocalSetup } = await import("./local-setup");
  const home = join(mkdtempSync(join(tmpdir(), "eden-setup-bad-upstream-")), "home");
  const env = { EDEN_PROXY_UPSTREAM: "not a url" } as typeof process.env;
  expect(await runLocalSetup(["--home", home], env, { ask: async () => "" })).toBe(2);
});

test("eden-local setup detects llama.cpp by its model-list shape, either key, never an empty one (D2341)", async () => {
  const { UPSTREAM_CANDIDATES } = await import("./local-setup");
  const llamacpp = UPSTREAM_CANDIDATES.find((c) => c.name === "llama.cpp")!;
  expect(llamacpp).toBeDefined();
  // The native answer keys the list `models`; an OpenAI-shaped server keys it `data`. Both are a yes.
  expect(llamacpp.shape({ models: [{ name: "gemma", model: "gemma" }] })).toBe(true);
  expect(llamacpp.shape({ data: [{ id: "gemma" }] })).toBe(true);
  // An empty list is a server without a model: a no, the same as every other candidate.
  expect(llamacpp.shape({ models: [] })).toBe(false);
  expect(llamacpp.shape({ data: [] })).toBe(false);
  expect(llamacpp.shape({ error: "nope" })).toBe(false);
  // No maybe on the commonest dev port: a gated anything answering every path 401 is not evidence of a model.
  expect(llamacpp.maybeOk).toBe(false);
  expect(UPSTREAM_CANDIDATES.find((c) => c.name === "Ollama")!.maybeOk).not.toBe(false);
});
