/**
 * `eden-local agent install claude-code`: the deep integration, from the binary alone — no repo
 * checkout, no release archive, no pip. Writes the hook/MCP scripts and the vendored client package
 * (embedded in the binary, local-agent-assets.ts), stages its own executable as the sidecar, and
 * merges the hook and MCP entries into Claude Code's settings.
 *
 * The merge discipline is install.py's exactly, because the same files are at stake: broken JSON is
 * never clobbered (warned and left), hooks dedupe by command, an existing eden MCP entry keeps keys a
 * hosted setup added, and only the files this installer owns are refreshed — sources.json, state and
 * logs are the user's.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLAUDE_HOOK_PY, CLAUDE_MCP_PY, CLIENT_PACKAGE } from "./local-agent-assets";

const HOOK_ARGS: Record<string, string> = {
  SessionStart: "session_start",
  UserPromptSubmit: "user_prompt_submit",
  PreToolUse: "pre_tool_use",
  PostToolUse: "post_tool_use",
  Stop: "stop",
  SessionEnd: "session_end",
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
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  // Keep the file's permissions (a bare replace resets them to the umask's); a new file holding
  // hook/MCP settings — which may carry env credentials — starts owner-only.
  chmodSync(tmp, existsSync(path) ? statSync(path).mode & 0o777 : 0o600);
  renameSync(tmp, path);
}

function shlexQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

function mergeSettings(home: string, dest: string): void {
  const settingsPath = join(home, "settings.json");
  const settings = readJson(settingsPath);
  if (settings === null) {
    console.error(
      `eden-local agent: warning: ${settingsPath} is not a JSON object; hooks not merged (fix or remove it and re-run)`,
    );
  } else {
    const obj = settings ?? {};
    const hooks = (obj.hooks ?? {}) as Record<string, unknown[]>;
    obj.hooks = hooks;
    for (const [event, arg] of Object.entries(HOOK_ARGS)) {
      const command = `python3 ${shlexQuote(join(dest, "eden-hook.py"))} ${arg}`;
      const entries = (hooks[event] ?? []) as { hooks?: { command?: string }[] }[];
      const commands = entries.flatMap((entry) =>
        entry && typeof entry === "object" && Array.isArray(entry.hooks) ? entry.hooks.map((h) => h?.command) : [],
      );
      if (!commands.includes(command)) {
        entries.push({ matcher: "*", hooks: [{ type: "command", command }] } as never);
        hooks[event] = entries;
      }
    }
    writeJson(settingsPath, obj);
  }

  // MCP servers live in ~/.claude.json (Claude Code's own `claude mcp add` writes there).
  const claudeJson = existsSync(join(home, ".claude.json"))
    ? join(home, ".claude.json")
    : join(home, "..", ".claude.json");
  const config = readJson(claudeJson);
  if (config === null) {
    console.error(
      `eden-local agent: warning: ${claudeJson} is not a JSON object; the eden MCP server was not registered`,
    );
  } else {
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
    writeJson(claudeJson, obj);
  }
}

export function runLocalAgent(args: string[], env = process.env): number {
  const [sub, agent, ...rest] = args;
  if (sub !== "install" || agent !== "claude-code") {
    console.error("usage: eden-local agent install claude-code [--claude-home PATH]");
    return 2;
  }
  let home = "";
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--claude-home") home = rest[++i] ?? "";
  }
  if (!home) {
    const envHome = env.CLAUDE_HOME ?? env.CLAUDE_CONFIG_DIR;
    home = envHome ?? join(homedir(), ".claude");
  }
  const dest = join(home, "eden");
  mkdirSync(join(dest, "bin"), { recursive: true });
  // Refresh only what this installer owns; sources.json, state/, data/ and logs/ are the user's.
  for (const stale of ["eden-hook.py", "eden-mcp.py"]) rmSync(join(dest, stale), { force: true });
  rmSync(join(dest, "eden_client"), { recursive: true, force: true });
  writeFileSync(join(dest, "eden-hook.py"), CLAUDE_HOOK_PY, { mode: 0o755 });
  writeFileSync(join(dest, "eden-mcp.py"), CLAUDE_MCP_PY, { mode: 0o755 });
  mkdirSync(join(dest, "eden_client"), { recursive: true });
  for (const [name, content] of Object.entries(CLIENT_PACKAGE)) {
    writeFileSync(join(dest, "eden_client", name), content);
  }
  // Stage the binary beside itself then rename: copying over a still-running detached server fails
  // ETXTBSY on Linux, and a cross-filesystem rename fails EXDEV.
  const staged = join(dest, "bin", `.eden-local.${process.pid}.tmp`);
  copyFileSync(process.execPath, staged);
  chmodSync(staged, 0o755);
  renameSync(staged, join(dest, "bin", "eden-local"));
  mergeSettings(home, dest);
  console.log(`eden-local agent: installed to ${dest}; hooks registered in ${join(home, "settings.json")}`);
  console.log(
    `eden-local agent: next — put sources in ${join(dest, "sources.json")} and start a new Claude Code session`,
  );
  return 0;
}
