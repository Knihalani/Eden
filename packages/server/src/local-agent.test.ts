import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalAgent } from "./local-agent";

let dirs: string[] = [];
function home(): string {
  const d = mkdtempSync(join(tmpdir(), "eden-agent-"));
  dirs.push(d);
  // Claude's `.claude.json` is a sibling of its home; nesting the passed home keeps that sibling
  // inside this test's temporary root rather than the shared /tmp.
  const h = join(d, "agent-home");
  mkdirSync(h, { recursive: true });
  return h;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe("eden-local agent install claude-code", () => {
  it("installs scripts, client, binary and merges hooks + MCP", () => {
    const h = home();
    expect(runLocalAgent(["install", "claude-code", "--claude-home", h])).toBe(0);
    const dest = join(h, "eden");
    for (const f of ["eden-hook.py", "eden-mcp.py", join("bin", "eden-local")]) {
      expect(existsSync(join(dest, f))).toBe(true);
    }
    expect(existsSync(join(dest, "eden_client", "claude.py"))).toBe(true);
    expect((statSync(join(dest, "eden-hook.py")).mode & 0o111) !== 0).toBe(true);
    const settings = JSON.parse(readFileSync(join(h, "settings.json"), "utf8")) as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    expect(Object.keys(settings.hooks).sort()).toEqual(
      ["PostToolUse", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "UserPromptSubmit"].sort(),
    );
    const claudeJson = JSON.parse(readFileSync(join(h, "..", ".claude.json"), "utf8")) as {
      mcpServers: { eden: { command: string; args: string[] } };
    };
    expect(claudeJson.mcpServers.eden.command).toBe("python3");
  });
  it("re-running dedupes hooks and never doubles entries", () => {
    const h = home();
    runLocalAgent(["install", "claude-code", "--claude-home", h]);
    runLocalAgent(["install", "claude-code", "--claude-home", h]);
    const settings = JSON.parse(readFileSync(join(h, "settings.json"), "utf8")) as {
      hooks: Record<string, unknown[]>;
    };
    for (const entries of Object.values(settings.hooks)) expect(entries.length).toBe(1);
  });
  it("broken settings JSON is never clobbered", () => {
    const h = home();
    writeFileSync(join(h, "settings.json"), "{broken");
    expect(runLocalAgent(["install", "claude-code", "--claude-home", h])).toBe(0);
    expect(readFileSync(join(h, "settings.json"), "utf8")).toBe("{broken");
  });
  it("cursor installs flat hooks with timeout and version, MCP in mcp.json", () => {
    const h = home();
    expect(runLocalAgent(["install", "cursor", "--cursor-home", h])).toBe(0);
    const hooksJson = JSON.parse(readFileSync(join(h, "hooks.json"), "utf8")) as {
      version: number;
      hooks: Record<string, { command?: string; timeout?: number }[]>;
    };
    expect(hooksJson.version).toBe(1);
    expect(Object.keys(hooksJson.hooks).length).toBe(8);
    expect(hooksJson.hooks.sessionStart?.[0]?.timeout).toBe(30);
    const mcp = JSON.parse(readFileSync(join(h, "mcp.json"), "utf8")) as { mcpServers: Record<string, unknown> };
    expect(mcp.mcpServers.eden).toBeDefined();
  });
  it("windsurf replaces its own entries in place and backs up", () => {
    const h = home();
    runLocalAgent(["install", "windsurf", "--windsurf-home", h]);
    runLocalAgent(["install", "windsurf", "--windsurf-home", h]);
    // Windsurf's hooks.json IS the events map: the lists sit at the top level, not under "hooks".
    const hooks = JSON.parse(readFileSync(join(h, "hooks.json"), "utf8")) as Record<string, { bash?: string }[]>;
    expect(Object.keys(hooks).length).toBe(10);
    expect(hooks.hooks).toBeUndefined();
    for (const entries of Object.values(hooks)) expect(entries.length).toBe(1);
    expect(existsSync(join(h, "hooks.json.bak"))).toBe(false);
    expect(existsSync(join(h, "mcp_config.json"))).toBe(true);
  });
  it("a no-op windsurf reinstall leaves hooks bytes unchanged", () => {
    const h = home();
    expect(runLocalAgent(["install", "windsurf", "--windsurf-home", h])).toBe(0);
    const before = readFileSync(join(h, "hooks.json"), "utf8");
    expect(runLocalAgent(["install", "windsurf", "--windsurf-home", h])).toBe(0);
    expect(readFileSync(join(h, "hooks.json"), "utf8")).toBe(before);
  });
  it("gemini merges hooks and MCP into one settings.json, tolerating comments", () => {
    const h = home();
    writeFileSync(join(h, "settings.json"), '// user notes\n{"theme": "dark"}\n');
    expect(runLocalAgent(["install", "gemini-cli", "--gemini-home", h])).toBe(0);
    const settings = JSON.parse(readFileSync(join(h, "settings.json"), "utf8")) as {
      hooks: Record<string, unknown>;
      mcpServers: Record<string, unknown>;
      theme: string;
    };
    expect(Object.keys(settings.hooks).length).toBe(7);
    expect(settings.mcpServers.eden).toBeDefined();
    expect(settings.theme).toBe("dark");
    expect(readFileSync(`${join(h, "settings.json")}.orig`, "utf8")).toContain("// user notes");
  });
  it("a no-op gemini reinstall never strips comments through the MCP merge", () => {
    const h = home();
    expect(runLocalAgent(["install", "gemini-cli", "--gemini-home", h])).toBe(0);
    const withComment = readFileSync(join(h, "settings.json"), "utf8").replace("{", "{\n  // user notes");
    writeFileSync(join(h, "settings.json"), withComment);
    expect(runLocalAgent(["install", "gemini-cli", "--gemini-home", h])).toBe(0);
    expect(readFileSync(join(h, "settings.json"), "utf8")).toBe(withComment);
  });
  it("qwen merges into settings.json with its own event names", () => {
    const h = home();
    expect(runLocalAgent(["install", "qwen-code", "--qwen-home", h])).toBe(0);
    const settings = JSON.parse(readFileSync(join(h, "settings.json"), "utf8")) as {
      hooks: Record<string, unknown>;
    };
    expect(settings.hooks.PreCompact).toBeDefined();
    expect(settings.hooks.PostToolUseFailure).toBeDefined();
  });
  it("gptme replaces its plugin tree wholesale with the vendored client", () => {
    const h = home();
    expect(runLocalAgent(["install", "gptme", "--gptme-home", h])).toBe(0);
    const dest = join(h, "plugins", "eden");
    expect(existsSync(join(dest, "__init__.py"))).toBe(true);
    expect(existsSync(join(dest, "hooks", "eden.py"))).toBe(true);
    expect(existsSync(join(dest, "vendor", "eden_client", "claude.py"))).toBe(true);
    expect(existsSync(join(dest, "bin", "eden-local"))).toBe(true);
  });
  it("pi and opencode install extension bundles without touching settings", () => {
    const h = home();
    expect(runLocalAgent(["install", "pi", "--pi-home", h])).toBe(0);
    expect(existsSync(join(h, "agent", "extensions", "eden", "index.js"))).toBe(true);
    expect(existsSync(join(h, "agent", "extensions", "eden", "bin", "eden-local"))).toBe(true);
    const h2 = home();
    expect(runLocalAgent(["install", "opencode", "--opencode-home", h2])).toBe(0);
    // opencode's loader globs only top-level plugin files: the bundle lands beside the directory.
    expect(existsSync(join(h2, "plugins", "eden.js"))).toBe(true);
    expect(existsSync(join(h2, "plugins", "eden", "index.js"))).toBe(false);
    expect(existsSync(join(h2, "plugins", "eden", "bin", "eden-local"))).toBe(true);
  });
  it("unknown flags refuse loudly", () => {
    const h = home();
    expect(runLocalAgent(["install", "gemini-cli", "--gemini-cli-home", h])).toBe(2);
    expect(existsSync(join(h, "settings.json"))).toBe(false);
  });
  it("a symlinked settings file stays linked while its target is updated", () => {
    const h = home();
    const managed = join(h, "..", "managed-settings.json");
    writeFileSync(managed, "{}");
    symlinkSync(managed, join(h, "settings.json"));
    expect(runLocalAgent(["install", "claude-code", "--claude-home", h])).toBe(0);
    expect(lstatSync(join(h, "settings.json")).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(managed, "utf8")).hooks).toBeDefined();
  });

  it("malformed hooks and mcpServers shapes are preserved, not rewritten", () => {
    const h = home();
    writeFileSync(join(h, "settings.json"), JSON.stringify({ keep: true, hooks: [] }));
    writeFileSync(join(h, "..", ".claude.json"), JSON.stringify({ keep: true, mcpServers: [] }));
    expect(runLocalAgent(["install", "claude-code", "--claude-home", h])).toBe(0);
    expect(JSON.parse(readFileSync(join(h, "settings.json"), "utf8"))).toEqual({ keep: true, hooks: [] });
    expect(JSON.parse(readFileSync(join(h, "..", ".claude.json"), "utf8"))).toEqual({ keep: true, mcpServers: [] });
  });
  it("a malformed one-event hook entry survives while the other events merge", () => {
    const h = home();
    writeFileSync(join(h, "settings.json"), JSON.stringify({ hooks: { SessionStart: { custom: true } } }));
    expect(runLocalAgent(["install", "claude-code", "--claude-home", h])).toBe(0);
    const settings = JSON.parse(readFileSync(join(h, "settings.json"), "utf8")) as {
      hooks: Record<string, unknown>;
    };
    expect(settings.hooks.SessionStart).toEqual({ custom: true });
    expect(Array.isArray(settings.hooks.Stop)).toBe(true);
  });
  it("a no-op reinstall leaves settings bytes unchanged", () => {
    const h = home();
    expect(runLocalAgent(["install", "claude-code", "--claude-home", h])).toBe(0);
    const before = readFileSync(join(h, "settings.json"), "utf8");
    expect(runLocalAgent(["install", "claude-code", "--claude-home", h])).toBe(0);
    expect(readFileSync(join(h, "settings.json"), "utf8")).toBe(before);
  });
  it("missing home values and bare arguments are usage, never a default install", () => {
    expect(runLocalAgent(["install", "claude-code", "--claude-home"])).toBe(2);
    expect(runLocalAgent(["install", "claude-code", "--claude-home", "--bogus"])).toBe(2);
    expect(runLocalAgent(["install", "claude-code", "somewhere"])).toBe(2);
  });
  it("--help modifies nothing", () => {
    const h = home();
    expect(runLocalAgent(["install", "claude-code", "--claude-home", h, "--help"])).toBe(0);
    expect(existsSync(join(h, "settings.json"))).toBe(false);
    expect(existsSync(join(h, "eden"))).toBe(false);
  });
  it("a relative home is registered absolute", () => {
    const h = home();
    const rel = join(h, "sub", "..", "sub"); // lexical relativization: resolves inside the tmp tree
    expect(runLocalAgent(["install", "claude-code", "--claude-home", rel])).toBe(0);
    const settings = JSON.parse(readFileSync(join(h, "sub", "settings.json"), "utf8")) as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    const command = settings.hooks.SessionStart?.[0]?.hooks[0]?.command ?? "";
    expect(command).toContain(join(h, "sub", "eden", "eden-hook.py"));
  });
  it("an existing eden MCP entry keeps keys a hosted setup added", () => {
    const h = home();
    writeFileSync(
      join(h, "..", ".claude.json"),
      JSON.stringify({ mcpServers: { eden: { command: "old", env: { EDEN_URL: "https://x" } } } }),
    );
    runLocalAgent(["install", "claude-code", "--claude-home", h]);
    const after = JSON.parse(readFileSync(join(h, "..", ".claude.json"), "utf8")) as {
      mcpServers: { eden: Record<string, unknown> };
    };
    expect(after.mcpServers.eden.command).toBe("python3");
    expect((after.mcpServers.eden.env as Record<string, string>).EDEN_URL).toBe("https://x");
  });
});
