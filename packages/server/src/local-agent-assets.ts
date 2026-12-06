/**
 * The files `eden-local agent install` writes, embedded in the binary itself: the installer is the
 * binary, so neither a repo checkout nor a release archive is a requirement. The bytes live in
 * local-agent-assets.generated.json (scripts/embed-agent-assets.ts regenerates it; its test fails the
 * check when it is stale) — a JSON import because Bun keeps workspace packages from text-importing
 * across package roots, and the repo's generated-file precedent is JSON.
 */
import assets from "./local-agent-assets.generated.json";

export const CLAUDE_HOOK_PY: string = assets.CLAUDE_HOOK_PY;
export const CLAUDE_MCP_PY: string = assets.CLAUDE_MCP_PY;
export const CURSOR_HOOK_PY: string = assets.CURSOR_HOOK_PY;
export const CURSOR_MCP_PY: string = assets.CURSOR_MCP_PY;
export const WINDSURF_HOOK_PY: string = assets.WINDSURF_HOOK_PY;
export const WINDSURF_MCP_PY: string = assets.WINDSURF_MCP_PY;
export const GEMINI_HOOK_PY: string = assets.GEMINI_HOOK_PY;
export const GEMINI_MCP_PY: string = assets.GEMINI_MCP_PY;
export const QWEN_HOOK_PY: string = assets.QWEN_HOOK_PY;
export const QWEN_MCP_PY: string = assets.QWEN_MCP_PY;
export const PI_INDEX_JS: string = assets.PI_INDEX_JS;
export const OPENCODE_INDEX_JS: string = assets.OPENCODE_INDEX_JS;
export const OPENCLAW_INDEX_JS: string = assets.OPENCLAW_INDEX_JS;
export const OPENCLAW_PLUGIN_JSON: string = assets.OPENCLAW_PLUGIN_JSON;
export const OPENCLAW_PACKAGE_JSON: string = assets.OPENCLAW_PACKAGE_JSON;
export const DEVINCLI_HOOK_PY: string = assets.DEVINCLI_HOOK_PY;
export const DEVINCLI_MCP_PY: string = assets.DEVINCLI_MCP_PY;
// tsgo's JSON-module inference loses this one key on a file this large (tsc sees it fine); the
// generated file is freshness-tested in CI, so the cast is honest.
export const MCPAGENTS_MCP_PY: string = (assets as Record<string, unknown>).MCPAGENTS_MCP_PY as string;
export const GPTME_PLUGIN: Record<string, string> = assets.GPTME_PLUGIN;

/** The whole eden_client package by relative path — the hooks import across it, so partial vendoring
 * is not an option. */
export const CLIENT_PACKAGE: Record<string, string> = assets.CLIENT_PACKAGE;
