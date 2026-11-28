#!/usr/bin/env bun
/**
 * `bun run verify:release` — prove the artifact an integrator receives, not just the binary in dist/: extract the
 * native `eden-local` release archive into scratch space, install its TypeScript SDK tarball into a clean app, copy
 * the embedded example, and run it against the bundled binary. The offline stub must answer with the sample facts.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const outRoot = join(root, "dist", "release", "local");
const osName = process.platform === "win32" ? "windows" : process.platform;

function version(): string {
  const v = JSON.parse(readFileSync(join(root, "packages/client/package.json"), "utf8")).version as string;
  if (!v || v === "0.0.0") throw new Error("@eden/client has no release version");
  return v;
}

async function run(cmd: string[], cwd: string, env: Record<string, string | undefined> = {}) {
  const proc = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code };
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function main(): Promise<void> {
  const v = version();
  const target = `${osName}-${process.arch}`;
  const archive = join(outRoot, `eden-local-${v}-${target}.tar.gz`);
  if (!existsSync(archive)) throw new Error(`${archive} missing — run bun run release:local first`);

  const sums = readFileSync(join(outRoot, "SHA256SUMS"), "utf8");
  const expected = sums
    .split(/\r?\n/)
    .find((line) => line.endsWith(`  ${basename(archive)}`))
    ?.split(" ")[0];
  if (!expected || !/^[0-9a-f]{64}$/.test(expected)) throw new Error(`${basename(archive)} missing from SHA256SUMS`);
  if (sha256(archive) !== expected) throw new Error(`${basename(archive)} does not match SHA256SUMS`);

  const tmp = mkdtempSync(join(tmpdir(), "eden-release-verify-"));
  try {
    let r = await run(["tar", "-xzf", archive], tmp);
    if (r.code !== 0) throw new Error(`tar extract failed: ${r.err}`);
    const release = join(tmp, `eden-local-${v}-${target}`);
    const app = join(tmp, "app");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, "package.json"), '{"name":"eden-release-verify","private":true,"type":"module"}\n');
    const sdks = readdirSync(join(release, "sdk", "typescript")).filter((f) => f.endsWith(".tgz"));
    if (sdks.length !== 1) throw new Error("the release does not carry exactly one TypeScript SDK tarball");
    r = await run(
      ["npm", "install", "--no-audit", "--no-fund", "--ignore-scripts", join(release, "sdk", "typescript", sdks[0]!)],
      app,
    );
    if (r.code !== 0) throw new Error(`npm install of the packed SDK failed: ${r.err}`);
    cpSync(join(release, "example", "agent.ts"), join(app, "agent.ts"));
    cpSync(join(release, "example", "sources.json"), join(app, "sources.json"));
    r = await run([process.execPath, "agent.ts", "move lunch with Priya Raman to Friday"], app, {
      HOME: join(tmp, "home"),
      EDEN_LOCAL_BINARY: join(release, "bin", osName === "windows" ? "eden-local.exe" : "eden-local"),
      EDEN_URL: "",
      OPENAI_API_KEY: "",
      OPENAI_BASE_URL: "",
      AGENT_MODEL: "",
    });
    if (r.code !== 0) throw new Error(`embedded example exited ${r.code}: ${r.err}`);
    if (!r.out.includes("Lunch with Priya Raman") || !r.out.includes("Re: lunch")) {
      throw new Error(`embedded example did not answer with the sample context:\n${r.out}`);
    }
    if (r.err.includes("[eden]")) throw new Error(`embedded example reported an Eden error: ${r.err}`);
    console.log(`verified release artifact ${archive}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

await main();
