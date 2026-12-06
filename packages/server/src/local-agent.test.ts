import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalAgent } from "./local-agent";

let dirs: string[] = [];
function home(): string {
  const d = mkdtempSync(join(tmpdir(), "eden-agent-"));
  dirs.push(d);
  return d;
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
    rmSync(join(h, "..", ".claude.json"), { force: true });
  });
  it("re-running dedupes hooks and never doubles entries", () => {
    const h = home();
    runLocalAgent(["install", "claude-code", "--claude-home", h]);
    runLocalAgent(["install", "claude-code", "--claude-home", h]);
    const settings = JSON.parse(readFileSync(join(h, "settings.json"), "utf8")) as {
      hooks: Record<string, unknown[]>;
    };
    for (const entries of Object.values(settings.hooks)) expect(entries.length).toBe(1);
    rmSync(join(h, "..", ".claude.json"), { force: true });
  });
  it("broken settings JSON is never clobbered", () => {
    const h = home();
    writeFileSync(join(h, "settings.json"), "{broken");
    expect(runLocalAgent(["install", "claude-code", "--claude-home", h])).toBe(0);
    expect(readFileSync(join(h, "settings.json"), "utf8")).toBe("{broken");
    rmSync(join(h, "..", ".claude.json"), { force: true });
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
    rmSync(join(h, "..", ".claude.json"), { force: true });
  });
});
