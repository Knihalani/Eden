import { expect, test } from "bun:test";
import { join } from "node:path";

// The example must run with no paid key and no separate server setup: it spawns its own eden-local child, then
// the offline stub model exercises observe, ask and injection. scripts/test-preload.ts gives each worker its own
// HOME, so the example's persistent local home is per-test-run scratch.
const root = join(import.meta.dir, "../..");
const env = { ...process.env, OPENAI_API_KEY: "", OPENAI_BASE_URL: "", AGENT_MODEL: "", EDEN_URL: "" };

/** Runs the agent (the offline stub model) with `args` and returns what it printed. */
async function runAgent(args: string[]): Promise<{ out: string; err: string; code: number }> {
  const agent = Bun.spawn([process.execPath, join(import.meta.dir, "agent.ts"), ...args], {
    cwd: root,
    env: { ...env, EDEN_WAIT_MS: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(agent.stdout).text(),
    new Response(agent.stderr).text(),
    agent.exited,
  ]);
  return { out, err, code };
}

test("the example agent runs offline with its embedded sidecar and answers from Eden's context", async () => {
  const { out, err, code } = await runAgent(["move lunch with Priya Raman to Friday"]);
  expect(code).toBe(0);
  expect(err).toContain("offline stub model");
  expect(err).not.toContain("[eden]"); // the client reported no error
  expect(out).toContain("(stub model) Eden says:");
  expect(out).toContain("Lunch with Priya Raman");
}, 20_000);

// A first run with no argument is what a new integrator sees first, so its default prompt must be one the example's
// dateless sources answer: it must cite a calendar item, not print "Nothing in the connected sources."
test("the example agent's default prompt (no argument) cites the sample calendar", async () => {
  const { out, err, code } = await runAgent([]);
  expect(code).toBe(0);
  expect(err).not.toContain("[eden]");
  expect(out).toContain("(stub model) Eden says:");
  expect(out).toContain("[calendar]");
  expect(out).not.toContain("Nothing in the connected sources");
}, 20_000);

test("the Python example agent runs offline with its embedded sidecar", async () => {
  if (!Bun.which("python3")) return;
  const agent = Bun.spawn(["python3", join(import.meta.dir, "agent.py"), "move lunch with Priya Raman to Friday"], {
    cwd: root,
    env: { ...env, EDEN_WAIT_MS: "0", EDEN_LOCAL_BINARY: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(agent.stdout).text(),
    new Response(agent.stderr).text(),
    agent.exited,
  ]);
  expect(code).toBe(0);
  expect(err).toContain("offline stub model");
  expect(err).not.toContain("[eden]");
  expect(out).toContain("(stub model) Eden says:");
  expect(out).toContain("Lunch with Priya Raman");
}, 20_000);

test("the agent offers ask_context with the description the server's MCP tool gives", async () => {
  const { ASK_CONTEXT_DESCRIPTION } = await import("@eden/client");
  const source = await Bun.file(join(import.meta.dir, "agent.ts")).text();
  expect(source).toContain("description: ASK_CONTEXT_DESCRIPTION");
  expect(source).toContain("parameters: askContextSchema()");
  expect(source).toContain("withSources(await eden.ask");
  expect(ASK_CONTEXT_DESCRIPTION).toContain("connected sources");

  const python = await Bun.file(join(import.meta.dir, "agent.py")).text();
  expect(python).toContain('"item": {');
  expect(python).toContain("with_sources(answer)");
  expect(python).toContain("MODEL_OPENER.open");
  expect(python).toContain('.rstrip("/")');
  expect(python).toContain("Invalid move_event arguments");
  expect(python).not.toContain("error.read().decode");
});
