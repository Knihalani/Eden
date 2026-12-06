import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { localMcpAgentsMain } from "./local-mcp-agents";

const dirs: string[] = [];
function dir(): string {
  const d = mkdtempSync(join(tmpdir(), "eden-mcp-agents-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function install(args: string[]): number {
  return localMcpAgentsMain(["install-mcp", ...args]);
}

describe("eden-local agent install-mcp", () => {
  it("merges JSONC once, backs the commented original up, and leaves a no-op reinstall byte-stable", () => {
    const d = dir();
    const config = join(d, "cline.json");
    writeFileSync(config, '// user notes\n{"mcpServers": {}}\n');
    const args = ["--agents", "cline", "--eden-home", join(d, "payload"), "--cline-config", config];
    expect(install(args)).toBe(0);
    const once = readFileSync(config, "utf8");
    expect(JSON.parse(once).mcpServers.eden.command).toBe("python3");
    expect(readFileSync(`${config}.orig`, "utf8")).toContain("// user notes");
    expect(statSync(`${config}.orig`).mode & 0o777).toBe(0o600);
    expect(install(args)).toBe(0);
    expect(readFileSync(config, "utf8")).toBe(once);
  });

  it("a symlinked config stays a symlink while its target is updated", () => {
    const d = dir();
    const target = join(d, "managed.json");
    const link = join(d, "cline.json");
    writeFileSync(target, "{}");
    symlinkSync(target, link);
    expect(install(["--agents", "cline", "--eden-home", join(d, "payload"), "--cline-config", link])).toBe(0);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, "utf8")).mcpServers.eden).toBeDefined();
  });

  it("a malformed servers object is preserved rather than rewritten", () => {
    const d = dir();
    const config = join(d, "cline.json");
    writeFileSync(config, JSON.stringify({ mcpServers: [] }));
    expect(install(["--agents", "cline", "--eden-home", join(d, "payload"), "--cline-config", config])).toBe(1);
    expect(readFileSync(config, "utf8")).toBe(JSON.stringify({ mcpServers: [] }));
  });

  it("a relative eden home is registered as an absolute MCP path", () => {
    const d = dir();
    const config = join(d, "cline.json");
    const payload = join(d, "payload");
    expect(
      install(["--agents", "cline", "--eden-home", relative(process.cwd(), payload), "--cline-config", config]),
    ).toBe(0);
    const written = JSON.parse(readFileSync(config, "utf8")) as { mcpServers: { eden: { args: string[] } } };
    expect(written.mcpServers.eden.args[0]).toBe(join(payload, "eden", "eden-mcp.py"));
  });

  it("unknown flags, missing values and bare arguments are usage errors", () => {
    expect(install(["--bogus"])).toBe(2);
    expect(install(["--agents"])).toBe(2);
    expect(install(["cline"])).toBe(2);
    expect(install(["--remote=false"])).toBe(2);
  });

  it("goose keeps scanning past column-zero comments to the existing child indent", () => {
    const d = dir();
    const config = join(d, "config.yaml");
    writeFileSync(config, "extensions:\n# operator note\n    other:\n      type: stdio\n");
    expect(install(["--agents", "goose", "--eden-home", join(d, "payload"), "--goose-config", config])).toBe(0);
    const text = readFileSync(config, "utf8");
    expect(text).toContain("\n    eden:\n");
    expect(text).toContain("\n    other:\n");
  });

  it("codex TOML quotes paths and environment values", () => {
    const d = dir();
    const config = join(d, "config.toml");
    const payload = join(d, "payload with spaces");
    expect(install(["--agents", "codex", "--eden-home", payload, "--codex-config", config])).toBe(0);
    const text = readFileSync(config, "utf8");
    expect(text).toContain(`args = [${JSON.stringify(join(payload, "eden", "eden-mcp.py"))}]`);
  });

  it("codex replaces a quoted Eden table instead of duplicating it", () => {
    const d = dir();
    const config = join(d, "config.toml");
    writeFileSync(config, '[mcp_servers."eden"]\ncommand = "python3"\nargs = ["old"]\n');
    expect(install(["--agents", "codex", "--eden-home", join(d, "payload"), "--codex-config", config])).toBe(0);
    const text = readFileSync(config, "utf8");
    expect(text.match(/\[mcp_servers\."eden"\]|\[mcp_servers\.eden\]/g)?.length).toBe(1);
    expect(text).not.toContain('"old"');
  });
  it("codex preserves a quoted neighboring server table", () => {
    const d = dir();
    const config = join(d, "config.toml");
    writeFileSync(config, '[mcp_servers.eden]\ncommand = "python3"\n[mcp_servers."other"]\ncommand = "keep"\n');
    expect(install(["--agents", "codex", "--eden-home", join(d, "payload"), "--codex-config", config])).toBe(0);
    const text = readFileSync(config, "utf8");
    expect(text).toContain('[mcp_servers."other"]');
    expect(text).toContain('command = "keep"');
  });

  it("codex ignores triple quotes inside comments", () => {
    const d = dir();
    const config = join(d, "config.toml");
    writeFileSync(config, '# a quote: """\n[mcp_servers.eden]\ncommand = "python3"\nargs = ["old"]\n');
    expect(install(["--agents", "codex", "--eden-home", join(d, "payload"), "--codex-config", config])).toBe(0);
    const text = readFileSync(config, "utf8");
    expect(text.match(/\[mcp_servers\.eden\]/g)?.length).toBe(1);
    expect(text).not.toContain('"old"');
  });

  it("codex drops a multiline value inside the old eden table", () => {
    const d = dir();
    const config = join(d, "config.toml");
    writeFileSync(config, '[server]\nname = "base"\n\n[mcp_servers.eden]\nnote = """\nold multiline\n"""\n');
    expect(install(["--agents", "codex", "--eden-home", join(d, "payload"), "--codex-config", config])).toBe(0);
    const text = readFileSync(config, "utf8");
    expect(text).not.toContain("old multiline");
    expect(text).toContain('name = "base"');
  });

  it("codex ignores an eden-looking line inside another table's multiline string", () => {
    const d = dir();
    const config = join(d, "config.toml");
    writeFileSync(config, '[server]\nnote = """\n[mcp_servers.eden]\n"""\n');
    expect(install(["--agents", "codex", "--eden-home", join(d, "payload"), "--codex-config", config])).toBe(0);
    const text = readFileSync(config, "utf8");
    expect(text).toContain('[server]\nnote = """\n[mcp_servers.eden]\n"""');
    expect(text.match(/\[mcp_servers\.eden\]/g)?.length).toBe(2);
  });

  it("codex does not mistake nested array continuations for table headers", () => {
    const d = dir();
    const config = join(d, "config.toml");
    writeFileSync(config, '[mcp_servers.eden]\nargs = [\n["old"]\n]\n[mcp_servers.other]\ncommand = "keep"\n');
    expect(install(["--agents", "codex", "--eden-home", join(d, "payload"), "--codex-config", config])).toBe(0);
    const text = readFileSync(config, "utf8");
    expect(text).not.toContain('"old"');
    expect(text).toContain("[mcp_servers.other]");
    expect(text).toContain('command = "keep"');
  });

  it("codex keeps scanning after a multiline string ending in a quote", () => {
    const d = dir();
    const config = join(d, "config.toml");
    writeFileSync(
      config,
      '[server]\nnotes = [\n"""\nvalue ends in a quote:\n""""\n]\n[mcp_servers.eden]\ncommand = "python3"\nargs = ["old"]\n',
    );
    expect(install(["--agents", "codex", "--eden-home", join(d, "payload"), "--codex-config", config])).toBe(0);
    const text = readFileSync(config, "utf8");
    expect(text).not.toContain('"old"');
    expect(text.match(/\[mcp_servers\.eden\]/g)?.length).toBe(1);
    expect(text).toContain("value ends in a quote:");
  });

  it("continue uninstall through a symlink cleans the target before removing the link", () => {
    const d = dir();
    const target = join(d, "managed.json");
    const link = join(d, "continue.json");
    writeFileSync(target, "{}");
    symlinkSync(target, link);
    const args = ["--agents", "continue", "--eden-home", join(d, "payload"), "--continue-config", link];
    expect(install(args)).toBe(0);
    expect(install([...args, "--uninstall"])).toBe(0);
    expect(existsSync(link)).toBe(false);
    expect(readFileSync(target, "utf8")).not.toContain('"eden"');
  });
});
