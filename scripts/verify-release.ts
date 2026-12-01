#!/usr/bin/env bun
/**
 * `bun run verify:release` — prove the artifact an integrator receives, not just the binary in dist/: extract the
 * native `eden-local` release archive into scratch space, install its TypeScript SDK tarball into the extracted
 * release, and run the embedded example so it must discover the bundled binary itself. The offline stub must answer
 * with the sample facts.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
    if (!existsSync(join(release, "package.json"))) throw new Error("the release does not carry package.json");
    const sdks = readdirSync(join(release, "sdk", "typescript")).filter((f) => f.endsWith(".tgz"));
    if (sdks.length !== 1) throw new Error("the release does not carry exactly one TypeScript SDK tarball");
    r = await run(["npm", "install", "--no-audit", "--no-fund", "--ignore-scripts"], release);
    if (r.code !== 0) throw new Error(`npm install of the packed SDK failed: ${r.err}`);
    r = await run(
      [process.execPath, join(release, "example", "agent.ts"), "move lunch with Priya Raman to Friday"],
      release,
      {
        HOME: join(tmp, "home"),
        EDEN_EXAMPLE_HOME: join(tmp, "example-home"),
        EDEN_LOCAL_BINARY: "",
        EDEN_URL: "",
        OPENAI_API_KEY: "",
        OPENAI_BASE_URL: "",
        AGENT_MODEL: "",
      },
    );
    if (r.code !== 0) throw new Error(`embedded example exited ${r.code}: ${r.err}`);
    if (!r.out.includes("Lunch with Priya Raman") || !r.out.includes("Re: lunch")) {
      throw new Error(`embedded example did not answer with the sample context:\n${r.out}`);
    }
    if (r.err.includes("[eden]")) throw new Error(`embedded example reported an Eden error: ${r.err}`);
    // Windows Python is often exposed only as the `py` launcher, but a broken launcher must not win over a
    // working python.exe. Probe the tiny command rather than trusting PATH order.
    const pythonCandidates = process.platform === "win32" ? ["py", "python"] : ["python3", "python"];
    const runs = (cmd: string) => {
      try {
        return Bun.spawnSync([cmd, "-c", "pass"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
      } catch {
        return false;
      }
    };
    const python = pythonCandidates.find(runs) ?? pythonCandidates[0]!;
    r = await run([python, join(release, "example", "agent.py"), "move lunch with Priya Raman to Friday"], release, {
      HOME: join(tmp, "home-py"),
      EDEN_EXAMPLE_HOME: join(tmp, "example-home-py"),
      EDEN_LOCAL_BINARY: "",
      EDEN_URL: "",
      OPENAI_API_KEY: "",
      OPENAI_BASE_URL: "",
      AGENT_MODEL: "",
      PYTHONPATH: join(release, "sdk", "python", "eden-client"),
    });
    if (r.code !== 0) throw new Error(`Python embedded example exited ${r.code}: ${r.err}`);
    if (!r.out.includes("Lunch with Priya Raman") || !r.out.includes("Re: lunch")) {
      throw new Error(`Python embedded example did not answer with the sample context:\n${r.out}`);
    }
    if (r.err.includes("[eden]")) throw new Error(`Python embedded example reported an Eden error: ${r.err}`);
    const binary = join(release, "bin", process.platform === "win32" ? "eden-local.exe" : "eden-local");
    r = await run([binary, "doctor", "--no-server", "--json"], release);
    if (r.code !== 0 || !r.out.includes('"findings"')) {
      throw new Error(`release binary doctor failed (${r.code}): ${r.err || r.out.slice(0, 300)}`);
    }
    console.log(`verified release artifact ${archive}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

await main();
