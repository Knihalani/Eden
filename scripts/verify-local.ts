// `bun run verify:local` — smoke-test the native eden-local binary in dist/local/ (A1).
// Spawns it with a token, expects EDEN_LOCAL_READY, then a 200/401 pair on /v1/whoami.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const osName = process.platform === "win32" ? "windows" : process.platform;
const bin = join(root, "dist", "local", `eden-local-${osName}-${process.arch}${osName === "windows" ? ".exe" : ""}`);
if (!existsSync(bin)) throw new Error(`${bin} not built — run \`bun run build:local\` first`);

const version = JSON.parse(readFileSync(join(root, "packages/client/package.json"), "utf8")).version as string;
const versionOut = Bun.spawnSync([bin, "--version"]).stdout.toString().trim();
if (versionOut !== `eden-local ${version}`) throw new Error(`unexpected --version output: ${versionOut}`);

// The proxy subcommand is bundled into the same binary: a first run with no upstream anywhere turns into
// setup, which exits 1 naming the fix (EDEN_PROXY_UPSTREAM among the guidance, on stdout), and with an
// upstream set the proxy must reach its listening line. A failure here means the compiled artifact
// silently dropped the proxy module.
{
  // The first-run shape is machine-dependent now: with no upstream anywhere setup runs inline, and what
  // happens next is the machine's business — a host with no model server exits 1 naming the fix, a host
  // running Ollama detects it and the proxy starts. Both prove the bundled proxy module boots; the smoke
  // accepts either, where a synchronous wait for the exit would hang exactly on the machines most likely
  // to run a release build. stdin stays ignored so a terminal never answers setup's prompts here.
  const noUpstreamHome = mkdtempSync(join(tmpdir(), "eden-proxy-empty-home-"));
  const noUpstream = Bun.spawn([bin, "proxy"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, EDEN_PROXY_UPSTREAM: "", HOME: noUpstreamHome, EDEN_HOME: noUpstreamHome },
  });
  try {
    let firstChunk = "";
    const pump = async (stream: ReadableStream<Uint8Array>) => {
      const reader = stream.getReader();
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        firstChunk += new TextDecoder().decode(r.value);
      }
    };
    void pump(noUpstream.stdout as ReadableStream<Uint8Array>);
    void pump(noUpstream.stderr as ReadableStream<Uint8Array>);
    const deadline = Date.now() + 12_000;
    while (
      Date.now() < deadline &&
      !firstChunk.includes("EDEN_PROXY_UPSTREAM") &&
      !firstChunk.includes("eden proxy on http")
    ) {
      await Bun.sleep(100);
    }
    const booted = firstChunk.includes("EDEN_PROXY_UPSTREAM") || firstChunk.includes("eden proxy on http");
    if (!booted) {
      throw new Error(`proxy without upstream: no boot evidence in output: ${firstChunk.slice(0, 200)}`);
    }
  } finally {
    noUpstream.kill();
    await noUpstream.exited.catch(() => undefined);
  }
  const proxyPort = 18000 + Math.floor(Math.random() * 2000);
  // A seeded home keeps the first-run auto-setup out of this smoke (and out of the operator's real
  // ~/.eden); EDEN_PROXY_SERVE=0 keeps auto-serve out, whatever the shell exports.
  const bootHome = mkdtempSync(join(tmpdir(), "eden-proxy-boot-home-"));
  writeFileSync(join(bootHome, "token"), `${randomBytes(24).toString("hex")}\n`, { mode: 0o600 });
  const proxyChild = Bun.spawn([bin, "proxy"], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      EDEN_PROXY_UPSTREAM: "http://127.0.0.1:1/v1",
      PROXY_PORT: String(proxyPort),
      EDEN_HOME: bootHome,
      EDEN_PROXY_SERVE: "0",
      EDEN_API_KEY: "",
      EDEN_LOCAL_TOKEN: "",
    },
  });
  try {
    const reader = (proxyChild.stdout as ReadableStream<Uint8Array>).getReader();
    const first = await Promise.race([
      reader.read().then((r) => new TextDecoder().decode(r.value)),
      Bun.sleep(10000).then(() => {
        throw new Error("proxy ready timeout");
      }),
    ]);
    if (!first.includes("eden proxy on http://")) throw new Error(`unexpected proxy first line: ${first}`);
  } finally {
    proxyChild.kill();
    await proxyChild.exited.catch(() => undefined);
  }

  // Auto-serve: with a token but no runtime running, the proxy boots eden-local serve itself, on the EDEN_URL
  // port, and the runtime dies with the proxy through the stdin ownership pipe.
  const servePort = 20000 + Math.floor(Math.random() * 2000);
  const proxyPort2 = proxyPort + 4000;
  const serveHome = mkdtempSync(join(tmpdir(), "eden-proxy-autoserve-"));
  const serveToken = `local_${randomBytes(24).toString("hex")}`;
  // The token already persisted, or the first run would detour into setup before serving at all.
  writeFileSync(join(serveHome, "token"), `${serveToken}\n`, { mode: 0o600 });
  const autoChild = Bun.spawn([bin, "proxy"], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      EDEN_PROXY_UPSTREAM: "http://127.0.0.1:1/v1",
      PROXY_PORT: String(proxyPort2),
      EDEN_URL: `http://127.0.0.1:${servePort}`,
      EDEN_API_KEY: serveToken,
      EDEN_LOCAL_TOKEN: "",
      EDEN_HOME: serveHome,
      EDEN_LOCAL_STATE_DIR: serveHome,
      HOME: serveHome,
    },
  });
  try {
    const reader = (autoChild.stdout as ReadableStream<Uint8Array>).getReader();
    const first = await Promise.race([
      reader.read().then((r) => new TextDecoder().decode(r.value)),
      Bun.sleep(25000).then(() => {
        throw new Error("auto-serve proxy ready timeout");
      }),
    ]);
    if (!first.includes("eden proxy on http://")) throw new Error(`unexpected auto-serve proxy first line: ${first}`);
    const health = await fetch(`http://127.0.0.1:${servePort}/healthz`).then(
      (r) => r.status,
      () => 0,
    );
    if (health !== 200) throw new Error(`auto-spawned runtime healthz: ${health}`);
  } finally {
    autoChild.kill();
    await autoChild.exited.catch(() => undefined);
  }
  // The runtime's lifetime is the proxy's: once the proxy is gone, its port must be too.
  await Bun.sleep(1500);
  const gone = await fetch(`http://127.0.0.1:${servePort}/healthz`).then(
    (r) => r.status,
    () => 0,
  );
  if (gone !== 0) throw new Error(`auto-spawned runtime outlived its proxy: healthz ${gone}`);

  // The zero-environment path a user gets from `eden-local setup`: token, sources and upstream persisted in the
  // home, then `eden-local proxy` alone boots the whole stack. No EDEN_* variable is needed at all.
  const zeroHome = mkdtempSync(join(tmpdir(), "eden-zero-env-"));
  mkdirSync(join(zeroHome, "notes"), { recursive: true });
  writeFileSync(join(zeroHome, "notes", "n.md"), "Dana Lee wants 12% off.");
  const setup = Bun.spawnSync([bin, "setup", "--home", zeroHome, join(zeroHome, "notes")], {
    env: { ...process.env, HOME: zeroHome, EDEN_HOME: zeroHome, EDEN_PROXY_UPSTREAM: "http://127.0.0.1:1/v1" },
  });
  if (setup.exitCode !== 0) throw new Error(`setup: exit ${setup.exitCode}: ${setup.stderr.toString().slice(0, 200)}`);
  const zeroServePort = 22000 + Math.floor(Math.random() * 1500);
  const zeroChild = Bun.spawn([bin, "proxy"], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      HOME: zeroHome,
      EDEN_HOME: zeroHome,
      EDEN_URL: `http://127.0.0.1:${zeroServePort}`,
      PROXY_PORT: String(proxyPort + 6000),
      // Mask everything the zero-environment path must not need.
      EDEN_API_KEY: "",
      EDEN_LOCAL_TOKEN: "",
      EDEN_LOCAL: "",
      EDEN_PROXY_UPSTREAM: "",
      EDEN_SOURCES_FILE: "",
    },
  });
  try {
    const reader = (zeroChild.stdout as ReadableStream<Uint8Array>).getReader();
    const first = await Promise.race([
      reader.read().then((r) => new TextDecoder().decode(r.value)),
      Bun.sleep(25000).then(() => {
        throw new Error("zero-env proxy ready timeout");
      }),
    ]);
    if (!first.includes("eden proxy on http://")) throw new Error(`unexpected zero-env first line: ${first}`);
    const health = await fetch(`http://127.0.0.1:${zeroServePort}/healthz`).then(
      (r) => r.status,
      () => 0,
    );
    if (health !== 200) throw new Error(`zero-env runtime healthz: ${health}`);
    // The persisted token — never the environment — authenticates the API the proxy talks to.
    const token = readFileSync(join(zeroHome, "token"), "utf8").trim();
    const who = await fetch(`http://127.0.0.1:${zeroServePort}/v1/whoami`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ tenantId: "local", userId: "u1", sessionId: "s1" }),
    }).then(
      (r) => r.status,
      () => 0,
    );
    if (who !== 200) throw new Error(`zero-env token auth: ${who}`);
  } finally {
    zeroChild.kill();
    await zeroChild.exited.catch(() => undefined);
  }
}

// A random token: a fixed one would hand every process on the machine the daemon's credential.
const token = `local_${randomBytes(24).toString("hex")}`;
// The smoke test is not the operator's Eden: never let an inherited EDEN_HOME or EDEN_LOCAL_STATE_DIR make it
// write a persistence key or open frozen state in a real server's home.
const state = mkdtempSync(join(tmpdir(), "eden-local-verify-"));
const env = {
  ...process.env,
  EDEN_LOCAL: "1",
  EDEN_LOCAL_TOKEN: token,
  EDEN_HOME: state,
  EDEN_LOCAL_STATE_DIR: state,
};
const child = Bun.spawn([bin], {
  stdin: "pipe",
  stdout: "pipe",
  stderr: "pipe",
  env,
});
try {
  const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
  const first = await Promise.race([
    reader.read().then((r) => new TextDecoder().decode(r.value)),
    Bun.sleep(20000).then(() => {
      throw new Error("ready timeout");
    }),
  ]);
  if (!/^EDEN_LOCAL_READY [0-9]+/.test(first)) throw new Error(`unexpected first line: ${first}`);
  const base = `http://127.0.0.1:${first.trim().split(" ")[1]}`;
  const post = (auth: string) =>
    fetch(base + "/v1/whoami", {
      method: "POST",
      headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
      body: JSON.stringify({ tenantId: "local", userId: "u1", sessionId: "s1" }),
    });
  if ((await post("")).status !== 401 || (await post(token)).status !== 200) {
    throw new Error("auth check failed");
  }
  (child.stdin as import("bun").FileSink).end();
  if ((await child.exited) !== 0) throw new Error("did not exit 0 on stdin EOF");
  console.log(`verified ${bin}`);
} finally {
  child.kill();
  await child.exited.catch(() => undefined);
  rmSync(state, { recursive: true, force: true });
}
