# OpenAI Agents SDK + Eden

Use Eden's maintained TypeScript adapter with the OpenAI Agents SDK:

```ts
import { Agent } from "@openai/agents";
import { EdenClient, edenId } from "@knihalani/eden-client";
import { edenOpenAIAgents } from "@knihalani/eden-client/openai-agents";

const eden = new EdenClient({ userId: edenId(user.id), sessionId: edenId(chat.id), apiKey });
const session = edenOpenAIAgents(eden); // one per conversation
const agent = new Agent({ name: "assistant", model, tools: session.tools([send_email]) });
const result = await session.run(agent, question);
```

The Python adapter is the same one-session shape:

```python
from agents import Agent
from eden_client import EdenClient, eden_id
from eden_client.openai_agents import eden_openai_agents

eden = EdenClient(user_id=eden_id(user.id), session_id=eden_id(chat.id), api_key=key)
session = eden_openai_agents(eden)  # one per conversation
agent = Agent(..., tools=session.tools([send_email]))
result = await session.run(agent, question)
```

`session.tools` adds `ask_context` and checks acting tools before they run. `session.run` uses the session's runner: its input filter reports user/tool items and injects packets, while hooks report model answers and executed tools. Pass exact tool names or `"*"` (`check_tools` in Python) for every non-Eden tool.

The adapters are optional: install `@openai/agents` beside `@knihalani/eden-client` for TypeScript, or `pip install "eden-client[openai-agents]"` for Python. Each base Eden SDK stays dependency-free.

## Run the offline examples

```bash
bun examples/openai-agents/agent.ts
python3 examples/openai-agents/agent.py
```

They start an embedded `eden-local` sidecar unless `EDEN_URL` points at an existing server, use the personal-agent demo files, and run deterministic offline models when `OPENAI_MODEL` is unset. Set `OPENAI_MODEL` plus the provider credentials required by the OpenAI Agents SDK for a real model. From a source checkout the Python example uses `packages/client-python` directly.
