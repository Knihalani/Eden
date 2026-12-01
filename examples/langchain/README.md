# Eden in a LangChain agent

The published `@knihalani/eden-client/langchain` adapter adds Eden to an agent built on [LangChain](https://docs.langchain.com) `createAgent` (`langchain` 1.x)
with one middleware, and does every integration obligation in [docs/INTEGRATION.md](../../docs/INTEGRATION.md) for
you: it sends `session_start`, reports each user message (waiting for Eden's lookup) and the agent's tool calls,
results and replies, puts Eden's packet into the prompt before every model call and keeps it there on later calls,
gives the agent `ask_context` with Eden's description, and checks each acting tool before it runs.

```ts
import { EdenClient, edenId } from "@eden/client";
import { createAgent, HumanMessage } from "langchain";
import { edenMiddleware } from "@knihalani/eden-client/langchain";

const eden = new EdenClient({ apiKey, userId: edenId(user.id), sessionId: edenId(chat.id) });
const agent = createAgent({
  model,                              // any chat model
  tools: [send_email, book_meeting],  // acting tools; each checked before it runs
  middleware: [edenMiddleware(eden)], // one per conversation; keep it for the conversation's life
});
const result = await agent.invoke({ messages: [new HumanMessage(question)] });
```

`agent.stream` takes the same messages. Your sources' change notices come from webhooks, outside the agent's loop:
forward them with `eden.sourceChanged(sourceId, { refs })` (docs/INTEGRATION.md).

The Python adapter is the same one-middleware shape (`langchain` 1.x, Python 3.10+):

```py
from eden_client import EdenClient, eden_id
from eden_client.langchain import eden_middleware
from langchain.agents import create_agent
from langchain_core.messages import HumanMessage

eden = EdenClient(user_id=eden_id(user.id), session_id=eden_id(chat.id), api_key=api_key)
agent = create_agent(
    model=model,                             # any chat model
    tools=[send_email, book_meeting],        # acting tools; each checked before it runs
    middleware=[eden_middleware(eden)],      # one per conversation; keep it for the conversation's life
)
result = agent.invoke({"messages": [HumanMessage(question)]})
```

Install it with `pip install "eden-client[langchain]"`. `agent.py` is the runnable Python example; it starts an
embedded `eden-local` sidecar unless `EDEN_URL` points at one already running.

## Run it (no keys needed)

From the repository root, after `bun install`:

```bash
# terminal 1: Eden with the example's sources, no auth (dev mode), one process
EDEN_DEV=1 EDEN_PROCESSES=1 EDEN_SOURCES_FILE=examples/personal-agent/sources.json bun run dev

# terminal 2: the TypeScript agent; without ANTHROPIC_API_KEY it runs an offline scripted model
bun examples/langchain/agent.ts "Can you move my lunch with Priya Raman to 11:30 on Thursday?"

# or the Python agent (its embedded sidecar starts itself, so terminal 1 is not needed)
python3 examples/langchain/agent.py "Can you move my lunch with Priya Raman to 11:30 on Thursday?"
```

On another port (`PORT=8734 bun run dev`), set `EDEN_URL=http://127.0.0.1:8734` for the agent and the doctor. Eden
fails open: against no server the agent still answers, printing `cannot reach …` once and "Eden's packet was not
in my prompt"; that line is how you tell.

With `ANTHROPIC_API_KEY` set it runs `claude-haiku-5-5` via `initChatModel("anthropic:…")` (`AGENT_MODEL` to change
it), and answers along the lines of "Priya emailed that she can't do anything before 12:15, so 11:30 may not work
for her": the email reached the agent through Eden's packet, though the agent has no mail tool. Then check what the
integration did:

```bash
bun run doctor    # reads EDEN_URL, default http://127.0.0.1:8790
```

## In your own project

Install the TypeScript client and LangChain: `npm install langchain @knihalani/eden-client`. Import the adapter as
`@knihalani/eden-client/langchain`; it is optional, so base SDK users neither install nor load LangChain. Python uses
`pip install "eden-client[langchain]"` and `from eden_client.langchain import eden_middleware`; the base Python SDK
stays dependency-free. The repository's `eden-langchain.ts` is only a compatibility re-export for the runnable
TypeScript example.

For a test or script of your own with no model key, `FakeToolCallingModel` (exported by `langchain`) or a small
`BaseChatModel` subclass like `agent.ts`'s `Scripted` stands in for the model.

`adapter.test.ts` is its smoke test (`bun test examples/langchain`): a scripted model through the real Eden handler,
the doctor's counters, fail-open, and `agent.ts` run as a process against a dev server.
