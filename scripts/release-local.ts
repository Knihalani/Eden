#!/usr/bin/env bun
/**
 * `bun run release:local` — the local-first release pipeline (native by default, `--all` for the matrix):
 * compile `eden-local`, smoke-test the native binary, pack the TypeScript SDK, stage the Python SDK and the
 * embedded-agent example, and write one versioned archive per target plus SHA256SUMS under `dist/release/local/`.
 *
 * The command composes the repo's existing builders rather than replacing them: use `build:local`, `verify:local`
 * or `pack:client` directly when iterating on one step; use this once the tree is meant to leave the machine.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { packClient } from "../packages/client/pack";
import { PUBLIC_CLIENT_PACKAGE } from "../packages/client/public-name";
import { stagePythonPackage } from "./python-package";

const root = resolve(import.meta.dir, "..");
const args = new Set(process.argv.slice(2));
const unknown = [...args].filter((a) => !["--", "--all", "--no-verify"].includes(a));
if (unknown.length) throw new Error(`unknown release:local flag(s): ${unknown.join(", ")}`);
const outRoot = join(root, "dist", "release", "local");
const buildOut = join(root, "dist", "local");

async function run(cmd: string[], cwd = root): Promise<void> {
  const proc = Bun.spawn(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if ((await proc.exited) !== 0) throw new Error(`${cmd.join(" ")} failed`);
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function versions(): { sdk: string; python: string; git: string } {
  const sdk = JSON.parse(readFileSync(join(root, "packages/client/package.json"), "utf8")).version as string;
  const python = readFileSync(join(root, "packages/client-python/pyproject.toml"), "utf8").match(
    /^version = "([^"]+)"/m,
  )?.[1];
  if (!sdk || sdk === "0.0.0") throw new Error("@eden/client is still 0.0.0 — set the next release version first");
  if (!python || python === "0.0.0") throw new Error("eden-client is still 0.0.0 — set it with @eden/client");
  if (sdk !== python) throw new Error(`SDK versions differ: npm ${sdk}, PyPI ${python}`);
  const git = Bun.spawnSync(["git", "rev-parse", "--short=9", "HEAD"], { cwd: root }).stdout.toString().trim();
  return { sdk, python, git };
}

function stagePythonSdk(stage: string): void {
  stagePythonPackage(root, join(stage, "sdk", "python", "eden-client"));
}

function stageExample(stage: string): void {
  const src = join(root, "examples", "personal-agent");
  const dest = join(stage, "example");
  mkdirSync(dest, { recursive: true });
  for (const f of ["agent.ts", "agent.py", "sources.json", "README.md", "data"]) {
    const from = join(src, f);
    if (!existsSync(from)) continue;
    if (f === "agent.ts") {
      // The checkout imports the workspace name; the release installs the registry package.
      const text = readFileSync(from, "utf8").replaceAll('from "@eden/client"', `from "${PUBLIC_CLIENT_PACKAGE}"`);
      writeFileSync(join(dest, f), text);
    } else {
      cpSync(from, join(dest, f), { recursive: true });
    }
  }
}

async function npmTarball(version: string): Promise<string> {
  const packed = await packClient(join(outRoot, "npm-package"));
  mkdirSync(join(outRoot, "tarballs"), { recursive: true });
  await run(["npm", "pack", "--pack-destination", join(outRoot, "tarballs")], packed);
  const found = readdirSync(join(outRoot, "tarballs")).find((f) => f.endsWith(".tgz"));
  if (!found) throw new Error("npm pack produced no tarball");
  return join(outRoot, "tarballs", found);
}

function installDoc(version: string, target: string, sdkFile: string): string {
  return `# Eden local release ${version}

Eden runs on the user's device. The agent owns the sidecar; Eden never needs a hosted account.

## Contents

- \`bin/eden-local\` — the standalone context-partner runtime
- \`sdk/typescript/${sdkFile}\` — TypeScript/JavaScript SDK (\`npm install ./path.tgz\`)
- \`sdk/python/eden-client/\` — Python SDK source (\`pip install ./sdk/python/eden-client\`)
- \`example/\` — a minimal embedded personal-agent loop

## The zero-config path — use your existing agent

No SDK, no code: \`bin/eden-local\` puts itself between any OpenAI/Anthropic-compatible agent and its model.

\`\`\`sh
./bin/eden-local proxy
\`\`\`

The first run sets itself up: it generates the local token, detects Ollama or LM Studio (or says exactly how
to install Ollama), and on a terminal asks which folders Eden may read. Then it listens on
\`http://127.0.0.1:8791/v1\` — point the agent's model base URL there (for example
\`OPENAI_BASE_URL=http://127.0.0.1:8791/v1\`, or \`ANTHROPIC_BASE_URL=http://127.0.0.1:8791\` for claude-code)
with header \`x-eden-user-id: <anything>\`. Every model call now carries the user's context, and bulky
tool output compresses before it bills again. Rerun \`./bin/eden-local setup\` after installing a model
runtime or to re-detect; \`./bin/eden-local init <path…>\` adds more sources any time.

## Run the example

Needs [Bun](https://bun.sh) 1.4+:

\`\`\`sh
tar -xzf eden-local-${version}-${target}.tar.gz
cd eden-local-${version}-${target}
npm install
bun example/agent.ts "move lunch with Priya Raman to Friday"
\`\`\`

Or the Python form (no Bun needed for the agent itself):

\`\`\`sh
pip install ./sdk/python/eden-client
python3 example/agent.py "move lunch with Priya Raman to Friday"
\`\`\`

## TypeScript quick start

The example's \`package.json\` already depends on the SDK tarball. In your own app, install it with
\`npm install /path/to/${sdkFile}\`.

\`\`\`ts
import { startLocalEden, withContext } from "@knihalani/eden-client";

const started = await startLocalEden(["./bin/eden-local"], {
  home: "./.eden",
  sourcePaths: ["./notes", "./docs/**/*.md"],
  modelBaseUrl: "http://localhost:11434/v1", // optional: Ollama, LM Studio, vLLM…
  model: "qwen3:4b-instruct",
  userId: "me",
  sessionId: crypto.randomUUID(),
});
if (!started) throw new Error("eden-local did not start");
const eden = started.client; // call started.close() when your app exits
\`\`\`

Then follow \`example/agent.ts\`: observe events, pass \`withContext\` before each model call, expose \`ask_context\`,
and wrap acting tools with \`guardTools\`. \`example/sources.json\` shows the local-file source format over the example's
own \`example/data\` directory. Run \`./bin/eden-local doctor --url http://127.0.0.1:8790\` against the sidecar
to check the integration's reporting, waiting and acting-tool checks. See the repository's docs/INTEGRATION.md for
the full contract.

## Python quick start

\`\`\`sh
pip install ./sdk/python/eden-client
\`\`\`

\`\`\`python
from eden_client import eden_id
from eden_client import start_local_eden

started = start_local_eden(
    "./bin/eden-local",
    "./.eden",
    source_paths=["./notes", "./docs/**/*.md"],
    model_base_url="http://localhost:11434/v1",  # optional: Ollama, LM Studio, vLLM…
    model="qwen3:4b-instruct",
    user_id=eden_id(user.email),
    session_id=eden_id(chat.id),
)
if started is None:
    raise RuntimeError("eden-local did not start")
eden = started.client  # call started.close() when your app exits
\`\`\`

The Python package includes the same fail-open one-call local-sidecar owner as the TypeScript SDK.
`;
}

async function main(): Promise<void> {
  const version = versions();
  rmSync(outRoot, { recursive: true, force: true });
  rmSync(buildOut, { recursive: true, force: true });
  mkdirSync(outRoot, { recursive: true });

  await run([process.execPath, "scripts/build-local.ts", ...(args.has("--all") ? ["--all"] : [])]);
  if (!args.has("--no-verify")) await run([process.execPath, "scripts/verify-local.ts"]);
  const sdkTgz = await npmTarball(version.sdk);

  const binaries = readdirSync(buildOut).filter((f) => f.startsWith("eden-local-"));
  if (binaries.length === 0) throw new Error(`no eden-local binaries in ${buildOut}`);
  const sums: string[] = [];
  const artifacts: string[] = [];
  for (const binary of binaries.sort()) {
    const target = binary.replace(/^eden-local-/, "").replace(/\.exe$/, "");
    const name = `eden-local-${version.sdk}-${target}`;
    const stage = join(outRoot, "stage", name);
    mkdirSync(join(stage, "bin"), { recursive: true });
    cpSync(join(buildOut, binary), join(stage, "bin", binary.endsWith(".exe") ? "eden-local.exe" : "eden-local"));
    mkdirSync(join(stage, "sdk", "typescript"), { recursive: true });
    cpSync(sdkTgz, join(stage, "sdk", "typescript", basename(sdkTgz)));
    stagePythonSdk(stage);
    stageExample(stage);
    writeFileSync(
      join(stage, "package.json"),
      `${JSON.stringify(
        {
          name: "eden-local-example",
          version: version.sdk,
          private: true,
          type: "module",
          dependencies: { [PUBLIC_CLIENT_PACKAGE]: `file:./sdk/typescript/${basename(sdkTgz)}` },
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(join(stage, "GETTING-STARTED.md"), installDoc(version.sdk, target, basename(sdkTgz)));
    writeFileSync(join(stage, "VERSION"), `${version.sdk}\n${version.git}\n`);

    const archive = join(outRoot, `${name}.tar.gz`);
    await run(["tar", "-C", join(outRoot, "stage"), "-czf", archive, name]);
    artifacts.push(archive);
    sums.push(`${sha256(archive)}  ${basename(archive)}`);
  }
  writeFileSync(join(outRoot, "SHA256SUMS"), `${sums.join("\n")}\n`);
  writeFileSync(
    join(outRoot, "install-eden-local.sh"),
    readFileSync(join(root, "scripts", "install-local.sh"), "utf8").replaceAll("\r\n", "\n"),
    { mode: 0o755 },
  );
  writeFileSync(
    join(outRoot, "install-eden-local.ps1"),
    readFileSync(join(root, "scripts", "install-local.ps1"), "utf8").replaceAll("\r\n", "\n"),
  );
  writeFileSync(
    join(outRoot, "manifest.json"),
    `${JSON.stringify({ version: version.sdk, git: version.git, artifacts: artifacts.map((a) => basename(a)) }, null, 2)}\n`,
  );
  rmSync(join(outRoot, "stage"), { recursive: true, force: true });
  rmSync(join(outRoot, "npm-package"), { recursive: true, force: true });
  rmSync(join(outRoot, "tarballs"), { recursive: true, force: true });
  console.log(`release:local complete: ${outRoot}`);
  for (const artifact of artifacts) console.log(`  ${artifact}`);
  console.log("  SHA256SUMS");
  if (!args.has("--no-verify")) await run([process.execPath, "scripts/verify-release.ts"]);
}

await main();
