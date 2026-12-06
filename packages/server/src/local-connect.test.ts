import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalConnect } from "./local-connect";

let dirs: string[] = [];
function home(): string {
  const d = mkdtempSync(join(tmpdir(), "eden-connect-"));
  dirs.push(d);
  return d;
}
function envFor(h: string): typeof process.env {
  return { ...process.env, EDEN_HOME: h, EDEN_USER_SOURCES_FILE: join(h, "user-sources.json") };
}
function specs(h: string): Record<string, unknown>[] {
  try {
    return (
      (
        JSON.parse(readFileSync(join(h, "user-sources.json"), "utf8")) as {
          users: Record<string, Record<string, unknown>[]>;
        }
      ).users["local/local"] ?? []
    );
  } catch {
    return [];
  }
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe("eden-local connect", () => {
  it("connect mcp writes the spec with its headers, mode 0600", async () => {
    const h = home();
    const secretFile = join(h, "token");
    writeFileSync(secretFile, "Bearer-x\n", { mode: 0o600 });
    chmodSync(secretFile, 0o600);
    expect(
      await runLocalConnect(["mcp", "notion", "https://mcp.notion.com/mcp", `Authorization=@${secretFile}`], envFor(h)),
    ).toBe(0);
    const spec = specs(h)[0];
    expect(spec).toBeDefined();
    expect(spec!.kind).toBe("mcp");
    expect(spec!.id).toBe("notion");
    expect(spec!.url).toBe("https://mcp.notion.com/mcp");
    expect((spec!.headers as Record<string, string>).Authorization).toBe("Bearer-x");
    expect((statSync(join(h, "user-sources.json")).mode & 0o777).toString(8)).toBe("600");
  });
  it("connect mcp rejects bad input with usage", async () => {
    const h = home();
    expect(await runLocalConnect(["mcp", "bad id!", "https://x"], envFor(h))).toBe(2);
    expect(await runLocalConnect(["mcp", "ok", "notaurl"], envFor(h))).toBe(2);
    expect(await runLocalConnect(["mcp", "ok", "https://x", "no-equals"], envFor(h))).toBe(2);
  });
  it("reconnecting the same id replaces it, forget drops it", async () => {
    const h = home();
    await runLocalConnect(["mcp", "n", "https://one"], envFor(h));
    await runLocalConnect(["mcp", "n", "https://two"], envFor(h));
    expect(specs(h).length).toBe(1);
    expect(specs(h)[0]!.url).toBe("https://two/");
    expect(await runLocalConnect(["forget", "n"], envFor(h))).toBe(0);
    expect(specs(h).length).toBe(0);
    expect(await runLocalConnect(["forget", "never-connected"], envFor(h))).toBe(0);
  });
  it("connect google without a client prints guidance and writes nothing", async () => {
    const h = home();
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => lines.push(String(a[0]));
    try {
      expect(await runLocalConnect(["google"], envFor(h))).toBe(1);
    } finally {
      console.log = orig;
    }
    expect(lines.join("\n")).toContain("console.cloud.google.com");
    expect(specs(h).length).toBe(0);
  });
  it("connect google fails fast without a terminal instead of waiting forever", async () => {
    const h = home();
    const code = await runLocalConnect(["google", "--client-id", "id", "--client-secret", "secret"], envFor(h));
    expect(code).toBe(1);
    expect(specs(h).length).toBe(0);
  });
  it("preserves other users' entries in the file", async () => {
    const h = home();
    await runLocalConnect(["mcp", "mine", "https://x"], envFor(h));
    const path = join(h, "user-sources.json");
    const data = JSON.parse(readFileSync(path, "utf8")) as { users: Record<string, unknown[]> };
    data.users["other/user"] = [{ kind: "mcp", id: "theirs" }];
    const { writeFileSync } = await import("node:fs");
    writeFileSync(path, JSON.stringify(data));
    await runLocalConnect(["mcp", "mine2", "https://y"], envFor(h));
    const after = JSON.parse(readFileSync(path, "utf8")) as { users: Record<string, unknown[]> };
    expect(after.users["other/user"]).toEqual([{ kind: "mcp", id: "theirs" }]);
    expect((after.users["local/local"] as unknown[]).length).toBe(2);
  });
  it("a malformed file is refused, never erased", async () => {
    const h = home();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(h, "user-sources.json"), "{not json");
    expect(await runLocalConnect(["mcp", "x", "https://x"], envFor(h))).toBe(1);
    expect(readFileSync(join(h, "user-sources.json"), "utf8")).toBe("{not json");
  });
  it("a $VAR header stores the env indirection, never the secret", async () => {
    const h = home();
    expect(
      await runLocalConnect(["mcp", "n", "https://x", "Authorization=$MY_TOKEN"], {
        ...envFor(h),
        MY_TOKEN: "the-secret",
      }),
    ).toBe(0);
    const [spec] = specs(h);
    expect((spec!.headers as Record<string, unknown>).Authorization).toEqual({ env: "MY_TOKEN" });
    expect(readFileSync(join(h, "user-sources.json"), "utf8")).not.toContain("the-secret");
  });
  it("an unset env reference is written with a warning because the service runtime can own it", async () => {
    const h = home();
    const env = envFor(h);
    delete env.MY_TOKEN;
    expect(await runLocalConnect(["mcp", "n", "https://x", "Authorization=$MY_TOKEN"], env)).toBe(0);
    const [spec] = specs(h);
    expect((spec!.headers as Record<string, unknown>).Authorization).toEqual({ env: "MY_TOKEN" });
  });
  it("credential-shaped literals and scrubbed env indirections are refused", async () => {
    const h = home();
    expect(await runLocalConnect(["mcp", "n", "https://x", "Authorization=Bearer-x"], envFor(h))).toBe(2);
    expect(await runLocalConnect(["mcp", "n", "https://x", "Authorization=$EDEN_TOKEN"], envFor(h))).toBe(2);
    expect(specs(h).length).toBe(0);
  });
  it("connect list and unknown subcommand exit sanely", async () => {
    const h = home();
    expect(await runLocalConnect(["list"], envFor(h))).toBe(0);
    expect(await runLocalConnect(["bogus"], envFor(h))).toBe(2);
    expect(await runLocalConnect([], envFor(h))).toBe(2);
  });
});
