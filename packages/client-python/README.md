# eden-client (Python)

The Python client for Eden: the same calls and the same fail-open contract as the TypeScript client. Standard
library only (`urllib`), Python 3.9+, synchronous; asyncio agents use `eden_client.aio.AsyncEden` or the async
one-call `eden_client.aio.start_local_eden` (the same calls as coroutines, run in a worker thread — D2013).

```python
from eden_client import with_context, eden_id, ASK_CONTEXT_DESCRIPTION
from eden_client import start_local_eden

# Embedded local mode: your app owns the sidecar; eden-local is found on PATH/in the install location,
# or pass its path first.
started = start_local_eden(".eden", source_paths=["notes", "docs/**/*.md"],
                           model_base_url="http://localhost:11434/v1", model="qwen3:4b-instruct",
                           user_id=eden_id(user.email), session_id=eden_id(chat.id),
                           client_options={"on_error": log.warning})
if started is None:
    raise RuntimeError("eden-local did not start")
eden = started.client  # call started.close() when your app exits
# source_paths writes the sidecar's local-file config for you; use sources_file only for a hand-written config.
eden.observe({"kind": "session_start"})                            # when the user connects: Eden starts reading

result = eden.observe({"kind": "user_message", "text": text})      # each event (waits up to 3 s on a user message)
messages = with_context(messages, eden.collect(result["injection"]))  # before each model call
answer = eden.ask("What did Dana say about the renewal?")          # behind your ask_context tool
eden.source_changed("gmail", items=[{"ref": msg_id, "title": subject, "text": body}])  # from a source's webhook
# source_items/source_removed are the same routes directly when a connector already batches them itself
for d in eden.explain():                                           # why Eden spoke or stayed silent (no content)
    print(d["turn"], d["decision"], d["why"])
usage = eden.usage()                                                  # content-free tenant counters (diagnostics)
sources = eden.sources()                                              # configured per-user source ids/kinds
```

- **Fails open (D14).** A network error, a timeout, a non-2xx or an answer of the wrong shape is "no context"
  (`None`, `[]`, `proceed` for `check`), never an exception. With no `on_error`, each problem is printed to stderr
  once with its fix (with `EDEN_ENV=production`, the first of each kind; D850); pass your logger, or `on_error=None`
  to silence it. Errors carry the server's reason (`eden /v1/whoami: 401 missing or unknown API key`),
  never the request or the key.
- **A hosted or separate server**: construct `EdenClient` with that server's `base_url` and key instead of the
  `LocalEden` endpoint. Unset `base_url` and `api_key` come from `EDEN_URL` and `EDEN_API_KEY` (D856), default
  `http://127.0.0.1:8790`. A local dev server (`EDEN_DEV=1`) takes no `api_key` at all.
- **One `session_id` per conversation.** Eden hands an item out once per session; an ask in the same session cites
  it as `(shown above)` (it is in the packet already in your messages). A second script reusing a session id sees
  that too.
- **What comes back:** `observe` returns `{"injection": dict or None, "pending": bool}`; `collect` and `pending` a
  list of injections (`{"id", "text", "citations", …}`); `ask` `{"answer", "citations", …}` or None; `check`
  `{"verdict": "proceed" or "finding", "finding": …}`; `health` `{"ok": bool, "error"?: str}`; `usage` the
  tenant's content-free counter object or None; `sources` `{"ok", "sources", "error"?}` for per-user source setup.
- **Ids.** `user_id`, `session_id` and `tenant_id` are 1-128 characters of `[A-Za-z0-9._:@-]`; map any other string
  with `eden_id`, which gives exactly the TypeScript `edenId`'s id (tested), so a mixed stack finds one user's state.
- **Events** are the protocol's (`docs/INTEGRATION.md`): `user_message`, `agent_message`, `tool_call`
  (`tool`, `input`), `tool_result` (`tool`, `output`), `external`, `session_end`. Report every one.
- Register Eden's ask tool with `ASK_CONTEXT_DESCRIPTION` (docs/INTEGRATION.md, "Keep `ask_context`").

Tests: `bun run test:pkg client-python` (the unit tests, an end-to-end run against the real HTTP handler, and id
parity with TypeScript), or `python3 -m unittest -v test_eden_client` from this directory.

Install with `pip install eden-client`. From a checkout use `pip install ./packages/client-python`; from a local
release archive use `pip install ./sdk/python/eden-client`.

### LangChain Python middleware

LangChain 1.x applications can install the optional extra (`pip install "eden-client[langchain]"`) and wire every
integration obligation with one middleware:

```python
from langchain.agents import create_agent
from eden_client import EdenClient, eden_id
from eden_client.langchain import eden_middleware

eden = EdenClient(user_id=eden_id(user.id), session_id=eden_id(chat.id), api_key=key)
agent = create_agent(
    model=model,                              # any chat model
    tools=[send_email, book_meeting],         # acting tools are checked before they run
    middleware=[eden_middleware(eden)],       # one per conversation; keep it for the conversation's life
)
result = agent.invoke({"messages": [{"role": "user", "content": question}]})
```

The middleware reports each human/assistant/tool message once, injects Eden packets before each model call and keeps
them in place, registers `ask_context` with Eden's own description, and checks acting tool calls before they run.
A finding holds the call and returns `held_result`; repeating the same call proceeds under Eden's check contract.
The async hooks run blocking client work in worker threads. Pass `check_tools=["tool_name"]` for an exact list or
`check_tools="*"` to check every non-Eden tool. LangChain 1.x requires Python 3.10+. The base package remains
standard-library-only: LangChain is loaded only when this module is used.

### OpenAI Agents SDK

OpenAI Agents Python applications can install the optional extra (`pip install "eden-client[openai-agents]"`) and
wire the SDK's official extension points with one session object:

```python
from agents import Agent
from eden_client import EdenClient, eden_id
from eden_client.openai_agents import eden_openai_agents

eden = EdenClient(user_id=eden_id(user.id), session_id=eden_id(chat.id), api_key=key)
session = eden_openai_agents(eden)            # one per conversation; keep it for the conversation's life
agent = Agent(
    name="assistant",
    instructions="Help the user.",
    model=model,
    tools=session.tools([send_email]),        # ask_context plus acting tools checked before they run
)
result = await session.run(agent, question)
```

The input filter reports new user/tool items once and inserts Eden's packet before the latest user message; hooks report
model answers and executed tools; the ask tool answers with sanitized citations; and a finding rejects an acting tool
with `held_result` before it executes. Pass `check_tools=["tool_name"]` for an exact list or `check_tools="*"` to check
every non-Eden tool. OpenAI Agents 0.26 requires Python 3.10+. The base package remains standard-library-only:
`openai-agents` is loaded only when this module is used. `examples/openai-agents/agent.py` is a runnable offline
example that also starts the embedded sidecar.

### Local process ownership

`eden_client.local.start_local_eden(binary, data_dir, user_id=..., session_id=...)` supervises a local-protocol
binary (or an argv-style command list, as the TypeScript owner accepts) and returns a `StartedLocalEden`
with `.client`, `.local` and `.close()`, or `None` fail-open. When its Eden
model is configured it preflights that endpoint once by default (`probe_model=False` opts out) and prints actionable
model problems on stderr without failing closed. The lower-level
`LocalEden.endpoint()` remains `(base_url, token, generation)` or `None` for owners that manage clients themselves;
discard cached clients when the generation changes. The owner must register `close()` with `atexit` and any plugin
unload callback; closing stdin ends the child's lifetime.

Child configuration starts with only runtime/path/locale variables, plus connector credentials named by exact
`{"env": "NAME"}` objects in `user_sources_file`. Runtime variables, proxy variables, `EDEN_`, `LD_`, `DYLD_`,
`PYTHON`, `BUN_`, `NODE_` prefixes and `OPENROUTER_API_KEY` cannot be imported as connector credentials.
Local token, loopback host, ephemeral port, data directory and supplied sources paths are applied last. Invalid or
unreadable sources files forward no credentials. Other ambient secrets and Eden configuration are never inherited.
Startup is bounded to 10 seconds, crashes back off from 1 to 60 seconds, and optional stderr logs rotate at 1 MiB
with one backup. `close()` is idempotent; it waits up to two seconds each before terminate and kill escalation.

### Hermes plugin

Copy `examples/hermes/eden` into `<Hermes home>/plugins/eden`, enable `plugins: enabled: [eden]`, and select toolset
`eden`. Install this Python package into Hermes' environment, or copy the entire `eden_client` directory into the
plugin directory (the wrapper prefers this vendored copy). No model call is needed to discover/register the plugin.

- **Hosted:** set a non-empty `EDEN_URL` and required `EDEN_USER_ID`; `EDEN_API_KEY` and `EDEN_TENANT_ID` retain
  their usual client meaning.
- **Local (no `EDEN_URL`):** user defaults to `local`, or `eden_id(EDEN_USER_ID)`; tenant is always `local`.
  Ambient `EDEN_API_KEY` and `EDEN_TENANT_ID` are ignored with a warning. Supply a local-protocol binary:
  `EDEN_LOCAL_BINARY` (existing file), else wrapper-local `bin/eden-local` (`.exe` on Windows), else
  `<Hermes home>/plugins/eden/bin/eden-local`. Nothing is downloaded or looked up on PATH. A missing binary
  disables registration. Child data is `<home>/eden/data`, stderr log `<home>/eden/logs/eden-local.log`.
- Source paths `EDEN_SOURCES_FILE` and `EDEN_USER_SOURCES_FILE` become absolute. With neither set, an existing
  `<home>/eden/sources.json` is used as the per-user source file (`{"users":{"local/local":[...]}}` for the default
  identity). Hermes configuration is never read for sources or credentials.
- Registration refuses active homes different from the routing/process launch home, in either mode: environment
  variables belong to the launch profile. Every hook/tool also checks its registered home before touching Eden.
  Without Hermes' home helpers, `$HERMES_HOME` or the platform default supplies a standalone home (`~/.hermes`,
  Windows `%LOCALAPPDATA%/hermes` with fallback `~/AppData/Local/hermes`).
- Registration is lazy: one supervisor per plugin instance, no child until the first Eden call. Sessions keep
  generation-aware clients; a restarted child drops stale clients. `end_session` never starts a child.
  Both process exit (`atexit`) and Hermes `ctx.on_unload` close it; rediscovery creates a fresh lazy owner.

Configured local request budget: startup ≤10 s; `pre_llm_call` adds 3.8 s observe + 0.8 s pending (14.6 s total),
`pre_tool_call` adds 0.8 s (10.8 s total), and `ask_context` adds 8 s (18 s total). These are below Hermes v0.21.5's
30 s hook cap, whose `pre_tool_call` timeout can fail closed. As documented on the client's transport, urllib's
socket timeout is not an absolute deadline for trickled HTTP status/headers; the local binary is trusted.
