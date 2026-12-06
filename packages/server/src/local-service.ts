/**
 * `eden-local service install|uninstall|status`: the proxy as a user service, so closing the terminal
 * does not take the agent's model endpoint with it. Linux uses the systemd user manager, macOS a launchd
 * agent; both restart the proxy on crash and start it at login. Windows has no per-user service manager
 * this simple — the command says so rather than faking one.
 *
 * Everything is best-effort with the exact manual command printed when the manager cannot be reached
 * (a headless Linux without a user bus is the common case): the unit file is still written, and the
 * proxy itself never depends on this command existing.
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";

const usage = "usage: eden-local service install|uninstall|status";

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

function run(cmd: string[]): { code: number; out: string } {
  // A missing manager binary (or one that cannot start) is the same outcome as a nonzero exit:
  // the caller prints the manual finish either way.
  try {
    const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
    return { code: proc.exitCode, out: `${proc.stdout}${proc.stderr}`.trim() };
  } catch (e) {
    return { code: -1, out: e instanceof Error ? e.message : String(e) };
  }
}

function systemdPaths(home: string) {
  return {
    unit: join(home, ".config", "systemd", "user", "eden-local.service"),
    manager: "systemd --user",
  };
}

function launchdPaths(home: string) {
  return {
    unit: join(home, "Library", "LaunchAgents", "ai.eden.eden-local.plist"),
    manager: "launchd",
  };
}

function unitText(os: string, binary: string, home: string): { path: string; text: string } {
  if (os === "linux") {
    return {
      path: systemdPaths(home).unit,
      text: `[Unit]
Description=Eden local context proxy

[Service]
ExecStart="${binary}" proxy
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
`,
    };
  }
  return {
    path: launchdPaths(home).unit,
    text: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>ai.eden.eden-local</string>
  <key>ProgramArguments</key>
  <array><string>${binary}</string><string>proxy</string></array>
  <key>KeepAlive</key><true/>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
`,
  };
}

async function install(home: string, os: string): Promise<number> {
  if (os !== "linux" && os !== "darwin") {
    console.error(`eden-local service: no per-user service manager on ${os} — run \`eden-local proxy\` in a terminal,`);
    console.error("or use the platform's task scheduler with that command.");
    return 2;
  }
  const binary = process.execPath;
  const { path, text } = unitText(os, binary, home);
  writeAtomic(path, text);
  console.log(`eden-local service: wrote ${path}`);
  if (os === "linux") {
    run(["systemctl", "--user", "daemon-reload"]);
    const enabled = run(["systemctl", "--user", "enable", "--now", "eden-local.service"]);
    if (enabled.code !== 0) {
      console.error(
        `eden-local service: the unit is written but systemd --user did not take it (${enabled.out.split("\n")[0] ?? "no bus"}).`,
      );
      console.error("On a headless machine, finish it in a login session with:");
      console.error("  systemctl --user daemon-reload && systemctl --user enable --now eden-local.service");
      return 1;
    }
  } else {
    const loaded = run(["launchctl", "load", path]);
    if (loaded.code !== 0) {
      console.error(
        `eden-local service: the agent is written but launchctl did not take it (${loaded.out.split("\n")[0] ?? "error"}).`,
      );
      console.error(`Finish it with: launchctl load ${path}`);
      return 1;
    }
  }
  console.log("eden-local service: the proxy now starts at login and restarts on crash — http://127.0.0.1:8791/v1");
  return 0;
}

async function uninstall(home: string, os: string): Promise<number> {
  if (os !== "linux" && os !== "darwin") {
    console.error(usage);
    return 2;
  }
  const { unit } = os === "linux" ? systemdPaths(home) : launchdPaths(home);
  if (os === "linux") {
    run(["systemctl", "--user", "disable", "--now", "eden-local.service"]);
  } else if (existsSync(unit)) {
    run(["launchctl", "unload", unit]);
  }
  if (existsSync(unit)) {
    rmSync(unit);
    console.log(`eden-local service: removed ${unit}`);
  } else {
    console.log("eden-local service: nothing installed");
  }
  return 0;
}

async function status(home: string, os: string): Promise<number> {
  if (os !== "linux" && os !== "darwin") {
    console.error(usage);
    return 2;
  }
  const { unit } = os === "linux" ? systemdPaths(home) : launchdPaths(home);
  if (!existsSync(unit)) {
    console.log("eden-local service: not installed (eden-local service install)");
    return 1;
  }
  if (os === "linux") {
    const state = run(["systemctl", "--user", "is-active", "eden-local.service"]);
    const known = ["active", "inactive", "failed", "activating", "deactivating"].includes(state.out);
    console.log(`eden-local service: installed, ${known ? state.out : "state unknown (no user bus from here)"}`);
  } else {
    const listed = run(["launchctl", "list"]);
    console.log(
      `eden-local service: installed, ${listed.out.includes("ai.eden.eden-local") ? "loaded" : "not loaded"}`,
    );
  }
  return 0;
}

export async function runLocalService(args: string[], home = homedir(), os = platform()): Promise<number> {
  const sub = args[0];
  if (sub === "install") return install(home, os);
  if (sub === "uninstall") return uninstall(home, os);
  if (sub === "status") return status(home, os);
  console.error(usage);
  return 2;
}
