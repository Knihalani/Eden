/**
 * `eden-local agent install <agent>`: the deep integrations, from the binary alone — no repo
 * checkout, no release archive, no pip. Writes the hook/MCP scripts and the vendored client package
 * (embedded in the binary, local-agent-assets.ts), stages its own executable as the sidecar, and
 * merges the hook and MCP entries into the agent's settings.
 *
 * The merge discipline is the python installers' exactly, because the same files are at stake:
 * broken JSON is never clobbered (warned and left), hooks dedupe by command in both the flat and
 * nested shapes, an existing eden MCP entry keeps keys a hosted setup added, and only the files the
 * installer owns are refreshed — sources.json, state and logs are the user's.
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CLAUDE_HOOK_PY, CLAUDE_MCP_PY, CURSOR_HOOK_PY, CURSOR_MCP_PY, CLIENT_PACKAGE } from "./local-agent-assets";

interface AgentSpec {
  /** The home directory's environment overrides, in order; the default is `~/<dir>`. */
  envVars: string[];
  dir: string;
  /** `--<name>-home` the python installers take. */
  flag: string;
  hookPy: string;
  mcpPy: string;
  /** Event name → the hook script's argument. */
  hookEvents: Record<string, string>;
  /** Where hooks merge: flat entries `{command, timeout}` or nested `{matcher, hooks: [{command}]}`. */
  hookShape: "flat" | "nested";
  hooksFile: string;
  /** Where the MCP server registers; `parent-fallback` reads ~/.claude.json beside the home. */
  mcpFile: string;
  mcpInParent?: boolean;
}

const AGENTS: Record<string, AgentSpec> = {
  "claude-code": {
    envVars: ["CLAUDE_HOME", "CLAUDE_CONFIG_DIR"],
    dir: ".claude",
    flag: "--claude-home",
    hookPy: CLAUDE_HOOK_PY,
    mcpPy: CLAUDE_MCP_PY,
    hookEvents: {
      SessionStart: "session_start",
      UserPromptSubmit: "user_prompt_submit",
      PreToolUse: "pre_tool_use",
      PostToolUse: "post_tool_use",
      Stop: "stop",
      SessionEnd: "session_end",
    },
    hookShape: "nested",
    hooksFile: "settings.json",
    mcpFile: ".claude.json",
    mcpInParent: true,
  },
  cursor: {
    envVars: ["CURSOR_HOME"],
    dir: ".cursor",
    flag: "--cursor-home",
    hookPy: CURSOR_HOOK_PY,
    mcpPy: CURSOR_MCP_PY,
    hookEvents: {
      sessionStart: "session_start",
      beforeSubmitPrompt: "before_submit_prompt",
      preToolUse: "pre_tool_use",
      postToolUse: "post_tool_use",
      postToolUseFailure: "post_tool_use_failure",
      afterAgentResponse: "after_agent_response",
      preCompact: "pre_compact",
      sessionEnd: "session_end",
    },
    hookShape: "flat",
    hooksFile: "hooks.json",
    mcpFile: "mcp.json",
  },
};

function readJson(path: string): Record<string, unknown> | null | undefined {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return null; // exists but broken: never clobbered
  }
}

function writeJson(path: string, data: Record<string, unknown>): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  // Owner-only from creation: the content can carry MCP credentials, and a chmod after the write
  // leaves a window any local account in the directory could read through.
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  // Keep the file's permissions across the replace; a new file stays owner-only.
  if (existsSync(path)) chmodSync(tmp, statSync(path).mode & 0o777);
  renameSync(tmp, path);
}

function shlexQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

function mergeHooks(spec: AgentSpec, home: string, dest: string): void {
  const hooksPath = join(home, spec.hooksFile);
  const config = readJson(hooksPath);
  if (config === null) {
    console.error(
      `eden-local agent: warning: ${hooksPath} is not a JSON object; hooks not merged (fix or remove it and re-run)`,
    );
    return;
  }
  const obj = config ?? {};
  if (spec.hookShape === "flat" && obj.version === undefined) obj.version = 1;
  const hooks = (obj.hooks ?? {}) as Record<string, unknown[]>;
  obj.hooks = hooks;
  for (const [event, arg] of Object.entries(spec.hookEvents)) {
    const command = `python3 ${shlexQuote(join(dest, "eden-hook.py"))} ${arg}`;
    const entries = (hooks[event] ?? []) as { command?: string; hooks?: { command?: string }[] }[];
    // Both shapes wherever they appear: a file carried between agents can hold either.
    const commands = entries.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const nested = Array.isArray(entry.hooks) ? entry.hooks.map((h) => h?.command) : [];
      return [entry.command, ...nested].filter((c): c is string => typeof c === "string");
    });
    if (!commands.includes(command)) {
      entries.push(
        spec.hookShape === "flat"
          ? ({ command, timeout: 30 } as never)
          : ({ matcher: "*", hooks: [{ type: "command", command }] } as never),
      );
      hooks[event] = entries;
    }
  }
  writeJson(hooksPath, obj);
}

function mergeMcp(spec: AgentSpec, home: string, dest: string): void {
  const mcpPath =
    spec.mcpInParent && !existsSync(join(home, spec.mcpFile))
      ? join(home, "..", spec.mcpFile)
      : join(home, spec.mcpFile);
  const config = readJson(mcpPath);
  if (config === null) {
    console.error(`eden-local agent: warning: ${mcpPath} is not a JSON object; the eden MCP server was not registered`);
    return;
  }
  const obj = config ?? {};
  const servers = (obj.mcpServers ?? {}) as Record<string, unknown>;
  obj.mcpServers = servers;
  // Merge over an existing entry: a previous install's extra keys (a hosted setup's env) survive
  // a reinstall while command/args refresh.
  const existing = servers.eden;
  const entry = (
    existing && typeof existing === "object" ? { ...(existing as Record<string, unknown>) } : {}
  ) as Record<string, unknown>;
  entry.command = "python3";
  entry.args = [join(dest, "eden-mcp.py")];
  servers.eden = entry;
  writeJson(mcpPath, obj);
}

const agentList = Object.keys(AGENTS).join("|");

export function runLocalAgent(args: string[], env = process.env): number {
  const [sub, agent, ...rest] = args;
  const spec = AGENTS[agent ?? ""];
  if (sub !== "install" || !spec) {
    console.error(`usage: eden-local agent install ${agentList} [--<agent>-home PATH]`);
    return 2;
  }
  // A help flag is a question, never a modification.
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(`usage: eden-local agent install ${agent} [${spec.flag} PATH]
eden-local agent: installs Eden's hooks, MCP server and sidecar into the agent's home
eden-local agent: (default: $${spec.envVars[0]} or ~/${spec.dir}). Re-running refreshes the install;
eden-local agent: existing hooks, MCP servers and the user's own files are left untouched.`);
    return 0;
  }
  let home = "";
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === spec.flag) home = rest[++i] ?? "";
  }
  if (!home) {
    const envHome = spec.envVars.map((v) => env[v]).find((v) => v);
    home = envHome ?? join(homedir(), spec.dir);
  }
  // Absolute before anything is written: the hook and MCP entries outlive this process's cwd.
  home = resolve(home);
  const dest = join(home, "eden");
  mkdirSync(join(dest, "bin"), { recursive: true });
  // Refresh only what this installer owns; sources.json, state/, data/ and logs/ are the user's.
  for (const stale of ["eden-hook.py", "eden-mcp.py"]) rmSync(join(dest, stale), { force: true });
  rmSync(join(dest, "eden_client"), { recursive: true, force: true });
  writeFileSync(join(dest, "eden-hook.py"), spec.hookPy, { mode: 0o755 });
  writeFileSync(join(dest, "eden-mcp.py"), spec.mcpPy, { mode: 0o755 });
  mkdirSync(join(dest, "eden_client"), { recursive: true });
  for (const [name, content] of Object.entries(CLIENT_PACKAGE)) {
    writeFileSync(join(dest, "eden_client", name), content);
  }
  // The client only discovers eden-local.exe/.cmd on Windows — an extensionless file there leaves
  // local mode disabled. Stage beside the target then rename: copying over a still-running detached
  // server fails ETXTBSY on Linux, and a cross-filesystem rename fails EXDEV.
  const binaryName = process.platform === "win32" ? "eden-local.exe" : "eden-local";
  const staged = join(dest, "bin", `.${binaryName}.${process.pid}.tmp`);
  copyFileSync(process.execPath, staged);
  chmodSync(staged, 0o755);
  renameSync(staged, join(dest, "bin", binaryName));
  mergeHooks(spec, home, dest);
  mergeMcp(spec, home, dest);
  console.log(`eden-local agent: installed to ${dest}; hooks registered in ${join(home, spec.hooksFile)}`);
  console.log(`eden-local agent: next — put sources in ${join(dest, "sources.json")} and start a new session`);
  return 0;
}
