/**
 * eden-local agent install <mcp-agent>: the pull-only surface for the agents that expose an
 * MCP client but no hook surface. One server entry merges into each agent's own config —
 * JSON, JSONC-with-trailing-commas, Goose's YAML or Codex's TOML — never clobbering a
 * file that is not what it should be.
 *
 * Ported one-for-one from examples/mcp-agents/install.py.
 */
import {
  copyFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  openSync,
  closeSync,
  statSync,
} from "node:fs";
import { writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CLIENT_PACKAGE, MCPAGENTS_MCP_PY } from "./local-agent-assets";

export interface McpAgentSpec {
  /** Path of the home whose presence means the agent is installed (display only). */
  home: () => string;
  /** The agent's MCP config path. */
  config: () => string;
  format: "mcpservers" | "crush" | "zed" | "goose" | "codex" | "own-file" | "kilo" | "servers";
}

function vscodeUser(): string {
  if (platform() === "darwin") return join(homedir(), "Library", "Application Support", "Code", "User");
  if (platform() === "win32") return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "Code", "User");
  return join(homedir(), ".config", "Code", "User");
}

const home = (...parts: string[]) => join(homedir(), ...parts);

export const MCP_AGENTS: Record<string, McpAgentSpec> = {
  cline: {
    home: () => home(".cline"),
    config: () => home(".cline", "data", "settings", "cline_mcp_settings.json"),
    format: "mcpservers",
  },
  "roo-code": {
    home: () => home(".roo-code"),
    config: () =>
      home(".config", "Code", "User", "globalStorage", "rooveterinaryinc.roo-cline", "settings", "mcp_settings.json"),
    format: "mcpservers",
  },
  "amazon-q": {
    home: () => home(".aws", "amazonq"),
    config: () => home(".aws", "amazonq", "mcp.json"),
    format: "mcpservers",
  },
  crush: {
    home: () => home(".config", "crush"),
    config: () => home(".config", "crush", "crush.json"),
    format: "crush",
  },
  zed: { home: () => home(".config", "zed"), config: () => home(".config", "zed", "settings.json"), format: "zed" },
  goose: {
    home: () => home(".config", "goose"),
    config: () => home(".config", "goose", "config.yaml"),
    format: "goose",
  },
  codex: { home: () => home(".codex"), config: () => home(".codex", "config.toml"), format: "codex" },
  kiro: { home: () => home(".kiro"), config: () => home(".kiro", "settings", "mcp.json"), format: "mcpservers" },
  warp: { home: () => home(".warp"), config: () => home(".warp", ".mcp.json"), format: "mcpservers" },
  // Continue reads every *.json in mcpServers/ as a config of its own — no merge needed.
  continue: {
    home: () => home(".continue"),
    config: () => home(".continue", "mcpServers", "eden.json"),
    format: "own-file",
  },
  // Kilo Code v7+: the JSONC kilo.jsonc file; `mcp` holds {type:"local", command:[...]} entries.
  "kilo-code": {
    home: () => home(".config", "kilo"),
    config: () => home(".config", "kilo", "kilo.jsonc"),
    format: "kilo",
  },
  // VS Code's own agent mode reads the user-level mcp.json; `servers` entries are plain stdio.
  vscode: { home: vscodeUser, config: () => join(vscodeUser(), "mcp.json"), format: "servers" },
  // Junie (JetBrains IDE + CLI) reads one mcp.json at both scopes.
  junie: { home: () => home(".junie"), config: () => home(".junie", "mcp", "mcp.json"), format: "mcpservers" },
};

/** Drop // and block comments outside strings, and trailing commas — Zed/Kilo are full JSONC. */
function stripJsonc(text: string): string {
  const out: string[] = [];
  let i = 0;
  let inStr = false;
  let esc = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (inStr) {
      out.push(ch);
      const wasEsc = esc;
      esc = !esc && ch === "\\";
      inStr = wasEsc || ch !== '"';
    } else if (ch === '"') {
      out.push(ch);
      inStr = true;
    } else if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      if (nl === -1) break;
      out.push("\n");
      i = nl;
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) break;
      i = end + 1;
    } else if (ch === ",") {
      // A trailing comma is legal JSONC: drop it when only whitespace/comments stand between
      // it and the closing bracket. A comma straight after '{'/'[' is not trailing.
      let prev = out.length - 1;
      while (prev >= 0 && " \t\r\n".includes(out[prev]!)) prev--;
      if (prev < 0 || "{[".includes(out[prev]!)) {
        out.push(ch);
        i++;
        continue;
      }
      let j = i + 1;
      while (j < text.length) {
        if (" \t\r\n".includes(text[j]!)) j++;
        else if (text.slice(j, j + 2) === "//") {
          const k = text.indexOf("\n", j);
          j = k === -1 ? text.length : k + 1;
        } else if (text.slice(j, j + 2) === "/*") {
          const k = text.indexOf("*/", j + 2);
          j = k === -1 ? text.length : k + 2;
        } else break;
      }
      if (j < text.length && "]}".includes(text[j]!)) {
        i++;
        continue;
      }
      out.push(ch);
    } else {
      out.push(ch);
    }
    i++;
  }
  return out.join("");
}

/** {} for a missing file; null for one that exists but isn't a JSON object (never clobbered). */
function readJson(path: string): Record<string, unknown> | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    try {
      data = JSON.parse(stripJsonc(text));
    } catch {
      return null;
    }
  }
  return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
}

function backupOnce(path: string): void {
  const backup = `${path}.orig`;
  if (!existsSync(path) || existsSync(backup)) return;
  // The original can carry EDEN_API_KEY; the backup must not become world-readable through umask.
  writeFileSync(backup, readFileSync(path), { mode: 0o600 });
}

function writeText(path: string, text: string): void {
  // A user's config is often symlinked into the agent's home (dotfiles managers do this): update
  // the target atomically rather than replacing the link with a detached regular file.
  let target = path;
  try {
    target = realpathSync(path);
  } catch {
    /* Missing or dangling: write the path itself. */
  }
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  // 0600 from creation, not after: a merged EDEN_API_KEY must never sit in a readable file.
  // O_EXCL keeps a pre-existing file in a shared directory from being reused as the temporary.
  const fd = openSync(tmp, "wx", 0o600);
  writeSync(fd, text);
  closeSync(fd);
  let mode = 0o600;
  if (existsSync(target)) mode = statSync(target).mode & 0o700;
  chmodSync(tmp, mode || 0o600);
  renameSync(tmp, target);
}

function writeJson(path: string, data: unknown): void {
  writeText(path, JSON.stringify(data, null, 2) + "\n");
}

function entryFor(format: McpAgentSpec["format"], mcpPy: string, env: Record<string, string>): unknown {
  if (format === "kilo") {
    const e: Record<string, unknown> = { type: "local", command: ["python3", mcpPy], enabled: true };
    if (Object.keys(env).length) e.environment = env;
    return e;
  }
  if (format === "mcpservers" || format === "crush" || format === "servers") {
    const e: Record<string, unknown> = { command: "python3", args: [mcpPy] };
    if (format === "crush" || format === "servers") e.type = "stdio";
    if (Object.keys(env).length) e.env = env;
    return e;
  }
  // zed
  const cmd: Record<string, unknown> = { path: "python3", args: [mcpPy] };
  if (Object.keys(env).length) cmd.env = env;
  return { command: cmd };
}

function mergeJsonConfig(
  config: string,
  format: McpAgentSpec["format"],
  mcpPy: string,
  env: Record<string, string>,
  remove: boolean,
): boolean {
  const data = readJson(config);
  if (data === null) {
    console.error(
      `warning: ${config} is not a JSON object; the Eden server was not merged (fix or remove it and re-run)`,
    );
    return false;
  }
  const key =
    { mcpservers: "mcpServers", crush: "mcp", kilo: "mcp", zed: "context_servers", servers: "servers" }[
      format as string
    ] ?? "mcpServers";
  const existingServers = data[key];
  if (
    existingServers !== undefined &&
    (typeof existingServers !== "object" || existingServers === null || Array.isArray(existingServers))
  ) {
    console.error(`warning: ${config}'s ${key} is not an object; it was left untouched`);
    return false;
  }
  if (existingServers === undefined) data[key] = {};
  const servers = data[key] as Record<string, unknown>;
  const before = JSON.stringify(servers.eden);
  if (remove) delete servers.eden;
  else servers.eden = entryFor(format, mcpPy, env);
  const after = JSON.stringify(servers.eden);
  if (before === after && (remove || servers.eden !== undefined)) return true;
  backupOnce(config);
  writeJson(config, data);
  return true;
}

/**
 * Rewrite the `eden` extension in config.yaml. Line-level surgery under `extensions:`: an
 * existing `eden:` entry — at whatever child indent the file uses — is dropped and the fresh
 * block inserted at that same indent, so an install can neither nest siblings under Eden nor
 * duplicate the key.
 */
function mergeGoose(path: string, mcpPy: string, env: Record<string, string>, remove: boolean): boolean {
  let lines: string[] = [];
  try {
    lines = readFileSync(path, "utf8").split("\n");
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
  } catch {
    lines = [];
  }
  const indent = (l: string) => l.length - l.trimStart().length;
  const extRe = /^\s*extensions\s*:\s*(#.*)?$/;
  const extI = lines.findIndex((l) => extRe.test(l));
  if (extI === -1 && lines.some((l) => /^\s*extensions\s*:\s*\{/.test(l))) {
    // An inline flow map can't take line-level surgery — merging blind would corrupt the file.
    console.error(
      `warning: ${path}'s extensions are an inline map; merge Eden by hand or convert to block form — skipped`,
    );
    return false;
  }
  const freshBlock = (pad: string): string[] => {
    const block = [
      `${pad}eden:`,
      `${pad}  type: stdio`,
      `${pad}  name: eden`,
      `${pad}  enabled: true`,
      `${pad}  timeout: 300`,
      `${pad}  cmd: python3`,
      `${pad}  args:`,
      `${pad}    - ${JSON.stringify(mcpPy)}`,
    ];
    const entries = Object.entries(env);
    if (entries.length) {
      block.push(`${pad}  envs:`);
      for (const [k, v] of entries) block.push(`${pad}    ${k}: ${JSON.stringify(v)}`);
    }
    return block;
  };
  if (extI === -1) {
    if (remove) {
      if (lines.length) writeText(path, lines.join("\n") + "\n");
      return true;
    }
    const out = [...lines];
    if (out.length && out[out.length - 1]!.trim()) out.push("");
    out.push("extensions:");
    out.push(...freshBlock("  "));
    writeText(path, out.join("\n") + "\n");
    return true;
  }
  const extIndent = indent(lines[extI]!);
  let end = extI + 1;
  let child: number | null = null;
  while (end < lines.length) {
    const l = lines[end]!;
    if (l.trim() && !l.trimStart().startsWith("#") && indent(l) <= extIndent) break;
    if (l.trim() && !l.trimStart().startsWith("#") && child === null) child = indent(l);
    end++;
  }
  if (child === null) child = extIndent + 2;
  const childN = child;
  // Drop an `eden:` entry at the child indent; comments inside resurface at child level so they
  // can't be absorbed into a preceding extension's block scalar. Blank lines inside go too.
  const kept: string[] = [];
  let skipping = false;
  let pending: string[] = [];
  for (const l of lines.slice(extI + 1, end)) {
    const stripped = l.trimStart();
    if (l.trim() && extIndent < indent(l) && indent(l) <= childN && /^eden\s*:/.test(stripped)) {
      skipping = true;
      continue;
    }
    if (skipping && l.trim() && !stripped.startsWith("#") && indent(l) <= childN) {
      skipping = false;
      kept.push(...pending.map((c) => " ".repeat(childN) + c.trimStart()));
      pending = [];
    }
    if (!skipping) kept.push(l);
    else if (stripped.startsWith("#")) pending.push(l);
  }
  kept.push(...pending.map((c) => " ".repeat(childN) + c.trimStart()));
  let out = [...lines.slice(0, extI + 1), ...kept, ...lines.slice(end)];
  if (!remove) out = [...lines.slice(0, extI + 1), ...freshBlock(" ".repeat(childN)), ...kept, ...lines.slice(end)];
  writeText(path, out.join("\n") + "\n");
  return true;
}

type TomlScan = { code: string; multiline: string | null; brackets: number };

/** Strip a TOML comment while tracking triple-quoted strings; string text never becomes syntax. */
function scanTomlLine(line: string, multiline: string | null): TomlScan {
  let code = "";
  let brackets = 0;
  let quote: string | null = null;
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (multiline) {
      if (line.startsWith(multiline, i)) {
        // One or two quotes immediately before the closing delimiter are string content in TOML:
        // in a run of four or five quotes, the close is the run's final three.
        if (line[i + 3] === ch) {
          code += ch;
          i++;
          continue;
        }
        code += multiline;
        i += multiline.length;
        multiline = null;
        continue;
      }
      code += ch;
      if (multiline === '"""' && ch === "\\" && i + 1 < line.length) {
        code += line[i + 1]!;
        i += 2;
      } else i++;
      continue;
    }
    if (quote) {
      code += ch;
      if (quote === '"' && ch === "\\" && i + 1 < line.length) {
        code += line[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "#") break;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      multiline = line.slice(i, i + 3);
      code += multiline;
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (!quote && ch === "[") brackets++;
    else if (!quote && ch === "]") brackets--;
    code += ch;
    i++;
  }
  return { code, multiline, brackets };
}

/** Parse a table header into dotted key segments, with quoted segments keeping their dots. */
function tomlTablePath(code: string): string[] | null {
  const text = code.trim();
  let inner: string;
  if (text.startsWith("[[") && text.endsWith("]]")) inner = text.slice(2, -2);
  else if (text.startsWith("[") && text.endsWith("]")) inner = text.slice(1, -1);
  else return null;
  const parts: string[] = [];
  let i = 0;
  const space = () => {
    while (i < inner.length && /\s/.test(inner[i]!)) i++;
  };
  while (true) {
    space();
    if (i >= inner.length) return null;
    let part = "";
    const q = inner[i]!;
    if (q === '"' || q === "'") {
      i++;
      let closed = false;
      while (i < inner.length) {
        const ch = inner[i]!;
        if (q === '"' && ch === "\\" && i + 1 < inner.length) {
          part += inner[i + 1]!;
          i += 2;
          continue;
        }
        if (ch === q) {
          closed = true;
          i++;
          break;
        }
        part += ch;
        i++;
      }
      if (!closed) return null;
    } else {
      const start = i;
      while (i < inner.length && /[A-Za-z0-9_-]/.test(inner[i]!)) i++;
      if (i === start) return null;
      part = inner.slice(start, i);
    }
    parts.push(part);
    space();
    if (i === inner.length) break;
    if (inner[i] !== ".") return null;
    i++;
  }
  return parts.length ? parts : null;
}

const isEdenTable = (path: string[]) => path[0] === "mcp_servers" && path[1] === "eden";

/** Rewrite `[mcp_servers.eden]` in config.toml: the old table's lines drop; the fresh table appends. */
function mergeCodex(path: string, mcpPy: string, env: Record<string, string>, remove: boolean): boolean {
  let lines: string[] = [];
  try {
    lines = readFileSync(path, "utf8").split("\n");
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
  } catch {
    lines = [];
  }
  const out: string[] = [];
  let skipping = false;
  let multiline: string | null = null;
  let arrayDepth = 0;
  for (const line of lines) {
    const insideMultiline = multiline !== null;
    const scan = scanTomlLine(line, multiline);
    multiline = scan.multiline;
    // A continuation line's text is string content even when the string closes later on that line.
    const tablePath = insideMultiline || arrayDepth > 0 ? null : tomlTablePath(scan.code);
    if (tablePath && isEdenTable(tablePath)) {
      skipping = true;
      continue;
    }
    if (skipping && tablePath && !isEdenTable(tablePath)) skipping = false;
    if (!skipping) out.push(line);
    // Brackets inside a table header are key syntax, not a value array. Elsewhere, bracket depth
    // keeps an array continuation line such as `["x"]` from being mistaken for a table header.
    arrayDepth = tablePath ? 0 : Math.max(0, arrayDepth + scan.brackets);
  }
  if (!remove) {
    while (out.length && !out[out.length - 1]!.trim()) out.pop();
    out.push("", "[mcp_servers.eden]", 'command = "python3"', `args = [${JSON.stringify(mcpPy)}]`);
    const entries = Object.entries(env);
    if (entries.length) out.push(`env = { ${entries.map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(", ")} }`);
  }
  writeText(path, out.join("\n") + "\n");
  return true;
}
function mergeOne(
  spec: McpAgentSpec,
  config: string,
  mcpPy: string,
  env: Record<string, string>,
  remove: boolean,
): boolean {
  if (spec.format === "goose") return mergeGoose(config, mcpPy, env, remove);
  if (spec.format === "codex") return mergeCodex(config, mcpPy, env, remove);
  // own-file: Continue reads every *.json in mcpServers/ as a config of its own — but the file
  // may still hold other servers (a hand-named config): merge, never clobber.
  if (spec.format === "own-file") {
    const data = readJson(config);
    if (data === null) {
      console.error(`warning: ${config} is not a JSON object; skipped`);
      return false;
    }
    const existingServers = data.mcpServers;
    if (
      existingServers !== undefined &&
      (typeof existingServers !== "object" || existingServers === null || Array.isArray(existingServers))
    ) {
      console.error(`warning: ${config}'s mcpServers is not an object; it was left untouched`);
      return false;
    }
    if (existingServers === undefined) data.mcpServers = {};
    const servers = data.mcpServers as Record<string, unknown>;
    if (remove) {
      const hadEden = servers.eden !== undefined;
      delete servers.eden;
      if (!hadEden) return true;
      if (Object.keys(servers).length || Object.keys(data).length > 1) {
        backupOnce(config);
        writeJson(config, data);
      } else {
        try {
          if (realpathSync(config) !== config) writeJson(config, data); // clean a symlink target before unlinking it
        } catch {
          /* Not a link: remove the file itself below. */
        }
        rmSync(config, { force: true });
      }
    } else {
      const entry = entryFor("mcpservers", mcpPy, env);
      if (JSON.stringify(servers.eden) === JSON.stringify(entry)) return true;
      servers.eden = entry;
      backupOnce(config);
      writeJson(config, data);
    }
    return true;
  }
  return mergeJsonConfig(config, spec.format, mcpPy, env, remove);
}

const MCP_PY_SOURCE = (): string => MCPAGENTS_MCP_PY;

/**
 * eden-local agent install-mcp — one invocation for the whole pull-only family. The payload
 * lands once in <eden-home>/eden/ (default ~/.eden-mcp) and every agent gets one server entry
 * merged into its config. Flags: --agents a,b (subset), --eden-home, --remote (serve
 * EDEN_URL/EDEN_API_KEY instead of the local binary), --uninstall, --list, --<agent>-config PATH
 * or EDEN_MCP_<AGENT>_CONFIG.
 */
export function localMcpAgentsMain(argv: string[]): number {
  const names = Object.keys(MCP_AGENTS);
  if (argv[0] !== "install-mcp" && argv[0] !== "mcp-agents") return -1;
  const flags: Record<string, string | true> = {};
  const valueFlags = new Set(["agents", "eden-home", ...names.map((n) => `${n}-config`)]);
  const booleanFlags = new Set(["remote", "uninstall", "list", "dry-run", "help", "h"]);
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) {
      console.error(`eden-local agent: unexpected argument ${a}`);
      return 2;
    }
    const [k, inline] = a.slice(2).split("=", 2) as [string, string?];
    if (booleanFlags.has(k)) {
      if (inline !== undefined) {
        console.error(`eden-local agent: --${k} takes no value`);
        return 2;
      }
      flags[k] = true;
    } else if (valueFlags.has(k)) {
      if (inline !== undefined) flags[k] = inline;
      else if (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) flags[k] = argv[++i]!;
      else {
        console.error(`eden-local agent: --${k} needs a value`);
        return 2;
      }
    } else {
      console.error(`eden-local agent: unknown flag --${k}`);
      return 2;
    }
  }
  if (flags.help || flags.h) {
    console.log(`usage: eden-local agent install-mcp [--agents a,b] [--uninstall] [--list] [--dry-run] [--remote] [--eden-home PATH] [--<agent>-config PATH]
eden-local agent: merges Eden's MCP server into the pull-only family: ${names.join(", ")}`);
    return 0;
  }
  if (flags.list) {
    for (const n of names) {
      const spec = MCP_AGENTS[n]!;
      const found = existsSync(spec.home()) || existsSync(spec.config());
      console.log(`${n.padEnd(10)} ${found ? "detected" : "home absent"}`);
    }
    return 0;
  }
  const selected = typeof flags.agents === "string" ? flags.agents.split(",").map((x) => x.trim()) : names;
  const unknown = selected.filter((n) => !MCP_AGENTS[n]);
  if (unknown.length) {
    console.error(`eden-local agent: unknown agent(s): ${unknown.join(", ")} (known: ${names.join(", ")})`);
    return 2;
  }
  const uninstall = Boolean(flags.uninstall);
  const remote = Boolean(flags.remote);
  let edenHome = typeof flags["eden-home"] === "string" ? flags["eden-home"] : join(homedir(), ".eden-mcp");
  if (edenHome === "~") edenHome = homedir();
  else if (edenHome.startsWith("~/")) edenHome = join(homedir(), edenHome.slice(2));
  edenHome = resolve(edenHome); // Agents launch from their own cwd: the registered script path must be absolute.
  const env: Record<string, string> = {};
  if (remote) {
    const url = process.env.EDEN_URL;
    if (!url) {
      console.error("eden-local agent: --remote needs EDEN_URL set");
      return 2;
    }
    env.EDEN_URL = url;
    // Remote Eden keys the session by user+tenant — without EDEN_USER_ID no client registers.
    for (const k of ["EDEN_API_KEY", "EDEN_USER_ID", "EDEN_TENANT_ID"]) {
      if (process.env[k]) env[k] = process.env[k]!;
    }
  }
  const dryRun = Boolean(flags["dry-run"]);
  const dest = join(edenHome, "eden");
  const mcpPy = join(dest, "eden-mcp.py");
  const configFor = (name: string): string => {
    const override =
      typeof flags[`${name}-config`] === "string"
        ? (flags[`${name}-config`] as string)
        : process.env[`EDEN_MCP_${name.toUpperCase().replace(/-/g, "_")}_CONFIG`];
    return override ?? MCP_AGENTS[name]!.config();
  };
  if (dryRun) {
    for (const name of selected) {
      console.log(`[dry] would ${uninstall ? "remove Eden from" : "merge Eden into"} ${configFor(name)} (${name})`);
    }
    return 0;
  }
  if (!uninstall) {
    mkdirSync(join(dest, "bin"), { recursive: true });
    const clientDest = join(dest, "eden_client");
    rmSync(clientDest, { recursive: true, force: true });
    mkdirSync(clientDest, { recursive: true });
    for (const [name, content] of Object.entries(CLIENT_PACKAGE)) {
      if (name.startsWith("test_")) continue;
      writeFileSync(join(clientDest, name), content);
    }
    writeFileSync(mcpPy, MCP_PY_SOURCE());
    if (!remote) {
      const binaryName = platform() === "win32" ? "eden-local.exe" : "eden-local";
      const staged = join(dest, "bin", `.${binaryName}.${process.pid}.tmp`);
      copyFileSync(process.execPath, staged);
      chmodSync(staged, 0o755);
      renameSync(staged, join(dest, "bin", binaryName));
    }
  }
  let failed = 0;
  for (const name of selected) {
    const spec = MCP_AGENTS[name]!;
    const config = configFor(name);
    try {
      if (mergeOne(spec, config, mcpPy, env, uninstall)) {
        console.log(`[eden] ${name}: ${uninstall ? "removed from" : "merged into"} ${config}`);
      } else failed++;
    } catch (error) {
      // One agent's config must not block the rest.
      failed++;
      console.error(`warning: ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  console.log(`[eden] server: python3 ${mcpPy}` + (uninstall ? "" : " (pull-only: ask_context, pending_context)"));
  return failed ? 1 : 0;
}
