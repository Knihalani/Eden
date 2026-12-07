/**
 * Regenerates packages/server/src/local-agent-assets.generated.json: the files `eden-local agent install`
 * writes, inlined as string literals so the compiled binary carries them with no runtime file access
 * (Bun keeps workspace packages from text-importing across package roots, so the bytes are inlined
 * instead). Run after touching examples/claude-code/ or packages/client-python/eden_client/;
 * local-agent-assets.test.ts fails the check when the generated copy is stale.
 */
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const CLIENT_FILES = [
  "__init__.py",
  "aio.py",
  "claude.py",
  "checks.py",
  "cursor.py",
  "devincli.py",
  "gemini.py",
  "gptme.py",
  "hermes.py",
  "keys.py",
  "langchain.py",
  "local.py",
  "model_probe.py",
  "openai_agents.py",
  "py.typed",
  "qwen.py",
  "windsurf.py",
];

function buildBundle(entry: string): string {
  const work = mkdtempSync(join(tmpdir(), "eden-embed-"));
  try {
    const out = join(work, "bundle.js");
    const proc = spawnSync("bun", ["build", "--target=node", `--outfile=${out}`, entry], {
      encoding: "utf8",
    });
    if (proc.status !== 0) throw new Error(`bun build ${entry} failed: ${proc.stderr}`);
    // Bun names hoisted and isolated installs differently in bundle provenance comments; the vendored bytes
    // must not churn (or fail freshness) because the checkout was linked one way or the other.
    return readFileSync(out, "utf8").replace(/node_modules\/\.bun\/[^/]+\/node_modules\//g, "node_modules/");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function generate(): string {
  const out: Record<string, unknown> = {
    CLAUDE_HOOK_PY: readFileSync("examples/claude-code/eden-hook.py", "utf8"),
    CLAUDE_MCP_PY: readFileSync("examples/claude-code/eden-mcp.py", "utf8"),
    CURSOR_HOOK_PY: readFileSync("examples/cursor/eden-hook.py", "utf8"),
    CURSOR_MCP_PY: readFileSync("examples/cursor/eden-mcp.py", "utf8"),
    WINDSURF_HOOK_PY: readFileSync("examples/windsurf/eden-hook.py", "utf8"),
    WINDSURF_MCP_PY: readFileSync("examples/windsurf/eden-mcp.py", "utf8"),
    GEMINI_HOOK_PY: readFileSync("examples/gemini-cli/eden-hook.py", "utf8"),
    GEMINI_MCP_PY: readFileSync("examples/gemini-cli/eden-mcp.py", "utf8"),
    QWEN_HOOK_PY: readFileSync("examples/qwen-code/eden-hook.py", "utf8"),
    QWEN_MCP_PY: readFileSync("examples/qwen-code/eden-mcp.py", "utf8"),
    // The TS-plugin agents ship their extension as one bundled file: bun build at embed time, the
    // same build the python installers run — the binary carries the result, so neither bun nor a
    // checkout is needed at install time.
    PI_INDEX_JS: buildBundle("examples/pi/eden.ts"),
    OPENCODE_INDEX_JS: buildBundle("examples/opencode/eden.ts"),
    OPENCLAW_INDEX_JS: buildBundle("examples/openclaw/eden.ts"),
    OPENCLAW_PLUGIN_JSON: readFileSync("examples/openclaw/openclaw.plugin.json", "utf8"),
    OPENCLAW_PACKAGE_JSON: readFileSync("examples/openclaw/package.json", "utf8"),
    DEVINCLI_HOOK_PY: readFileSync("examples/devin-cli/eden-hook.py", "utf8"),
    DEVINCLI_MCP_PY: readFileSync("examples/devin-cli/eden-mcp.py", "utf8"),
    MCPAGENTS_MCP_PY: readFileSync("examples/mcp-agents/eden-mcp.py", "utf8"),
    GPTME_PLUGIN: Object.fromEntries(
      ["__init__.py", "hooks/eden.py", "tools/eden.py"].map((name) => [
        name,
        readFileSync(`examples/gptme/plugin/eden/${name}`, "utf8"),
      ]),
    ),
    CLIENT_PACKAGE: Object.fromEntries(
      CLIENT_FILES.map((name) => [name, readFileSync(`packages/client-python/eden_client/${name}`, "utf8")]),
    ),
  };
  return `${JSON.stringify(out)}\n`;
}

if (import.meta.main) {
  writeFileSync("packages/server/src/local-agent-assets.generated.json", generate());
  console.log("embedded agent assets regenerated");
}
