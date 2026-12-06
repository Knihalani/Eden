/**
 * Regenerates packages/server/src/local-agent-assets.generated.json: the files `eden-local agent install`
 * writes, inlined as string literals so the compiled binary carries them with no runtime file access
 * (Bun keeps workspace packages from text-importing across package roots, so the bytes are inlined
 * instead). Run after touching examples/claude-code/ or packages/client-python/eden_client/;
 * local-agent-assets.test.ts fails the check when the generated copy is stale.
 */
import { readFileSync, writeFileSync } from "node:fs";

const CLIENT_FILES = [
  "__init__.py",
  "aio.py",
  "claude.py",
  "cursor.py",
  "devincli.py",
  "gemini.py",
  "gptme.py",
  "hermes.py",
  "langchain.py",
  "local.py",
  "model_probe.py",
  "openai_agents.py",
  "qwen.py",
  "windsurf.py",
];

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
