# Eden

**An on-device context partner for agents.** Eden runs beside a personal or proactive agent, reads the user's
connected sources (mail, calendar, files, docs, memory stores, anything with MCP read tools), answers the agent's
questions with citations, and injects context the agent needs before it knows to ask. Most of the time it stays
silent.

The product default is embedded: the user's agent owns an `eden-local` process on the user's own device. There is no
hosted account to create and no control plane in the loop.

- **Not a subagent.** A subagent only answers what the agent thinks to ask. Eden watches the session and speaks first.
- **Local-first.** The runtime is one standalone binary; state is per user, encrypted at rest, and model roles can run
  on any OpenAI-compatible endpoint, including Ollama, LM Studio, vLLM and llama.cpp (`EDEN_MODEL_BASE_URL` +
  `EDEN_MODEL`, D2109).
- **Model as last resort.** Cues, a learned source map and the local index decide most turns with no model call. A
  configured model writes compact implication cards in the background; the one-model local sidecar deliberately
  leaves the separate intent-extraction lane off so background work stays bounded. Without a model the no-model path
  still serves candidates (D276).
- **Read-only, per-user, redacted.** Eden never calls a write tool; users never share state; secrets are scrubbed
  before anything is stored or sent to a model.

Start with [docs/VISION.md](docs/VISION.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and
[docs/INTEGRATION.md](docs/INTEGRATION.md).

## Run the embedded example

Needs [Bun](https://bun.sh) 1.4+.

```bash
bun install
bun run example:local
```

That is the golden path: one command starts a minimal personal agent, which spawns its own `eden-local` sidecar,
observes the session, injects context, exposes `ask_context`, and checks acting tools. With no model endpoint the
agent is a deterministic stub, so the whole loop costs nothing. Point the agent at a local model like this:

```bash
OPENAI_BASE_URL=http://localhost:11434/v1 AGENT_MODEL=qwen3:4b-instruct \
  bun run example:local -- "move lunch with Priya Raman to Friday"
```

`examples/personal-agent/README.md` is the integrator walkthrough. `EDEN_URL` remains as a development escape hatch
for pointing the example at a separately running server; it is not the product default.

## Build the on-device release

```bash
bun run release:local         # native target
bun run release:local -- --all  # the full OS/arch matrix
```

The command compiles and smoke-tests `eden-local`, packs the TypeScript SDK, stages the Python SDK and the embedded
example, and writes versioned archives plus `SHA256SUMS` to `dist/release/local/`. Each archive is self-contained:
`bin/eden-local`, the TypeScript SDK tarball, the Python SDK source, and `GETTING-STARTED.md`.

Use the lower-level commands while iterating: `bun run build:local`, `bun run verify:local`,
`bun run pack:client`. Registry publishing remains a deliberate separate act; see [docs/RELEASE.md](docs/RELEASE.md).

## Embed Eden in your agent

Install the runtime once on macOS or Linux (checksum-verified against the release manifest):

```sh
curl -fsSL https://github.com/Knihalani/Eden/releases/latest/download/install-eden-local.sh | sh
```

On Windows, the matching PowerShell installer verifies the same release checksums:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; irm https://github.com/Knihalani/Eden/releases/latest/download/install-eden-local.ps1 | iex"
```

Applications that vendor or ship `bin/eden-local` themselves can skip either installer.

Then one command — no configuration:

```sh
eden-local proxy
```

The first run sets itself up: it generates the local credential, detects Ollama or LM Studio (or says exactly
how to install Ollama), and on a terminal asks which folders Eden may read. Point the agent's model base URL at
`http://127.0.0.1:8791/v1` (`OPENAI_BASE_URL` for OpenAI-compatible agents, `ANTHROPIC_BASE_URL` for claude-code)
with header `x-eden-user-id: <anything>` — every model call now carries the user's context, and bulky tool
output compresses before it bills again.

TypeScript/JavaScript (`npm install @knihalani/eden-client`; discovers `eden-local` from `EDEN_LOCAL_BINARY`, PATH, or the installer location — pass `[path]` first when vendoring it):

```ts
import { guardTools, startLocalEden, withContext } from "@knihalani/eden-client";

const started = await startLocalEden({
  home: "./.eden",
  sourcesFile: "./sources.json",
  modelBaseUrl: "http://localhost:11434/v1",
  model: "qwen3:4b-instruct",
  userId: rawUserId,
  sessionId: rawSessionId,
  mapIds: true, // new integrations: application ids are mapped injectively
});
if (!started) throw new Error("eden-local did not start");

const eden = started.client; // call started.close() when your app exits
const { injection } = await eden.observe({ kind: "user_message", text });
messages = withContext(messages, await eden.collect(injection));
const answer = await eden.ask("What did Dana say about the renewal?");
const tools = guardTools(eden, { send_email, book_meeting });
```

Python agents install the SDK with `pip install eden-client` (the source directory in a release archive also works):

```python
from eden_client import start_local_eden

started = start_local_eden(
    "./.eden",  # discovers eden-local; pass the binary first when vendoring it
    sources_file="./sources.json",
    model_base_url="http://localhost:11434/v1",
    model="qwen3:4b-instruct",
    user_id=raw_user_id,
    session_id=raw_session_id,
    map_ids=True,  # new integrations: application ids are mapped injectively
)
if started is None:
    raise RuntimeError("eden-local did not start")
eden = started.client  # call started.close() when your app exits
```

The full contract — event timing, source configuration, MCP connectors, local-file sources, wait behaviour, failure
policy — is in [docs/INTEGRATION.md](docs/INTEGRATION.md).

## Local development loop

| Command                                       | Use                                               |
| --------------------------------------------- | ------------------------------------------------- |
| `bun run example:local`                       | Run the canonical embedded integration offline    |
| `bun run test:changed`                        | Test files affected by the current diff           |
| `bun run check`                               | Format, typecheck and the test suite              |
| `CHECK_COLD=1 bun run check`                  | The cold merge gate                               |
| `bun run eval`                                | The no-model scenario regression metrics          |
| `bun run build:local && bun run verify:local` | Compile and smoke-test the native sidecar         |
| `bun run release:local`                       | Build the complete local release for this machine |
| `bun run demo`                                | Simulated-user demonstration and evidence trace   |

Development should stay focused on the local runtime, the engine, the SDKs, local-file/MCP sources, and the embedded
personal-agent path. Hosted/multi-tenant operation and the compatibility adapters under `examples/` are secondary:
keep them working, but do not expand them unless a user or integrator asks. See [docs/ROADMAP.md](docs/ROADMAP.md).

## Compatibility surfaces

The on-device runtime also supports existing agents through the installers and MCP adapters in `examples/` (Hermes,
Pi, OpenClaw, gptme, opencode, Claude Code, Gemini CLI, Cursor, Qwen Code, Windsurf and others). These are
compatibility surfaces, not the primary product shape. New development should prefer the embedded SDK path above.

The hosted HTTP server, Docker deployment kit and multi-tenant controls remain in the repository for development
and for operators who explicitly need them ([docs/DEPLOY.md](docs/DEPLOY.md)), but they are not the default
distribution target. The model proxy ships inside `eden-local` itself: `eden-local proxy` puts Eden in front of any Set up is two commands: `eden-local setup <your notes>` then `eden-local proxy` — no environment variables; an agent-facing skill lives in `skills/eden-local/`.
OpenAI- or Anthropic-compatible agent — in any language — with no change to the agent but its base URL.

## Evidence and status

The engine is mature and heavily measured in simulation. In the strongest long-horizon simulated comparison,
Hermes+Eden raised 31.3% of hidden facts against raw Hermes at 16.3% (paired +15.0 points), with control false
concerns at zero and fewer source tool calls; the evidence is still synthetic, not a real-user result. Every measured
run is indexed in [docs/research/INDEX.md](docs/research/INDEX.md) and [bench/README.md](bench/README.md).

The current validation questions are narrower and product-shaped: small local-model quality and contention,
real-account data, and daily use of one embedded agent. The release pipeline above exists to make those tests easy.

## Repository

| Path                      | What it is                                                                     |
| ------------------------- | ------------------------------------------------------------------------------ |
| `packages/protocol`       | Wire types, ids, validation                                                    |
| `packages/engine`         | The partner: cues, cache, two-speed pipeline, delivery, learning               |
| `packages/sources`        | Source interface, MCP read-only source, local files, fan-out                   |
| `packages/graph`          | Source map: who holds which entities, what helps when                          |
| `packages/llm`            | Model clients, pricing, budgets and caps                                       |
| `packages/redact`         | Secret gate                                                                    |
| `packages/server`         | HTTP API, MCP server and the `eden-local` runtime                              |
| `packages/client`         | TypeScript SDK, including `LocalEden`                                          |
| `packages/client-python`  | Python SDK (`eden_client`)                                                     |
| `packages/proxy`          | Zero-code proxy in front of an agent's model endpoint, shipped in `eden-local` |
| `packages/eval`           | Scenario harness and metrics                                                   |
| `packages/sim`            | Simulated users, lab and demo                                                  |
| `examples/personal-agent` | Canonical embedded custom-agent example                                        |
| `examples/`               | Compatibility integrations for existing agents                                 |
| `scripts/`                | Local checks, test selection, local builds, release and publishing             |
| `docs/`                   | Vision, architecture, decisions, roadmap, cost, privacy, research              |

## Security and privacy

Read [docs/PRIVACY.md](docs/PRIVACY.md) and [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md) before connecting real data.
Never commit `.env`, credentials or real user data. Text that is stored, indexed, logged or sent to a model must pass
`sanitizeForStore` first.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). License: [Apache License 2.0](LICENSE).
