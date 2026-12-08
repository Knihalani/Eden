/** `eden-local init`: writes the personal sidecar's default local-file source configuration. */
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { edenHome } from "@eden/protocol";

function usageError(
  home: string | undefined,
  paths: readonly unknown[],
  excludeDirs: readonly string[],
  usage: string,
): string {
  if (home === "") return `eden-local init: --home needs a directory\n${usage}`;
  if (paths.length === 0) return `eden-local init: give at least one path\n${usage}`;
  if (excludeDirs.some((d) => !d.trim() || d.includes("/") || d.includes("\\")))
    return `eden-local init: --exclude-dir needs a directory name, not a path\n${usage}`;
  return `eden-local init: bad --id\n${usage}`;
}

const usage =
  "usage: eden-local init [--home DIR] [--id notes] [--exclude-dir NAME] [--force] <file-or-directory-or-glob> [more paths…]";

/** Writes `<home>/sources.json`; returns its path, or null with the reason on stderr. */
export function runLocalInit(args: string[], env = process.env, cwd = process.cwd()): number {
  let home: string | undefined;
  let id = "notes";
  let force = false;
  const paths: string[] = [];
  const excludeDirs: string[] = [];
  const optionValue = (i: number): { value: string; consumed: boolean } => {
    const value = args[i + 1];
    return value === undefined || value.startsWith("--") ? { value: "", consumed: false } : { value, consumed: true };
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const readValue = () => {
      const got = optionValue(i);
      if (got.consumed) i++;
      return got.value;
    };
    if (a === "--force") force = true;
    else if (a === "--home") home = readValue();
    else if (a === "--id") id = readValue();
    else if (a === "--exclude-dir") excludeDirs.push(readValue());
    else if (a.startsWith("--")) {
      console.error(usage);
      return 2;
    } else paths.push(a);
  }
  if (
    home === "" ||
    !/^[A-Za-z0-9._:@-]+$/.test(id) ||
    paths.length === 0 ||
    excludeDirs.some((d) => !d.trim() || d.includes("/") || d.includes("\\"))
  ) {
    console.error(usageError(home, paths, excludeDirs, usage));
    return 2;
  }
  const dir = home ?? env.EDEN_HOME ?? edenHome();
  const out = join(dir, "sources.json");
  if (existsSync(out) && !force) {
    console.error(`eden-local init: ${out} already exists (use --force to replace it)`);
    return 2;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const absolute = paths.map((p) => (p.startsWith("~") ? p : resolve(cwd, p)));
  const source: Record<string, unknown> = { kind: "file", id, description: "Local files", paths: absolute };
  if (excludeDirs.length > 0) source.excludeDirs = excludeDirs.map((d) => d.trim());
  const json = `${JSON.stringify({ sources: [source] }, null, 2)}\n`;
  const tmp = `${out}.${process.pid}.tmp`;
  writeFileSync(tmp, json, { mode: 0o600 });
  renameSync(tmp, out);
  console.log(`eden-local: wrote ${out}`);
  console.log("eden-local: it is picked up automatically the next time the local runtime starts");
  return 0;
}
