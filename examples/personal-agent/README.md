# Embedded personal-agent example

This is Eden's canonical local-first integration: one process runs the agent, owns an `eden-local` child, and talks
to it over loopback. No hosted server, no separate terminal, no repo checkout for the finished app.

Run it from a checkout, offline:

```sh
bun run example:local
```

Point the agent itself at any OpenAI-compatible endpoint. A local model needs no key:

```sh
OPENAI_BASE_URL=http://localhost:11434/v1 AGENT_MODEL=qwen3:4b-instruct bun run example:local -- "move lunch with Priya Raman to Friday"
```

A loopback agent endpoint is preflighted once with `probeLocalModel`, so reasoning-only or JSON-incompatible
pairings surface before the loop. Eden's own background model roles use the same kind of endpoint through
`EDEN_MODEL_BASE_URL` and `EDEN_MODEL` (`EDEN_MODEL_ROLES` can limit them). With no model endpoint the example uses its deterministic stub, so the full
observe → inject → ask loop is testable at zero cost.

## The embedding pattern

```ts
import { EdenClient, LocalEden, withContext } from "@knihalani/eden-client";

const local = new LocalEden(["./bin/eden-local"], {
  home: "./.eden",                    // your app's durable Eden state
  sourcesFile: "./sources.json",      // static or local-file sources
  modelBaseUrl: "http://localhost:11434/v1",
  model: "qwen3:4b-instruct",
});
const endpoint = await local.endpoint();
if (!endpoint) throw new Error("eden-local did not start");

const eden = new EdenClient({
  baseUrl: endpoint.url,
  apiKey: endpoint.token,
  userId: "stable-user-id",
  sessionId: crypto.randomUUID(),
});
```

Then follow `agent.ts`:

1. `eden.observe(...)` every user message, tool call/result, agent message and session boundary.
2. `withContext(messages, await eden.collect(injection))` immediately before every model call.
3. Register `ask_context` as a tool using `ASK_CONTEXT_DESCRIPTION`.
4. Wrap acting tools with `guardTools` so Eden can stop actions contradicted by the user's world.
5. `local.close()` when your app exits.

Everything is fail-open in the SDK, but this example deliberately throws if the sidecar never becomes ready: it is a
smoke test of the whole path, not a production agent's degradation policy.

`EDEN_URL` overrides embedded mode and points the example at a separate server; that is a development escape hatch,
not the product default. `EDEN_LOCAL_BINARY` overrides the sidecar command, and `EDEN_EXAMPLE_HOME` overrides the
example's state directory.
