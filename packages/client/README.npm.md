# @knihalani/eden-client

The TypeScript client for Eden, a context partner for personal and proactive agents. It runs beside your agent, reads
your user's connected sources (read-only), usually as an embedded on-device sidecar, puts the context a request
needs into your agent's prompt, and answers your agent's questions. Node 18+, Bun and Deno; no third-party runtime dependencies.

```sh
npm install @knihalani/eden-client
```

```ts
import {
  ASK_CONTEXT_DESCRIPTION,
  EDEN_CONTEXT_GUIDE,
  startLocalEden,
  edenId,
  guardTools,
  withContext,
} from "@knihalani/eden-client";

// Embedded local mode: your app owns the sidecar. Ship bin/eden-local beside it or pass another binary path.
const started = await startLocalEden(["./bin/eden-local"], {
  home: "./.eden",
  sourcePaths: ["./notes", "./docs/**/*.md"],
  modelBaseUrl: "http://localhost:11434/v1", // optional: Ollama, LM Studio, vLLM…
  model: "qwen3:4b-instruct",
  userId: edenId(user.id),
  sessionId: edenId(chat.id),
});
// startLocalEden preflights a configured Eden model once by default and warns about reasoning-only,
// unreachable or JSON-incompatible endpoints without failing closed (probeModel: false opts out).

if (!started) throw new Error("eden-local did not start");
const eden = started.client; // call started.close() when your app exits

await eden.observe({ kind: "session_start" }); // when the user connects: Eden starts reading their sources

// Each user message: report it (it waits up to 3 s for Eden's lookup), then put the packet before the model call.
const { injection } = await eden.observe({ kind: "user_message", text });
messages = withContext(messages, await eden.collect(injection)); // keep the returned list as your transcript

// Optional trial while your agent is small: explain how to use the packets, and measure it before adopting.
const systemPrompt = `${baseSystemPrompt}\n${EDEN_CONTEXT_GUIDE}`;

// Give the agent Eden's ask as a tool, with Eden's description.
const askTool = { name: "ask_context", description: ASK_CONTEXT_DESCRIPTION, run: (q: string) => eden.ask(q) };

// Report the agent's side, and check acting tools before they run.
await eden.observe({ kind: "tool_call", tool: "send_email", input: args });
const tools = guardTools(eden, { send_email: sendEmail });
```

For a LangChain `createAgent` agent, the optional middleware does the same:

```ts
import { edenMiddleware } from "@knihalani/eden-client/langchain"; // install langchain@1 too
import { edenOpenAIAgents } from "@knihalani/eden-client/openai-agents"; // install @openai/agents too

const agent = createAgent({
  model,
  tools: [send_email, book_meeting],
  middleware: [edenMiddleware(eden)], // one per conversation
});
```

For a Vercel AI SDK agent, the optional adapter does the reporting, packet placement, `ask_context` wiring and acting-tool checks:

```ts
import { edenSession } from "@knihalani/eden-client/ai-sdk"; // install ai@7 too

const session = edenSession(eden); // one per conversation
const result = await generateText({
  model: session.wrap(model),
  tools: { ...session.tools, ...session.guard({ send_email }) },
  messages,
});
```

- **It never throws into your agent's loop.** A network error, a timeout or a refusal is "no context". With no
  `onError`, problems are printed once each with their fix (`EDEN_ENV=production`: the first of each kind).
- **Hosted or separately managed server?** Construct `EdenClient` with `baseUrl` plus its key instead of the
  `LocalEden` endpoint. Check that integration with `eden doctor` (in the Eden repository: `bun run doctor`).
  `eden.usage()` returns the tenant's content-free counters and `eden.sources()` the user's configured source ids/kinds when your app surfaces health, cost or connection setup itself.
- The full guide is `docs/INTEGRATION.md` in the Eden repository.

Apache-2.0 licence.
