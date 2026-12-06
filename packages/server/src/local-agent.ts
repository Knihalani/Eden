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
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  CLAUDE_HOOK_PY,
  CLAUDE_MCP_PY,
  CURSOR_HOOK_PY,
  CURSOR_MCP_PY,
  WINDSURF_HOOK_PY,
  WINDSURF_MCP_PY,
  GEMINI_HOOK_PY,
  GEMINI_MCP_PY,
  QWEN_HOOK_PY,
  QWEN_MCP_PY,
  PI_INDEX_JS,
  OPENCODE_INDEX_JS,
  OPENCLAW_INDEX_JS,
  OPENCLAW_PLUGIN_JSON,
  OPENCLAW_PACKAGE_JSON,
  DEVINCLI_HOOK_PY,
  DEVINCLI_MCP_PY,
  GPTME_PLUGIN,
  CLIENT_PACKAGE,
} from "./local-agent-assets";
import { localMcpAgentsMain, MCP_AGENTS } from "./local-mcp-agents";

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
  /** Where hooks merge: flat entries `{command, timeout}`, nested `{matcher, hooks: [{command}]}`,
   * or windsurf's `{bash}` list — one command for every event, replaced rather than deduped (its
   * payloads carry agent_action_name; the installer's contract is refresh-in-place). */
  hookShape: "flat" | "nested" | "bash";
  hooksFile: string;
  /** Where the MCP server registers; `parent-fallback` reads ~/.claude.json beside the home. When it
   * equals hooksFile (gemini, qwen) both merge into the one settings file. */
  mcpFile: string;
  mcpInParent?: boolean;
  /** The settings file may carry // and block comments: parse tolerantly, keep the commented original
   * beside the rewritten plain-JSON file. */
  jsonc?: boolean;
  /** Nested hook entries carry this matcher — "*" matches all literally, "" where the matcher is a
   * regex (Devin). */
  matcher?: string;
  /** Windsurf's hooks.json IS the events map: the lists sit at the top level, not under "hooks". */
  topLevelEvents?: boolean;
  /** Extension agents (pi) install one bundled file into their extensions directory and merge nothing:
   * the host discovers the extension itself. The value is the embedded bundle and the home-relative
   * destination directory. */
  extension?: {
    bundle: string;
    dir: string;
    /** Manifest files the host needs beside the bundle, by destination name. */
    extraFiles?: Record<string, string>;
    /** openclaw: enable the plugin and grant conversation access in <home>/openclaw.json. */
    mergeGrant?: string;
    /** opencode's plugin loader globs only top-level plugins/*.{ts,js}: the bundle lands as this
     * filename beside the destination directory, which then holds just the binary. */
    flatBundle?: string;
  };
  /** When the extension reads sources from somewhere other than <home>/eden/sources.json (pi's
   * bundle reads ~/.pi whatever the install home), the guidance must name where it actually looks. */
  sourcesNote?: string;
  /** Home resolution is XDG-aware (opencode): XDG_CONFIG_HOME wins over the default dir. */
  xdgConfig?: boolean;
  /** gptme's shape: a python plugin tree plus the vendored client under vendor/, the whole plugin
   * directory installer-owned (sources live outside it) so a reinstall replaces it wholesale. */
  pluginTree?: { files: Record<string, string>; dir: string };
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
  windsurf: {
    envVars: ["WINDSURF_HOME", "CODEIUM_WINDSURF_HOME"],
    dir: ".codeium/windsurf",
    flag: "--windsurf-home",
    hookPy: WINDSURF_HOOK_PY,
    mcpPy: WINDSURF_MCP_PY,
    hookEvents: {
      pre_user_prompt: "",
      pre_run_command: "",
      pre_write_code: "",
      pre_read_code: "",
      pre_mcp_tool_use: "",
      post_run_command: "",
      post_write_code: "",
      post_read_code: "",
      post_mcp_tool_use: "",
      post_cascade_response: "",
    },
    hookShape: "bash",
    hooksFile: "hooks.json",
    mcpFile: "mcp_config.json",
    topLevelEvents: true,
  },
  "gemini-cli": {
    envVars: ["GEMINI_CLI_HOME"],
    dir: ".gemini",
    flag: "--gemini-home",
    hookPy: GEMINI_HOOK_PY,
    mcpPy: GEMINI_MCP_PY,
    hookEvents: {
      SessionStart: "session_start",
      BeforeAgent: "before_agent",
      BeforeTool: "before_tool",
      AfterTool: "after_tool",
      AfterAgent: "after_agent",
      PreCompress: "pre_compress",
      SessionEnd: "session_end",
    },
    hookShape: "nested",
    hooksFile: "settings.json",
    mcpFile: "settings.json",
    jsonc: true,
  },
  "qwen-code": {
    envVars: ["QWEN_CODE_HOME", "QWEN_CLI_HOME"],
    dir: ".qwen",
    flag: "--qwen-home",
    hookPy: QWEN_HOOK_PY,
    mcpPy: QWEN_MCP_PY,
    hookEvents: {
      SessionStart: "session_start",
      UserPromptSubmit: "user_prompt_submit",
      PreToolUse: "pre_tool_use",
      PostToolUse: "post_tool_use",
      PostToolUseFailure: "post_tool_use_failure",
      Stop: "stop",
      PreCompact: "pre_compact",
      SessionEnd: "session_end",
    },
    hookShape: "nested",
    hooksFile: "settings.json",
    mcpFile: "settings.json",
    jsonc: true,
  },
  pi: {
    envVars: ["PI_HOME"],
    dir: ".pi",
    flag: "--pi-home",
    hookPy: "",
    mcpPy: "",
    hookEvents: {},
    hookShape: "nested",
    hooksFile: "",
    mcpFile: "",
    extension: { bundle: PI_INDEX_JS, dir: "agent/extensions/eden" },
    // Pi's bundle resolves its surface against ~/.pi whatever the install home — the guidance must
    // send sources where they are actually read, or a custom-home install silently sees nothing.
    sourcesNote: "~/.pi/eden/sources.json (or set EDEN_SOURCES_FILE)",
  },
  opencode: {
    envVars: ["OPENCODE_HOME"],
    dir: ".config/opencode",
    flag: "--opencode-home",
    hookPy: "",
    mcpPy: "",
    hookEvents: {},
    hookShape: "nested",
    hooksFile: "",
    mcpFile: "",
    extension: { bundle: OPENCODE_INDEX_JS, dir: "plugins/eden", flatBundle: "eden.js" },
    xdgConfig: true,
  },
  openclaw: {
    envVars: ["OPENCLAW_HOME"],
    dir: ".openclaw",
    flag: "--openclaw-home",
    hookPy: "",
    mcpPy: "",
    hookEvents: {},
    hookShape: "nested",
    hooksFile: "",
    mcpFile: "",
    extension: {
      bundle: OPENCLAW_INDEX_JS,
      dir: "extensions/eden",
      extraFiles: { "openclaw.plugin.json": OPENCLAW_PLUGIN_JSON, "package.json": OPENCLAW_PACKAGE_JSON },
      mergeGrant: "openclaw.json",
    },
  },
  "devin-cli": {
    envVars: ["DEVIN_CLI_HOME"],
    dir: ".config/devin",
    flag: "--devin-home",
    hookPy: DEVINCLI_HOOK_PY,
    mcpPy: DEVINCLI_MCP_PY,
    hookEvents: {
      SessionStart: "session_start",
      UserPromptSubmit: "user_prompt_submit",
      PreToolUse: "pre_tool_use",
      PostToolUse: "post_tool_use",
      PostCompaction: "post_compaction",
      SessionEnd: "session_end",
    },
    hookShape: "nested",
    matcher: "",
    hooksFile: "config.json",
    mcpFile: "mcp_config.json",
    jsonc: true,
    xdgConfig: true,
  },
  gptme: {
    envVars: ["GPTME_HOME"],
    dir: ".config/gptme",
    flag: "--gptme-home",
    hookPy: "",
    mcpPy: "",
    hookEvents: {},
    hookShape: "nested",
    hooksFile: "",
    mcpFile: "",
    pluginTree: { files: GPTME_PLUGIN, dir: "plugins/eden" },
    xdgConfig: true,
  },
};

function stripJsonc(text: string): string {
  // Comments outside strings only: a scan that never cuts a // or /* inside a quoted value.
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += c;
  }
  return out;
}

function readJson(
  path: string,
  jsonc = false,
): { data: Record<string, unknown> | null | undefined; hadComments: boolean } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { data: undefined, hadComments: false };
    return { data: null, hadComments: false };
  }
  const asObject = (raw: unknown) =>
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  try {
    return { data: asObject(JSON.parse(text)), hadComments: false };
  } catch {
    if (!jsonc) return { data: null, hadComments: false };
    try {
      return { data: asObject(JSON.parse(stripJsonc(text))), hadComments: true };
    } catch {
      return { data: null, hadComments: false }; // exists but broken: never clobbered
    }
  }
}

function writeJson(path: string, data: Record<string, unknown>): void {
  // Dotfiles managers often symlink agent settings into place: update the target atomically rather
  // than severing the link by renaming over it.
  let target = path;
  try {
    target = realpathSync(path);
  } catch {
    /* Missing or dangling: write the path itself. */
  }
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  // Owner-only from creation: the content can carry MCP credentials, and a chmod after the write
  // leaves a window any local account in the directory could read through.
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  // Keep the file's permissions across the replace; a new file stays owner-only.
  if (existsSync(target)) chmodSync(tmp, statSync(target).mode & 0o777);
  renameSync(tmp, target);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function copyPreservingMode(source: string, dest: string): void {
  if (existsSync(dest)) return; // A backup is the user's file too: the first one is never overwritten.
  writeFileSync(dest, readFileSync(source), { mode: statSync(source).mode & 0o777 });
}

function shlexQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

function stageBinaryOutside(destRoot: string): { cleanup(): void; copyInto(target: string): void } {
  const binaryName = process.platform === "win32" ? "eden-local.exe" : "eden-local";
  // A fresh install's home may not exist yet — the stage copy is the first write into it.
  mkdirSync(destRoot, { recursive: true });
  const staged = join(destRoot, `.eden-local-stage-${process.pid}.tmp`);
  copyFileSync(process.execPath, staged);
  chmodSync(staged, 0o755);
  return {
    cleanup() {
      rmSync(staged, { force: true });
    },
    copyInto(target: string) {
      const inner = join(target, `.${binaryName}.${process.pid}.tmp`);
      mkdirSync(target, { recursive: true });
      copyFileSync(staged, inner);
      chmodSync(inner, 0o755);
      renameSync(inner, join(target, binaryName));
    },
  };
}

/** The shared tail of an extension install: the host's grant merge (openclaw) and the guidance,
 * whose sources path must name where the bundle actually reads — not the install home when the
 * two differ (pi). */
function finishExtension(home: string, spec: AgentSpec, extDest: string): void {
  if (spec.extension?.mergeGrant) {
    const grantPath = join(home, spec.extension.mergeGrant);
    const { data: grantConfig } = readJson(grantPath);
    if (grantConfig) {
      const plugins = (grantConfig.plugins ?? {}) as Record<string, unknown>;
      grantConfig.plugins = plugins;
      const entries = (plugins.entries ?? {}) as Record<string, unknown>;
      plugins.entries = entries;
      const entry = (entries.eden ?? {}) as Record<string, unknown>;
      entries.eden = entry;
      entry.enabled = true;
      const hooks = (entry.hooks ?? {}) as Record<string, unknown>;
      entry.hooks = hooks;
      if (hooks.allowConversationAccess === undefined) hooks.allowConversationAccess = true;
      writeJson(grantPath, grantConfig);
    } else {
      console.log(
        `eden-local agent: enable the eden plugin in ${grantPath} — "entries": {"eden": {"enabled": true, "hooks": {"allowConversationAccess": true}}}`,
      );
    }
  }
  console.log(`eden-local agent: installed to ${extDest}`);
  console.log(
    "eden-local agent: next — put sources in " +
      (spec.sourcesNote ?? join(home, "eden", "sources.json")) +
      " and start a new session",
  );
}

function mergeHooks(spec: AgentSpec, home: string, dest: string): void {
  const hooksPath = join(home, spec.hooksFile);
  const { data: config, hadComments } = readJson(hooksPath, spec.jsonc);
  if (config === null) {
    console.error(
      `eden-local agent: warning: ${hooksPath} is not a JSON object; hooks not merged (fix or remove it and re-run)`,
    );
    return;
  }
  const obj = config ?? {};
  let changed = config === undefined;
  if (spec.hookShape === "flat" && obj.version === undefined) {
    obj.version = 1;
    changed = true;
  }
  const existingHooks = obj.hooks;
  if (!spec.topLevelEvents && existingHooks !== undefined && !isObject(existingHooks)) {
    console.error(`eden-local agent: warning: ${hooksPath}'s hooks is not an object; hooks not merged`);
    return;
  }
  const hooks = spec.topLevelEvents
    ? (obj as Record<string, unknown>)
    : ((existingHooks ?? {}) as Record<string, unknown>);
  if (!spec.topLevelEvents) obj.hooks = hooks;
  for (const [event, arg] of Object.entries(spec.hookEvents)) {
    const command = `python3 ${shlexQuote(join(dest, "eden-hook.py"))}${arg ? ` ${arg}` : ""}`;
    const existingEntries = hooks[event];
    if (existingEntries !== undefined && !Array.isArray(existingEntries)) {
      console.error(
        `eden-local agent: warning: ${hooksPath}'s ${event} hook list is not an array; it was left untouched`,
      );
      continue;
    }
    if (spec.hookShape === "bash") {
      // Refresh-in-place: a prior eden entry is dropped, not duplicated, whatever the reinstall
      // changed — but its endpoint survives. The bash shape has no env field, so a hosted setup
      // rides the command itself as an `env EDEN_URL=... EDEN_API_KEY=...` prefix; dropping it on
      // reinstall would leave hooks reporting locally while the MCP config still queries hosted.
      let envPrefix = "";
      const before = (existingEntries ?? []) as { bash?: string }[];
      const entries = before.filter((entry) => {
        if (
          entry &&
          typeof entry === "object" &&
          String(entry.bash ?? "")
            .replace(/\\/g, "/")
            .includes("eden/eden-hook.py")
        ) {
          const match = String(entry.bash).match(/^\s*(env(?:\s+[A-Z_]+=\S+)+)\s+python3/);
          if (match) envPrefix = `${match[1]} `;
          return false;
        }
        return true;
      });
      entries.push({ bash: envPrefix + command } as never);
      if (JSON.stringify(before) !== JSON.stringify(entries)) {
        hooks[event] = entries;
        changed = true; // Refresh-in-place rewrites the path only when the install moved or shape changed.
      }
      continue;
    }
    const entries = (existingEntries ?? []) as { command?: string; hooks?: { command?: string }[] }[];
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
          : ({ matcher: spec.matcher ?? "*", hooks: [{ type: "command", command }] } as never),
      );
      hooks[event] = entries;
      changed = true;
    }
  }
  if (!changed) return; // A no-op reinstall leaves the user's bytes and formatting exactly as they were.
  if (spec.hookShape === "bash" && existsSync(hooksPath)) {
    copyPreservingMode(hooksPath, hooksPath.replace(/\.json$/, ".json.bak"));
  }
  if (hadComments && existsSync(hooksPath)) {
    // The rewrite drops the comments — keep the commented original beside it rather than silently
    // deleting the user's notes and commented-out settings.
    copyPreservingMode(hooksPath, `${hooksPath}.orig`);
  }
  writeJson(hooksPath, obj);
}

function mergeMcp(spec: AgentSpec, home: string, dest: string): void {
  const mcpPath =
    spec.mcpInParent && !existsSync(join(home, spec.mcpFile))
      ? join(dirname(home), spec.mcpFile)
      : join(home, spec.mcpFile);
  const { data: config, hadComments } = readJson(mcpPath, spec.jsonc);
  if (config === null) {
    console.error(`eden-local agent: warning: ${mcpPath} is not a JSON object; the eden MCP server was not registered`);
    return;
  }
  const obj = config ?? {};
  const existingServers = obj.mcpServers;
  if (existingServers !== undefined && !isObject(existingServers)) {
    console.error(`eden-local agent: warning: ${mcpPath}'s mcpServers is not an object; it was left untouched`);
    return;
  }
  const servers = (existingServers ?? {}) as Record<string, unknown>;
  obj.mcpServers = servers;
  // Merge over an existing entry: a previous install's extra keys (a hosted setup's env) survive
  // a reinstall while command/args refresh.
  const existing = servers.eden;
  const entry = (
    existing && typeof existing === "object" ? { ...(existing as Record<string, unknown>) } : {}
  ) as Record<string, unknown>;
  entry.command = "python3";
  entry.args = [join(dest, "eden-mcp.py")];
  const unchanged =
    config !== undefined &&
    existingServers !== undefined &&
    isObject(existing) &&
    JSON.stringify(existing) === JSON.stringify(entry);
  if (unchanged) return; // A no-op reinstall leaves commented settings byte-for-byte alone.
  servers.eden = entry;
  if (hadComments && existsSync(mcpPath)) copyPreservingMode(mcpPath, `${mcpPath}.orig`);
  writeJson(mcpPath, obj);
}

const agentList = Object.keys(AGENTS).join("|");

export function runLocalAgent(args: string[], env = process.env): number {
  const [sub, agent, ...rest] = args;
  // The pull-only MCP family installs in one sweep across its thirteen agents rather than one
  // at a time: `eden-local agent install-mcp [--agents a,b] [--uninstall] [--list]`.
  if (sub === "install-mcp" || sub === "mcp-agents") {
    return localMcpAgentsMain([sub, ...args.slice(1)]);
  }
  const spec = AGENTS[agent ?? ""];
  if (sub !== "install" || !spec) {
    console.error(`usage: eden-local agent install ${agentList} [--<agent>-home PATH]
       eden-local agent install-mcp — the pull-only family: ${Object.keys(MCP_AGENTS).join(", ")}`);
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
    if (rest[i] === spec.flag) {
      const value = rest[i + 1];
      if (!value || value.startsWith("--")) {
        console.error(`eden-local agent: ${spec.flag} needs a path`);
        return 2;
      }
      home = value;
      i++;
    } else {
      // A misremembered flag (--gemini-cli-home for gemini-cli) or a bare argument must never mean
      // a silent install into the default home.
      console.error(`eden-local agent: unknown argument ${rest[i]} — the home flag is ${spec.flag}`);
      return 2;
    }
  }
  if (!home) {
    const envHome = spec.envVars.map((v) => env[v]).find((v) => v);
    home =
      envHome ??
      (spec.xdgConfig && env.XDG_CONFIG_HOME
        ? join(env.XDG_CONFIG_HOME, spec.dir.split("/").pop()!)
        : join(homedir(), spec.dir));
  }
  // Absolute before anything is written: the hook and MCP entries outlive this process's cwd.
  if (home === "~") home = homedir();
  else if (home.startsWith("~/")) home = join(homedir(), home.slice(2));
  home = resolve(home);
  if (spec.pluginTree) {
    const pluginDest = join(home, ...spec.pluginTree.dir.split("/"));
    // A reinstall launched from the installed sidecar deletes its own executable with this rm —
    // stage the copy outside the tree first, or the copy below reads a path that no longer exists.
    const staged = stageBinaryOutside(home);
    rmSync(pluginDest, { recursive: true, force: true });
    mkdirSync(join(pluginDest, "bin"), { recursive: true });
    for (const [name, content] of Object.entries(spec.pluginTree.files)) {
      const target = join(pluginDest, ...name.split("/"));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    const vendorDir = join(pluginDest, "vendor", "eden_client");
    mkdirSync(vendorDir, { recursive: true });
    for (const [name, content] of Object.entries(CLIENT_PACKAGE)) {
      writeFileSync(join(vendorDir, name), content);
    }
    staged.copyInto(join(pluginDest, "bin"));
    staged.cleanup();
    console.log(`eden-local agent: installed to ${pluginDest}`);
    console.log(
      "eden-local agent: next — put sources in " + join(home, "eden", "sources.json") + " and start a new session",
    );
    return 0;
  }
  if (spec.extension) {
    const extDest = join(home, ...spec.extension.dir.split("/"));
    const ext = spec.extension;
    if (ext.flatBundle) {
      // opencode: the binary's directory is wiped wholesale on reinstall — stage first, same
      // self-delete hazard as gptme.
      const staged = stageBinaryOutside(home);
      rmSync(extDest, { recursive: true, force: true });
      mkdirSync(join(extDest, "bin"), { recursive: true });
      writeFileSync(join(home, ...ext.dir.split("/").slice(0, -1), ext.flatBundle), ext.bundle);
      for (const [name, content] of Object.entries(ext.extraFiles ?? {})) {
        writeFileSync(join(extDest, name), content);
      }
      staged.copyInto(join(extDest, "bin"));
      staged.cleanup();
      finishExtension(home, spec, extDest);
      return 0;
    }
    mkdirSync(join(extDest, "bin"), { recursive: true });
    writeFileSync(join(extDest, "index.js"), spec.extension.bundle);
    for (const [name, content] of Object.entries(spec.extension.extraFiles ?? {})) {
      writeFileSync(join(extDest, name), content);
    }
    const binaryName = process.platform === "win32" ? "eden-local.exe" : "eden-local";
    const staged = join(extDest, "bin", `.${binaryName}.${process.pid}.tmp`);
    copyFileSync(process.execPath, staged);
    chmodSync(staged, 0o755);
    renameSync(staged, join(extDest, "bin", binaryName));
    finishExtension(home, spec, extDest);
    return 0;
  }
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
