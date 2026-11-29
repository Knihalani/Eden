#!/usr/bin/env bun
/**
 * The powered local-model benchmark's canned entry point (docs/LAB.md): `dev` iterates on synth-val, `confirm`
 * spends synth-test once. Extra arguments pass through to agent-ab, so `--resume`, `--dry` or a deliberate override
 * need no wrapper change.
 *
 *   bun scripts/bench-local.ts [dev|confirm] [--guide] [--resume] [--dry]
 * `--guide` reruns only the eden arm with the embedding guide and merges it into that phase's baseline file.
 */
import { spawnSync } from "node:child_process";

const phase = process.argv[2] && !process.argv[2]!.startsWith("--") ? process.argv[2] : "dev";
if (!["dev", "confirm"].includes(phase)) throw new Error("usage: bench-local.ts [dev|confirm] [agent-ab args]");
const guide = process.argv.includes("--guide");
const passthrough = process.argv.slice(phase === process.argv[2] ? 3 : 2).filter((a) => a !== "--guide");
const dev = phase === "dev";
const out = `.local/powered-synth-${dev ? "val" : "test"}-base.json`;
const args = [
  "packages/sim/src/lab/agent-ab.ts",
  "--seeds",
  dev ? "41-50" : "101-110",
  "--suite",
  dev ? "synth-val" : "synth-test",
  "--variants",
  dev ? "hidden,control" : "hidden,control,neutral",
  "--conditions",
  guide ? "eden" : "none,tools,eden",
  "--model",
  "qwen3:4b-instruct",
  "--grader",
  "gemma3:12b",
  "--concurrency",
  "2",
  "--grader-concurrency",
  "2",
  "--budget",
  "1",
  ...(guide ? ["--eden-guide", "--merge", out] : []),
  "--out",
  out,
  ...passthrough,
];
const env = { ...process.env };
env.EDEN_MODEL_BASE_URL ??= "http://127.0.0.1:11434/v1";
env.EDEN_GRADER_BASE_URL ??= "http://127.0.0.1:11434/v1";
env.EDEN_CHAT_TIMEOUT_MS ??= "240000";
const run = (cmd: string[], inheritEnv = env) =>
  spawnSync(process.execPath, cmd, { stdio: "inherit", env: inheritEnv });
const agent = run(args);
if (agent.status !== 0 || passthrough.includes("--dry")) process.exit(agent.status ?? 1);
const report = run(["packages/sim/src/lab/agent-ab-report.ts", out]);
process.exit(report.status ?? 1);
