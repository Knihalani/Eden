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

`session.tools` adds `ask_context` and checks acting tools before they run. `session.run` uses the session's runner: its input filter reports user/tool items and injects packets, while runner hooks report model answers and executed tools. Pass `checkTools=["tool_name"]` for exact names or `"*"` for every non-Eden tool.

The adapter is an optional subpath: install `@openai/agents` beside `@knihalani/eden-client`. The base Eden SDK stays dependency-free.
