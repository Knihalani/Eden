#!/usr/bin/env bun
/**
 * The powered local-model benchmark's canned entry point (docs/LAB.md): `dev` iterates on synth-val, `confirm`
 * spends synth-test once. Extra arguments pass through to agent-ab and replace the defaults they name, so
 * `--resume`, `--dry` or a deliberate override need no wrapper change.
 *
 *   bun scripts/bench-local.ts [dev|confirm] [--guide] [--resume] [--dry]
 * `--guide` reruns only the eden arm with the embedding guide and merges it into that phase's baseline file.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

const phase = process.argv[2] && !process.argv[2]!.startsWith("--") ? process.argv[2] : "dev";
if (!["dev", "confirm"].includes(phase)) throw new Error("usage: bench-local.ts [dev|confirm] [agent-ab args]");
const guide = process.argv.includes("--guide");
const passthrough = process.argv.slice(phase === process.argv[2] ? 3 : 2).filter((a) => a !== "--guide" && a !== "--");
const VALUE_OPTIONS = new Set([
  "seeds",
  "suite",
  "variants",
  "conditions",
  "model",
  "grader",
  "concurrency",
  "grader-concurrency",
  "budget",
  "out",
  "merge",
  "injection-dump",
]);
for (let i = 0; i < passthrough.length; i++) {
  const arg = passthrough[i]!;
  if (!arg.startsWith("--") || !VALUE_OPTIONS.has(arg.slice(2))) continue;
  if (!passthrough[i + 1] || passthrough[i + 1]!.startsWith("--")) throw new Error(`${arg} needs a value`);
  i++;
}
const has = (name: string) => passthrough.includes(`--${name}`);
const valueOf = (name: string) => passthrough[passthrough.indexOf(`--${name}`) + 1]!;
const dev = phase === "dev";
const out = has("out") ? valueOf("out") : `.local/powered-synth-${dev ? "val" : "test"}-base.json`;
const args = ["packages/sim/src/lab/agent-ab.ts"];
const add = (name: string, value: string) => {
  if (!has(name)) args.push(`--${name}`, value);
};
add("seeds", dev ? "41-50" : "101-110");
add("suite", dev ? "synth-val" : "synth-test");
add("variants", dev ? "hidden,control" : "hidden,control,neutral");
add("conditions", guide ? "eden" : "none,tools,eden");
add("model", "qwen3:4b-instruct");
add("grader", "gemma3:12b");
add("concurrency", "2");
add("grader-concurrency", "2");
add("budget", "1");
add("out", out);
const injections = has("injection-dump") ? valueOf("injection-dump") : out.replace(/\.json$/, ".injections.jsonl");
add("injection-dump", injections);
// `--resume` is meaningless without the checkpoint to resume; the canned phase knows that path. A guide phase is a
// merge by construction, whether or not it is resuming an interrupted guide pass.
if ((guide || passthrough.includes("--resume")) && !has("merge")) args.push("--merge", out);
if (guide) args.push("--eden-guide");
args.push(...passthrough);
const env = { ...process.env };
env.EDEN_MODEL_BASE_URL ??= "http://127.0.0.1:11434/v1";
env.EDEN_GRADER_BASE_URL ??= env.EDEN_MODEL_BASE_URL!;
env.EDEN_CHAT_TIMEOUT_MS ??= "240000";
const run = (cmd: string[]) => spawnSync(process.execPath, cmd, { stdio: "inherit", env });
const agent = run(args);
if (agent.status !== 0 || passthrough.includes("--dry")) process.exit(agent.status ?? 1);
const reportArgs = ["packages/sim/src/lab/agent-ab-report.ts", out];
if (existsSync(injections)) reportArgs.push("--injections", injections);
const report = run(reportArgs);
process.exit(report.status ?? 1);
